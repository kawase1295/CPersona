import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Miniflare } from 'miniflare'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import memory, { createServer } from './memory.mjs'
import { adaptiveMinScore, phrases, rankMemory } from './memory-recall.mjs'
import { segment, bestStart } from './blocks.mjs'
import { syncMemory } from './memory-vectors.mjs'

async function setup(t) {
  const mf = new Miniflare({
    enableDevRegistry: false,
    telemetry: { enabled: false },
    workers: [
      {
        config: {
          name: 'test',
          compatibilityDate: '2026-01-01',
          env: { DB: { type: 'd1', id: 'test' } },
          manifest: {
            mainModule: 'app.mjs',
            modules: { 'app.mjs': { type: 'esm', contents: 'export default {}' } },
          },
        },
      },
    ],
  })
  t.after(() => mf.dispose())
  const DB = await mf.getD1Database('DB', 'test')
  for (const sql of readFileSync('schema.sql', 'utf8').split(';'))
    if (sql.trim()) await DB.prepare(sql).run()
  const store = new Map()
  let upserts = 0
  const env = {
    MODE: 'memory',
    USER_ID: 'owner',
    AGENT_ID: 'a',
    PROJECT_ID: 'p',
    CHANNEL: 'main',
    DB,
    EMBEDDING: 'workers-ai',
    AI: {
      async run(model, { text }) {
        assert.equal(model, '@cf/baai/bge-m3')
        return {
          data: text.map((s) => Array(1024).fill(s.includes('カナリア') || s.includes('小鳥') ? 1 : 0.1)),
        }
      },
    },
    VECTORS: {
      async upsert(items) {
        upserts++
        for (const row of items) {
          assert.deepEqual(Object.keys(row).sort(), ['id', 'namespace', 'values'])
          store.set(row.id, row)
        }
      },
      async query(values, { namespace }) {
        return {
          matches: [...store.values()]
            .filter((r) => r.namespace === namespace)
            .map((r) => ({ id: r.id, score: values[0] * r.values[0] })),
        }
      },
      async deleteByIds(ids) {
        for (const id of ids) store.delete(id)
      },
    },
  }
  const waits = []
  const ctx = {
    waitUntil(p) {
      waits.push(p)
    },
  }
  const drain = async () => Promise.all(waits.splice(0))
  const client = new Client({ name: 'test', version: '1' })
  // Use the same server contract as production. Authentication is covered
  // by memory.test.mjs in workerd, including its timing-safe comparison.
  const server = createServer(env, ctx)
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(a)
  await client.connect(b)
  t.after(async () => {
    await client.close()
    await server.close()
  })
  async function call(name, args, status = 'ok') {
    const result = await client.callTool({ name, arguments: args })
    const receipt = JSON.parse(result.content[0].text)
    assert.equal(receipt.status, status)
    return receipt
  }
  const count = async (table) => (await DB.prepare('SELECT count(*) AS n FROM ' + table).first()).n
  return { env, call, store, drain, count, upserts: () => upserts }
}
const note = {
  id: 'sample',
  kind: 'memory',
  source: 'human',
  pinned: false,
  title: '朝の音',
  body: 'カナリア',
  revision: 1,
  updatedAt: 1234,
}
test('backfill, multi-passage matches, one vote per memory, work queue leasing and workspace isolation', async (t) => {
  const { env, store, call, drain, upserts, count } = await setup(t)
  env.EMBEDDING = 'none'
  const entry = { ...note, body: '静'.repeat(11000) + 'カナリア' + '静'.repeat(1560) + 'カナリア' }
  await call('store', { entry })
  await drain()
  assert.equal(store.size, 0)
  env.EMBEDDING = 'workers-ai'
  await Promise.all([memory.scheduled({}, env), syncMemory(env)])
  assert.equal(upserts(), 1)
  assert.ok(store.size > 5)
  const hits = await call('reconstruct', { query: '小鳥' })
  assert.equal(hits.semantic, true)
  assert.equal(hits.degraded, false)
  assert.deepEqual(hits.entries, [entry])
  assert.equal(hits.matches[0].lexical, false)
  assert.ok(hits.matches[0].start > 5000)
  assert.ok(entry.body.slice(hits.matches[0].start, hits.matches[0].start + 1680).includes('カナリア'))
  assert.equal(hits.matches[0].admission, 'block')
  // Upstream reserves up to two block-only records outside the scored
  // window. A weak secondary candidate must not appear as a ranked hit.
  const other = await call('reconstruct', { query: '機関車' })
  assert.ok(other.matches.every((hit) => hit.admission === 'block'))
  const hybrid = await call('reconstruct', { query: 'カナリア' })
  assert.equal(hybrid.entries.length, 1)
  assert.equal(hybrid.matches[0].lexical, true)
  assert.equal(hybrid.matches[0].blockSimilarity, 1)
  await syncMemory({ ...env, USER_ID: 'other' })
  assert.equal(upserts(), 1)
  await call('delete_memory', { id: entry.id, expected: 1 })
  await drain()
  assert.equal(store.size, 0)
  assert.equal(await count('cp_memory_vectors'), 0)
})

