import test from 'node:test'
import assert from 'node:assert/strict'
import { embed, model, storage } from './bindings.mjs'

const request = (path, body, match) =>
  new Request(
    'https://test.invalid/' + path,
    body === undefined
      ? {}
      : {
          method: 'PUT',
          body: JSON.stringify(body),
          headers: match ? { 'If-Match': match } : {},
        },
  )

test('R2 head swap is conditional and reclaims only superseded chunks', async () => {
  const old = 'a'.repeat(32),
    next = 'b'.repeat(32)
  const manifest = (key) => ({ version: 1, sha256: 'c'.repeat(64), parts: [key] })
  const removed = []
  const env = {
    STATE: {
      async get() {
        return { etag: 'v1', httpEtag: '"v1"', json: async () => manifest(old) }
      },
      async put(key, body, options) {
        assert.equal(key, 'head')
        assert.deepEqual(JSON.parse(body), manifest(next))
        assert.deepEqual(options, { onlyIf: { etagMatches: 'v1' } })
        return { httpEtag: '"v2"' }
      },
      async delete(keys) {
        removed.push(...keys)
      },
    },
  }
  assert.equal((await storage(request('head', manifest(next), '"old"'), env)).status, 412)
  assert.equal((await storage(request('head', {}, '"v1"'), env)).status, 400)
  assert.equal((await storage(request('part/invalid', {}), env)).status, 404)
  assert.deepEqual(removed, [])
  assert.equal((await storage(request('head', manifest(next), '"v1"'), env)).headers.get('etag'), '"v2"')
  assert.deepEqual(removed, ['part/' + old])
  env.STATE.put = async () => null
  assert.equal((await storage(request('head', manifest(next), '"v1"'), env)).status, 412)
  assert.equal(removed.length, 1)
})

test('Workers AI batches keep input order and reject malformed vectors', async () => {
  const texts = Array.from({ length: 19 }, (_, i) => String(i))
  const batch = () =>
    new Request('https://test.invalid/embed', { method: 'POST', body: JSON.stringify({ texts }) })
  const sizes = []
  const response = await embed(batch(), {
    AI: {
      async run(name, { text }) {
        assert.equal(name, model)
        sizes.push(text.length)
        return { data: text.map((t) => Array(1024).fill(Number(t))) }
      },
    },
  })
  assert.deepEqual(sizes, [16, 3])
  assert.deepEqual(
    (await response.json()).embeddings.map((v) => String(v[0])),
    texts,
  )
  const malformed = await embed(batch(), { AI: { run: async () => ({ data: [[1]] }) } })
  assert.equal(malformed.status, 502)
})
