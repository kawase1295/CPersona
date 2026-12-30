import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Miniflare } from 'miniflare'
import worker, { sync } from './worker.mjs'
import { fuse } from './rank.mjs'
const token = 't'.repeat(40)
const scope = { user_id: 'first', project_id: 'p', agent_id: 'a', channel: 'main' }
const read = (name) => readFileSync(new URL(name, import.meta.url), 'utf8')
test('RRF, RSF, decay and gates follow the ported formulas', () => {
  const a = { id: '1', kind: 'mem', raw: 10, updated: 0 },
    b = { ...a, id: '2', raw: 5, updated: 3600000 }
  const arms = [[a, b], [{ ...a, vector: true, raw: 0.9 }]]
  const ranked = fuse(arms, 'rrf', 3600000, 10, 0)
  assert.equal(ranked.at(-1).score, (2 / 61) * Math.exp(-0.01))
  assert.equal(fuse(arms, 'rsf', 0, 10, 0.1).length, 1)
  assert.equal(fuse([[a]], 'rsf', 1e10, 1, 0)[0].prior, 0.5)
})
test('D1 in workerd, isolation, lifecycle, degraded recall and mochi adapter', async (t) => {
  const mf = new Miniflare({
    enableDevRegistry: false,
    telemetry: { enabled: false },
    workers: [
      {
        config: {
          name: 'cp',
          compatibilityDate: '2026-01-01',
          env: { DB: { type: 'd1', id: 'cp' } },
          manifest: {
            mainModule: 'main.mjs',
            modules: {
              'main.mjs': {
                type: 'esm',
                contents: `import worker from './worker.mjs'; export default {fetch(req,env){return worker.fetch(req,{...env,MODE:'native',API_TOKEN:'${token}',USER_ID:'first',PROJECT_ID:'p',AGENT_ID:'a',CHANNEL:'main'})}}`,
              },
              'worker.mjs': { type: 'esm', contents: read('worker.mjs') },
              'rank.mjs': { type: 'esm', contents: read('rank.mjs') },
            },
          },
        },
      },
    ],
  })
  t.after(() => mf.dispose())
  const DB = await mf.getD1Database('DB', 'cp')
  for (const sql of read('schema.sql').split(';')) if (sql.trim()) await DB.prepare(sql).run()
  const vectors = new Map()
  const env = {
    MODE: 'native',
    DB,
    API_TOKEN: token,
    USER_ID: 'first',
    PROJECT_ID: 'p',
    AGENT_ID: 'a',
    CHANNEL: 'main',
    EMBEDDING: 'workers-ai',
    AI: {
      async run(_, p) {
        return { data: p.text.map(() => Array(1024).fill(0.1)) }
      },
    },
    VECTORS: {
      async upsert(rows) {
        for (const r of rows) vectors.set(r.id, r.namespace)
      },
      async query(_, o) {
        return {
          matches: [...vectors].filter(([, ns]) => ns === o.namespace).map(([id]) => ({ id, score: 0.9 })),
        }
      },
      async deleteByIds(ids) {
        for (const id of ids) vectors.delete(id)
      },
    },
  }
  const init = (data, key = token) => ({
    method: 'POST',
    headers: { authorization: 'Bearer ' + key },
    body: JSON.stringify({ ...scope, ...data }),
  })
  async function call(path, data, status = 200, key = token) {
    const res = await worker.fetch(new Request('https://test.invalid/' + path, init(data, key)), env)
    assert.equal(res.status, status, path)
    return res.json()
  }
  await call('store', { content: 'test' }, 401, 'wrong')
  for (const axis of Object.keys(scope)) await call('store', { [axis]: 'foreign', content: 'test' }, 403)
  await call('store', { content: 'token=bad' }, 400)
  const first = await call('store', { msg: 'm', content: '京都の温泉旅行' })
  assert.equal((await call('store', { msg: 'm', content: 'other' })).result, 'skipped')
  assert.equal((await call('store', { content: '京都の温泉旅行' })).result, 'skipped')
  const ep = await call('archive_episode', { content: '関西の旅行' })
  await call('associate', { id: first.id, target: ep.id, relation: 'related' })
  await sync(env)
  const response = await mf.dispatchFetch('https://test.invalid/recall', init({ query: '温泉旅行' }))
  assert.equal(response.status, 200)
  const data = await response.json()
  assert.equal(data.degraded, true)
  assert.equal(data.messages.find((r) => r.kind === 'mem').id, first.id)
  assert.equal((await call('traverse', { id: first.id })).links[0].b, ep.id)
  assert.equal((await call('recall', { query: '休息', mode: 'rsf' })).messages.length, 2)
  assert.equal((await call('recall', { query: '' })).messages.length, 2)
  await call('update', { id: first.id, revision: 2, content: '修正' }, 409)
  await call('update', { id: first.id, revision: 1, content: '修正' })
  assert.equal((await call('recall', { query: '休息' })).messages.length, 1)
  await call('delete', { id: first.id, revision: 2 })
  await call('delete', { id: ep.id, revision: 1 })
  await sync(env)
  assert.equal(vectors.size, 0)
  assert.equal((await DB.prepare('SELECT * FROM cp_edges').all()).results.length, 0)
  env.MODE = 'mochi'
  const workspace = JSON.stringify(['mochi-v1', 'first', 'p'])
  await DB.prepare(
    'CREATE TABLE astra_knowledge(workspace,id,revision,updatedAt,title,body,source,kind)',
  ).run()
  for (const [area, body] of [
    [workspace, '温泉旅行'],
    ['other', '温泉旅行'],
    [workspace, 'password=bad'],
  ])
    await DB.prepare("INSERT INTO astra_knowledge VALUES(?,?,1,5,'旅',?,'human','memory')")
      .bind(area, crypto.randomUUID(), body)
      .run()
  await sync(env)
  assert.equal(vectors.size, 1)
  await call('store', { workspace, content: 'test' }, 403)
  await call('mochi/recall', { workspace: 'other', query: '旅行' }, 403)
  const result = await call('mochi/recall', { workspace, query: '温泉旅行' })
  assert.equal(result.messages.length, 1)
  assert.equal(result.messages[0].lexical, true)
  assert.ok(!JSON.stringify(result).includes('温泉'))
  await DB.prepare('DELETE FROM astra_knowledge').run()
  assert.equal((await call('mochi/recall', { workspace, query: '温泉旅行' })).messages.length, 0)
  await sync(env)
  assert.equal(vectors.size, 0)
  env.MODE = 'embed'
  await call('embed', { texts: ['password=secret'] }, 400)
  assert.equal((await call('embed', { texts: ['hello'] })).embeddings[0].length, 1024)
})

