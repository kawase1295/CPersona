// CPersona's default, uncalibrated memory-only retrieval path. See
// cpersona/{memory_handlers,reconstruct,coverage}.py in this fork.
import { combine } from './rank.mjs'
import { embeddings, fold, namespace, secret, vectors } from './worker.mjs'
import { blockNamespace } from './memory-vectors.mjs'

const depth = 20 // RECONSTRUCT_TOP_K, independent of the response count
const floor = 0.3 * 0.5 // VECTOR_MIN_SIMILARITY * RRF_THRESHOLD_FACTOR
export function adaptiveMinScore(count) {
  return Number((0.5 - 0.3 * Math.min(1, Math.log(count + 1) / Math.log(500))).toFixed(4))
}

export function phrases(query) {
  const normalized = query
    .slice(0, 1024)
    .replace(/[\u3000-\u303f\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65]/gu, ' ')
    .split(/\s+/u)
    .map((t) => t.replace(/^["'`.,;:!?()\[\]{}]+|["'`.,;:!?()\[\]{}]+$/gu, ''))
    .join(' ')
  const parts = new Set()
  for (const [word] of normalized.matchAll(/[぀-ヿ㐀-䶿一-鿿ｦ-ﾟ]+|[^\s぀-ヿ㐀-䶿一-鿿ｦ-ﾟ]+/gu)) {
    if (/^[぀-ヿ㐀-䶿一-鿿ｦ-ﾟ]/u.test(word)) {
      for (let i = 0; i + 3 <= word.length; i++) parts.add(word.slice(i, i + 3))
    } else if ([...word].length >= 3) parts.add(word)
  }
  return [...parts]
    .slice(0, 256)
    .map((t) => '"' + t.replaceAll('"', '""') + '"')
    .join(' OR ')
}

async function keywords(c, query) {
  const { read, join, scope } = c
  const match = phrases(query)
  const from = ' FROM d JOIN cp_index i ON ' + join
  if (match) {
    const rows = await read(
      'SELECT d.*,i.token,i.state,-bm25(cp_fts) raw' +
        from +
        ' JOIN cp_fts f ON f.token=i.token WHERE cp_fts MATCH ? ORDER BY bm25(cp_fts) LIMIT ?',
      scope,
      match,
      depth,
    ).all()
    if (rows.results.length) return rows.results
  }
  // A trigram tokenizer cannot see one- or two-character queries.
  return (
    await read(
      'SELECT d.*,i.token,i.state,0 raw' +
        from +
        ' JOIN cp_fts f ON f.token=i.token WHERE instr(f.content,?)>0 ORDER BY d.updated DESC LIMIT ?',
      scope,
      fold(query),
      depth,
    ).all()
  ).results
}

async function neighbors(env, scope, query) {
  const [values] = await embeddings(env, [query])
  const [records, blocks] = await Promise.all([
    env.VECTORS.query(values, { namespace: await namespace(scope), topK: depth }),
    env.VECTORS.query(values, { namespace: await blockNamespace(scope), topK: 100 }),
  ])
  const docs = new Map(),
    parts = new Map()
  for (const { id, score } of records.matches) {
    if (id.endsWith(':0') && Number.isFinite(score) && score >= floor) docs.set(id.slice(0, -2), score)
  }
  for (const { id, score } of blocks.matches) {
    const [token, index] = id.split(':')
    if (!Number.isFinite(score) || !Number.isInteger(+index) || +index < 1) continue
    if (!parts.has(token)) parts.set(token, new Map())
    parts.get(token).set(+index - 1, score)
  }
  return { docs, parts }
}

async function semanticArm(env, c, query) {
  if (!vectors(env)) return
  let timer
  try {
    const { docs, parts } = await Promise.race([
      neighbors(env, c.scope, query),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('Vector timeout')), 4000)
      }),
    ])
    const ids = [...new Set([...docs.keys(), ...parts.keys()])]
    // The database must still hold this exact revision. Vectorize never
    // supplies text, access control, or a persistent mochi ID.
    const records = ids.length
      ? (
          await c
            .read(
              'SELECT d.*,i.token,i.state FROM d JOIN cp_index i ON ' +
                c.join +
                " WHERE i.state='ready' AND i.token IN (SELECT value FROM json_each(?))",
              c.scope,
              JSON.stringify(ids),
            )
            .all()
        ).results.filter((r) => !secret(r.content))
      : []
    const documents = records
      .filter((r) => docs.has(r.token))
      .map((r) => ({ ...r, vector: true, raw: docs.get(r.token) }))
      .sort((a, b) => b.raw - a.raw || Number(a.id) - Number(b.id))
    const blocks = records
      .filter((r) => parts.has(r.token))
      .map((r) => ({ ...r, best: Math.max(...parts.get(r.token).values()) }))
      .sort((a, b) => b.best - a.best || Number(a.id) - Number(b.id))
    return { documents, blocks, parts }
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

export function rankMemory({ query, count, mode, lexical, semantic }) {
  // Upstream processes the vector list first. Stable sorting preserves
  // its tie order, and one record can cast just one vote per retriever.
  const ranked = combine([semantic?.documents ?? [], lexical], mode, 0).sort((a, b) => b.score - a.score)
  const gate = adaptiveMinScore(count)
  const admitted = ranked
    .filter((r) => {
      if (mode === 'rsf') return r.score >= gate
      if (r.semantic) return r.semantic >= gate
      const threshold = (gate * 3) / 61
      return r.score >= (!semantic || r.state !== 'ready' ? Math.min(threshold, 1 / 61) : threshold)
    })
    .slice(0, depth)
  const seen = new Set(admitted.map((r) => r.token))
  const held = []
  // reconstruct(mode=lite): held rows do not vote, move a main hit, or
  // take a second seat for the same memory.
  for (const row of semantic?.blocks ?? []) {
    if (seen.has(row.token)) continue
    held.push({ ...row, lexical: lexical.some((item) => item.token === row.token), admission: 'block' })
    seen.add(row.token)
    if (held.length === 2) break
  }
  if (mode === 'rrf') {
    const words =
      fold(query).match(/#\d+|[a-z0-9](?:[a-z0-9._/#-]*[a-z0-9])?|[ァ-ヿ]{2,}|[一-鿿々]{2,}/gu) ?? []
    const wanted = [...new Set(words.filter((w) => w.length >= 2))].slice(0, 32)
    const coverage = (row) => wanted.filter((w) => fold(row.content).includes(w)).length
    const [extra] = ranked
      .filter((r) => r.lexical && !r.semantic && !seen.has(r.token))
      .sort((a, b) => coverage(b) - coverage(a))
    if (extra) held.push({ ...extra, admission: 'keyword' })
  }
  return [...admitted, ...held]
}

export async function reconstruct(env, c, query) {
  const [lexical, semantic, stats] = await Promise.all([
    keywords(c, query),
    semanticArm(env, c, query),
    c.stmt("SELECT COUNT(*) n, SUM(state='lexical') pending FROM cp_index WHERE scope=?", c.scope).first(),
  ])
  const mode = env.RECALL_MODE ?? 'rrf'
  if (!['rrf', 'rsf'].includes(mode)) throw Error('Unsupported recall mode')
  const ranked = rankMemory({
    query,
    count: stats.n,
    mode,
    lexical: lexical.filter((r) => !secret(r.content)),
    semantic,
  })
  return {
    hits: ranked.slice(0, 8),
    parts: semantic?.parts,
    semantic: !!semantic,
    pending: !!stats.pending,
  }
}