test('lost acknowledgements, edits and deletes cannot resurrect results even while Vectorize lags', async (t) => {
  const { env, store, call, drain, count } = await setup(t)
  const send = env.VECTORS.upsert
  env.VECTORS.upsert = async (rows) => {
    await send(rows)
    throw Error('ambiguous write')
  }
  await call('store', { entry: note })
  await drain()
  assert.equal(store.size, 1)
  assert.deepEqual((await call('reconstruct', { query: '小鳥' })).entries, [])
  assert.deepEqual((await call('reconstruct', { query: 'カナリア' })).entries, [note])
  env.VECTORS.upsert = send
  const retry = async () => {
    await env.DB.prepare('UPDATE cp_memory_vectors SET retry_at=0').run()
    await memory.scheduled({}, env)
  }
  await retry()
  assert.equal(store.size, 1)
  assert.deepEqual((await call('reconstruct', { query: '小鳥' })).entries, [note])
  const hybrid = await call('reconstruct', { query: 'カナリア' })
  assert.deepEqual(hybrid.entries, [note])
  assert.equal(hybrid.matches[0].lexical, true)
  assert.equal(hybrid.matches[0].similarity, 1)
  assert.equal(hybrid.matches[0].admission, 'ranked')
  assert.deepEqual((await call('reconstruct', { query: '機関車' })).entries, [])
  const remove = env.VECTORS.deleteByIds
  env.VECTORS.deleteByIds = async () => {
    throw Error('offline')
  }
  await call('update_memory', { entry: { ...note, body: '引っ越した', revision: 2 }, expected: 1 })
  await drain()
  assert.equal(store.size, 2)
  assert.deepEqual((await call('reconstruct', { query: '小鳥' })).entries, [])
  await call('delete_memory', { id: note.id, expected: 2 })
  await drain()
  assert.equal(await count('cp_records'), 0)
  assert.equal(await count('cp_memory_vectors'), 2)
  env.VECTORS.deleteByIds = remove
  await retry()
  assert.equal(store.size, 0)
  assert.equal(await count('cp_memory_vectors'), 0)
})

test('AI outage degrades to full-text search and a retry completes indexing', async (t) => {
  const { env, store, call, drain } = await setup(t)
  const ai = env.AI
  env.AI = {
    async run() {
      throw Error('unavailable')
    },
  }
  await call('store', { entry: note })
  await drain()
  const answer = await call('reconstruct', { query: 'カナリア' })
  assert.deepEqual(answer.entries, [note])
  assert.equal(answer.degraded, true)
  assert.equal(store.size, 0)
  env.AI = ai
  await env.DB.prepare('UPDATE cp_memory_vectors SET retry_at=0').run()
  await syncMemory(env)
  assert.deepEqual((await call('reconstruct', { query: '小鳥' })).entries, [note])
})

test('upstream structural spans, fold blank, shared ranks and CJK query syntax', () => {
  const body = '任務。「更新！\n継続。」\n```sh\nfoo. bar\n```\n完了。\n'
  const spans = segment(body)
  assert.deepEqual(
    spans.map((s) => s.text),
    ['任務。', '「更新！\n継続。」\n', '```sh\nfoo. bar\n```\n', '完了。\n'],
  )
  assert.equal(segment('🍙'.repeat(740))[1].start, 1478)
  const many = segment('あ。'.repeat(8000))
  assert.ok(many.length <= 512)
  assert.equal(many.map((s) => s.text).join(''), 'あ。'.repeat(8000))
  assert.equal(
    bestStart(
      'first. second. third.',
      'alias',
      new Map([
        [0, 0.2],
        [1, 0.8],
        [2, 0.8],
      ]),
    ),
    6,
  )
  assert.equal(
    phrases('「bge-m3」、東京駅北口。「bge-m3」'),
    '"bge-m3" OR "東京駅" OR "京駅北" OR "駅北口"',
  )
})

test('default memory RRF, RSF and scope-dependent quality gate with bounded reservations', () => {
  assert.deepEqual([0, 1, 499, 10000].map(adaptiveMinScore), [0.5, 0.4665, 0.2, 0.2])
  const row = (id, raw, vector = false) => ({
    id,
    token: id,
    raw,
    updated: 0,
    kind: 'mem',
    state: 'ready',
    content: id,
    vector,
  })
  const args = {
    query: 'match',
    count: 1,
    mode: 'rrf',
    lexical: [row('match', 3), row('both', 2)],
    semantic: {
      documents: [row('vector', 0.91, true), row('both', 0.61, true), row('weak', 0.35, true)],
      blocks: [row('both'), row('b1'), row('b2'), row('b3')],
    },
  }
  const rows = rankMemory(args)
  assert.deepEqual(
    rows.map((r) => r.id),
    ['both', 'vector', 'b1', 'b2', 'match'],
  )
  assert.equal(rows[0].score, 2 / 62)
  assert.equal(rows[1].score, 1 / 61)
  assert.equal(rows.at(-1).admission, 'keyword')
  assert.equal(
    rankMemory({ ...args, count: 500 }).some((r) => r.id === 'weak'),
    true,
  )
  assert.equal(rankMemory({ ...args, mode: 'rsf' })[0].score, 0.5)
})
