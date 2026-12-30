// A dedicated CPersona deployment for one owner, workspace and agent.
// This entry point does not expose the general-purpose REST or admin routes.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { z } from 'zod'
import { context, fold, secret, vectors } from './worker.mjs'
import { bestStart } from './blocks.mjs'
import { reconstruct } from './memory-recall.mjs'
import { syncMemory } from './memory-vectors.mjs'

const key = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[a-zA-Z0-9_.:-]+$/)
const revision = z.int().positive()
const document = z.strictObject({
  id: key,
  kind: z.literal('memory'),
  revision,
  title: z.string().min(1).max(120),
  body: z.string().min(1).max(16000),
  pinned: z.boolean(),
  updatedAt: z.int().nonnegative(),
  source: z.enum(['human', 'astra']),
})
const invalid = { status: 'invalid' }
const conflict = { status: 'conflict' }
const ok = (fields) => ({ status: 'ok', ...fields })
const decode = (row) => document.parse(JSON.parse(row.content))
const pageSize = 16

// Keep the record and both lexical indexes in one D1 transaction. The
// revision predicate also guards cleanup, so a stale writer removes nothing.
async function write(env, c, op, { entry, id = entry?.id, expected }) {
  const { stmt, scope } = c
  if (entry && (!entry.title.trim() || !entry.body.trim() || secret(entry.title + '\n' + entry.body)))
    return invalid
  const batch = []
  if (op !== 'store') {
    const guard =
      'scope=? AND id=(SELECT CAST(id AS TEXT) FROM cp_records WHERE scope=? AND msg=? AND revision=?)'
    const args = [scope, scope, id, expected]
    batch.push(
      stmt('DELETE FROM cp_fts WHERE token IN (SELECT token FROM cp_index WHERE ' + guard + ')', ...args),
      stmt('DELETE FROM cp_index WHERE ' + guard, ...args),
    )
  }
  const mutation = batch.length
  const content = entry && JSON.stringify(entry)
  if (op === 'store') {
    batch.push(
      stmt(
        "INSERT INTO cp_records(scope,kind,msg,content,source,revision,created,updated) VALUES(?,'mem',?,?,?,?,?,?) ON CONFLICT DO NOTHING RETURNING content",
        scope,
        id,
        content,
        entry.source,
        entry.revision,
        entry.updatedAt,
        entry.updatedAt,
      ),
    )
  } else if (op === 'update_memory') {
    if (entry.revision !== expected + 1) return invalid
    batch.push(
      stmt(
        'UPDATE cp_records SET content=?,source=?,updated=?,revision=revision+1 WHERE scope=? AND msg=? AND revision=? RETURNING content',
        content,
        entry.source,
        entry.updatedAt,
        scope,
        id,
        expected,
      ),
    )
  } else {
    batch.push(
      stmt(
        'DELETE FROM cp_records WHERE scope=? AND msg=? AND revision=? RETURNING content',
        scope,
        id,
        expected,
      ),
    )
  }
  if (entry) {
    const token = crypto.randomUUID()
    batch.push(
      stmt(
        `INSERT OR IGNORE INTO cp_index(token,scope,id,revision,updated,state)
      SELECT ?,scope,CAST(id AS TEXT),revision,updated,'lexical' FROM cp_records
      WHERE scope=? AND msg=? AND revision=? AND content=?`,
        token,
        scope,
        id,
        entry.revision,
        content,
      ),
      stmt(
        'INSERT INTO cp_fts(token,content) SELECT token,? FROM cp_index WHERE scope=? AND token=?',
        fold(entry.title + '\n' + entry.body),
        scope,
        token,
      ),
    )
  }
  if (op === 'store') batch.push(stmt('SELECT content FROM cp_records WHERE scope=? AND msg=?', scope, id))
  const results = await env.DB.batch(batch)
  const saved = results[mutation].results[0]
  if (saved) return ok({ entry: decode(saved) })
  // The caller verifies the entire earlier receipt on an idempotent retry.
  const prior = op === 'store' && results.at(-1).results[0]
  return prior ? ok({ entry: decode(prior), duplicate: true }) : conflict
}