import { DatabaseSync } from 'node:sqlite'
import { plan } from './export.mjs'
test('offline migration keeps originals and excludes other scopes, locked rows and secrets', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(read('schema.sql'))
    db.exec(`CREATE TABLE memories(id,created_at,content,locked,msg_id,source,timestamp,agent_id,project_id,channel);
 CREATE TABLE episodes(id,created_at,summary,agent_id,project_id,channel);
 INSERT INTO episodes VALUES(1,'2026-01-01 00:00:00','京都','a','p','c');`)
    for (const [id, text, locked, project] of [
      [1, "O'Brien", 0, 'p'],
      [2, 'locked', 1, 'p'],
      [3, 'password=abc', 0, 'p'],
      [4, 'other', 0, 'q'],
    ])
      db.prepare("INSERT INTO memories VALUES(?,datetime('now'),?,?,?,'{}',datetime('now'),'a',?,'c')").run(
        id,
        text,
        locked,
        String(id),
        project,
      )
    const { sql, skipped } = plan(db, 'u', 'p', 'a', 'c')
    assert.deepEqual(skipped, ['mem:2', 'mem:3'])
    db.exec(sql.join('\n'))
    db.exec(sql.join('\n'))
    assert.equal(db.prepare('SELECT count(*) n FROM cp_records').get().n, 2)
    assert.equal(db.prepare('SELECT count(*) n FROM memories').get().n, 4)
  } finally {
    db.close()
  }
})
