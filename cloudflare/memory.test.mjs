import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { build } from 'esbuild'
import { Miniflare } from 'miniflare'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const token = 'test'.repeat(12)
const url = 'https://test.invalid/mcp'
const doc = {
  id: 'manual-A',
  kind: 'memory',
  title: 'ツバメの観察',
  body: '青空公園の見晴らし台',
  revision: 3,
  source: 'human',
  updatedAt: Date.now(),
  pinned: false,
}

test('MCP over HTTPS in workerd with D1, scoped versioned CRUD and atomic indexing', async (t) => {
  const bundle = await build({
    entryPoints: ['memory.mjs'],
    bundle: true,
    minify: true,
    write: false,
    target: 'es2022',
    format: 'esm',
  })
  const vars = {
    MODE: 'memory',
    USER_ID: 'own',
    PROJECT_ID: 'p',
    AGENT_ID: 'a',
    CHANNEL: 'main',
    API_TOKEN: token,
  }
  const mf = new Miniflare({
    enableDevRegistry: false,
    telemetry: { enabled: false },
    workers: [
      {
        config: {
          name: 'memory',
          compatibilityDate: '2026-01-01',
          env: {
            DB: { type: 'd1', id: 'm' },
            ...Object.fromEntries(Object.entries(vars).map(([k, value]) => [k, { type: 'text', value }])),
          },
          manifest: {
            mainModule: 'app.mjs',
            modules: { 'app.mjs': { type: 'esm', contents: bundle.outputFiles[0].text } },
          },
        },
      },
    ],
  })
  t.after(() => mf.dispose())
  const db = await mf.getD1Database('DB', 'memory')
  for (const sql of readFileSync('schema.sql', 'utf8').split(';'))
    if (sql.trim()) await db.prepare(sql).run()
  assert.equal((await mf.dispatchFetch(url, { method: 'POST' })).status, 401)
  assert.equal(
    (
      await mf.dispatchFetch(url, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, origin: 'https://evil.invalid' },
      })
    ).status,
    403,
  )
  assert.equal((await mf.dispatchFetch(url, { method: 'GET' })).status, 405)
  assert.equal(
    (
      await mf.dispatchFetch(url, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'X-CPersona-Project': 'other' },
      })
    ).status,
    403,
  )
  const client = new Client({ name: 'test', version: '1' })
  t.after(() => client.close())
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { authorization: 'Bearer ' + token, 'X-CPersona-Project': 'p' } },
      fetch: async (url, init) => {
        const res = await mf.dispatchFetch(String(url), init)
        assert.match(res.headers.get('Cache-Control'), /no-store/)
        return res
      },
    }),
  )
  const tools = (await client.listTools()).tools
  assert.deepEqual(tools.map((t) => t.name).sort(), [
    'delete_memory',
    'get_contents',
    'list_memories',
    'reconstruct',
    'store',
    'update_memory',
  ])
  async function call(name, args, status = 'ok') {
    const response = await client.callTool({ name, arguments: args })
    const result = JSON.parse(response.content[0].text)
    assert.equal(result.status, status, name)
    return result
  }
  assert.deepEqual((await call('store', { entry: doc })).entry, doc)
  assert.equal((await call('store', { entry: { ...doc, title: 'wrong' } })).duplicate, true)
  assert.deepEqual((await call('get_contents', { id: doc.id })).entry, doc)
  assert.deepEqual((await call('list_memories', { pinned: true })).entries, [])
  assert.deepEqual((await call('reconstruct', { query: '青空公園' })).entries, [doc])
  const updated = { ...doc, title: '新しいタイトル', body: 'カモメの海岸', pinned: true, revision: 4 }
  await call('update_memory', { expected: 3, entry: updated })
  await call('delete_memory', { id: doc.id, expected: 3 }, 'conflict')
  await call('update_memory', { expected: 3, entry: { ...updated, title: '違う' } }, 'conflict')
  assert.deepEqual((await call('reconstruct', { query: '青空公園' })).entries, [])
  assert.deepEqual((await call('reconstruct', { query: '海岸' })).entries, [updated])
  assert.deepEqual((await call('list_memories', { pinned: true })).entries, [updated])
  await call('delete_memory', { id: doc.id, expected: 4 })
  assert.equal((await call('get_contents', { id: doc.id })).entry, null)
  for (const table of ['cp_records', 'cp_index', 'cp_fts'])
    assert.equal((await db.prepare('SELECT COUNT(*) n FROM ' + table).first()).n, 0)
  await call('store', { entry: { ...doc, body: 'password=example' } }, 'invalid')
  for (let i = 0; i < 18; i++)
    await call('store', { entry: { ...doc, id: 'n' + i, body: 'あ'.repeat(i === 0 ? 16000 : 1) } })
  const page = await call('list_memories', {})
  assert.equal(page.entries.length, 16)
  assert.equal(page.entries[0].body.length, 16000)
  assert.deepEqual(
    (await call('list_memories', { after: page.next })).entries.map((e) => e.id),
    ['n16', 'n17'],
  )
})
