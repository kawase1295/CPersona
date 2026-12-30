import { timingSafeEqual } from 'node:crypto'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import worker from './ram-worker.mjs'

test('the storage Worker requires its own bearer and never serves MCP or the dashboard', async () => {
  // Workers adds timingSafeEqual to Web Crypto.
  if (!crypto.subtle.timingSafeEqual) crypto.subtle.timingSafeEqual = timingSafeEqual
  const token = 'unit-test-only'.repeat(4)
  const env = {
    STORAGE_TOKEN: token,
    STATE: { get: async () => ({ body: 'manifest', httpEtag: '"abc"' }) },
  }
  const call = (path, key = token) =>
    worker.fetch(
      new Request('https://unit.invalid/' + path, {
        headers: { authorization: 'Bearer ' + key },
      }),
      env,
    )
  for (const path of ['head', 'part/' + '0'.repeat(32), 'embed', 'capabilities']) {
    assert.equal((await call(path, '')).status, 401)
    assert.equal((await call(path, 'x'.repeat(token.length))).status, 401)
  }
  for (const path of ['mcp', 'api/v1/memories', 'dashboard/', 'other'])
    assert.equal((await call(path)).status, 404)
  const response = await call('head')
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal(response.headers.get('etag'), '"abc"')
  assert.equal(await response.text(), 'manifest')
  assert.equal((await (await call('capabilities')).json()).identity.dimensions, 1024)
})