export function createServer(env, ctx) {
  const c = context(env, true)
  const { stmt, scope } = c
  const server = new McpServer({ name: 'cpersona-cloudflare', version: '1.0.0' })
  async function mutate(op, args) {
    const receipt = await write(env, c, op, args)
    if (receipt.status === 'ok' && !receipt.duplicate && vectors(env)) {
      // Search remains available through the transactional FTS index while
      // Vectorize catches up. Cron retries unfinished deliveries.
      ctx.waitUntil(syncMemory(env).catch(() => {}))
    }
    return receipt
  }
  function register(name, description, fields, handler) {
    server.registerTool(name, { description, inputSchema: z.strictObject(fields) }, async (args) => {
      try {
        const result = await handler(args)
        return {
          content: [{ type: 'text', text: JSON.stringify(result) }],
          isError: result.status !== 'ok',
        }
      } catch {
        // Never include SQL, parameters or provider diagnostics in the reply.
        return { content: [{ type: 'text', text: '{"status":"unavailable"}' }], isError: true }
      }
    })
  }
  register('store', 'Save a new memory with a stable caller ID.', { entry: document }, (args) =>
    mutate('store', args),
  )
  register(
    'update_memory',
    'Edit the selected revision.',
    { entry: document, expected: revision },
    (args) => mutate('update_memory', args),
  )
  register('delete_memory', 'Remove the selected revision.', { id: key, expected: revision }, (args) =>
    mutate('delete_memory', args),
  )
  register('get_contents', 'Read one memory by its stable ID.', { id: key }, async ({ id }) => {
    const row = await stmt('SELECT content FROM cp_records WHERE scope=? AND msg=?', scope, id).first()
    return ok({ entry: row ? decode(row) : null })
  })
  register(
    'list_memories',
    'Page through memories or only pinned ones.',
    { after: z.int().nonnegative().default(0), pinned: z.boolean().default(false) },
    async ({ after, pinned }) => {
      const { results } = await stmt(
        "SELECT id,content FROM cp_records WHERE scope=? AND id>? AND kind='mem' " +
          (pinned ? "AND json_extract(content,'$.pinned')=1 " : '') +
          'ORDER BY id LIMIT ?',
        scope,
        after,
        pageSize + 1,
      ).all()
      return ok({
        entries: results.slice(0, pageSize).map(decode),
        next: results.length > pageSize ? results[pageSize - 1].id : null,
      })
    },
  )
  register(
    'reconstruct',
    'Search saved memories by meaning and keyword. Return the strongest matches first.',
    { query: z.string().trim().min(1).max(500) },
    async ({ query }) => {
      if (secret(query)) return invalid
      const { hits, parts, semantic, pending } = await reconstruct(env, c, query)
      if (pending && vectors(env)) ctx.waitUntil(syncMemory(env).catch(() => {}))
      const status = { semantic, degraded: !semantic, pending }
      if (!hits.length) return ok({ ...status, entries: [], matches: [] })
      // Recheck versions in case of an edit between reads.
      const rows = await env.DB.batch(
        hits.map((hit) =>
          stmt(
            'SELECT content FROM cp_records WHERE scope=? AND id=? AND revision=?',
            scope,
            hit.id,
            hit.revision,
          ),
        ),
      )
      const entries = [],
        matches = []
      for (const [i, row] of rows.entries()) {
        if (!row.results.length) continue
        const entry = decode(row.results[0])
        const hit = hits[i]
        entries.push(entry)
        matches.push({
          id: entry.id,
          lexical: !!hit.lexical,
          blockSimilarity: hit.best ?? 0,
          admission: hit.admission ?? 'ranked',
          similarity: hit.semantic ?? 0,
          start: bestStart(entry.body, query, parts?.get(hit.token)),
        })
      }
      return ok({ entries, matches, ...status })
    },
  )
  return server
}

const headers = { 'Cache-Control': 'private, no-store' }
const reject = (status) => new Response(null, { status, headers })
const encoder = new TextEncoder()
export default {
  async scheduled(_event, env) {
    await syncMemory(env)
  },
  async fetch(request, env, ctx) {
    const url = new URL(request.url)
    if (url.pathname !== '/mcp' || url.search) return reject(404)
    if (request.method !== 'POST')
      return new Response(null, { status: 405, headers: { ...headers, Allow: 'POST' } })
    if (request.headers.has('Origin')) return reject(403)
    if (!env.API_TOKEN || env.API_TOKEN.length < 32) return reject(503)
    const got = encoder.encode(request.headers.get('Authorization') ?? '')
    const expected = encoder.encode('Bearer ' + env.API_TOKEN)
    if (got.length !== expected.length || !crypto.subtle.timingSafeEqual(got, expected)) return reject(401)
    if (request.headers.get('X-CPersona-Project') !== encodeURIComponent(env.PROJECT_ID)) return reject(403)
    try {
      const server = createServer(env, ctx)
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
        maxRequestBodySize: 160000,
      })
      await server.connect(transport)
      const result = await transport.handleRequest(request)
      const response = new Response(result.body, result)
      response.headers.set('Cache-Control', headers['Cache-Control'])
      return response
    } catch {
      return reject(503)
    }
  },
}
