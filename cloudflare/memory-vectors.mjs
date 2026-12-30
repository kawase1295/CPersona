import { context, embeddings, namespace, secret, vectors } from './worker.mjs'

import { segment } from './blocks.mjs'

// The first vector represents the record. Use the original block policy for
// additional vectors. Bound the parent input to fit the model's token window.
// All blocks, including text after that prefix, are indexed independently.
export function passages(content, body) {
  const bytes = new TextEncoder().encode(content)
  const parent =
    bytes.length > 8000 ? new TextDecoder().decode(bytes.subarray(0, 8000), { stream: true }) : content
  const spans = segment(body)
  return spans.length > 1 ? [parent, ...spans.map((s) => s.text)] : [parent]
}

export const blockNamespace = (scope) => namespace(scope + '-blocks')
const partId = (token, part) => token + ':' + part

async function deliver(env, c, job, lease) {
  const { scope, stmt, read, join } = c
  const { token, parts } = job
  const current = await read(
    'SELECT d.content,d.body FROM d JOIN cp_index i ON ' + join + ' WHERE i.token=?',
    scope,
    token,
  ).first()
  if (!current) {
    // The D1 transaction has already made this version unsearchable.
    if (parts) await env.VECTORS.deleteByIds(Array.from({ length: parts }, (_, i) => partId(token, i)))
    await stmt(
      'DELETE FROM cp_memory_vectors WHERE scope=? AND token=? AND retry_at=?',
      scope,
      token,
      lease,
    ).run()
    return
  }
  if (secret(current.content)) {
    await stmt("UPDATE cp_index SET state='blocked' WHERE scope=? AND token=?", scope, token).run()
    return
  }
  const input = passages(current.content, current.body)
  const ns = await namespace(scope)
  const blocks = await blockNamespace(scope)
  // Persist the deletion receipt *before* submitting an asynchronous upsert.
  // An interrupted call is safe to repeat using the same per-version IDs.
  const claim = await stmt(
    'UPDATE cp_memory_vectors SET parts=? WHERE scope=? AND token=? AND retry_at=? RETURNING token',
    input.length,
    scope,
    token,
    lease,
  ).first()
  if (!claim) return
  for (let start = 0; start < input.length; start += 64) {
    const values = await embeddings(env, input.slice(start, start + 64))
    await env.VECTORS.upsert(
      values.map((values, i) => ({
        id: partId(token, start + i),
        namespace: start + i === 0 ? ns : blocks,
        values,
      })),
    )
  }
  await env.DB.batch([
    stmt(
      "UPDATE cp_index SET state='ready' WHERE scope=? AND token=? AND EXISTS (SELECT 1 FROM cp_memory_vectors WHERE token=? AND retry_at=?)",
      scope,
      token,
      token,
      lease,
    ),
    stmt(
      'UPDATE cp_memory_vectors SET retry_at=0 WHERE scope=? AND token=? AND retry_at=?',
      scope,
      token,
      lease,
    ),
  ])
}

// Version tokens are never reused. Unprocessed lexical rows are the durable
// input queue. Rows whose token disappeared are durable deletion requests.
// Both the post-commit worker and the cron task can claim a batch safely.
export async function syncMemory(env) {
  if (!vectors(env)) return
  const c = context(env, true)
  const { scope, stmt } = c
  const now = Date.now()
  const lease = now + 120000
  const [, claimed] = await env.DB.batch([
    stmt(
      `INSERT OR IGNORE INTO cp_memory_vectors(token,scope)
      SELECT i.token,i.scope FROM cp_index i LEFT JOIN cp_memory_vectors v ON i.token=v.token
      WHERE i.scope=? AND i.state='lexical' AND v.token IS NULL LIMIT 4`,
      scope,
    ),
    stmt(
      `UPDATE cp_memory_vectors SET retry_at=? WHERE token IN (
      SELECT v.token FROM cp_memory_vectors v LEFT JOIN cp_index i ON i.token=v.token AND i.scope=v.scope
      WHERE v.scope=? AND v.retry_at<=? AND (i.token IS NULL OR i.state='lexical')
      ORDER BY v.retry_at LIMIT 4
    ) RETURNING token,parts`,
      lease,
      scope,
      now,
    ),
  ])
  const results = await Promise.allSettled(claimed.results.map((job) => deliver(env, c, job, lease)))
  if (results.some((r) => r.status === 'rejected')) throw Error('Vector delivery queued for retry')
}
