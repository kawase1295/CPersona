import { fuse } from './rank.mjs'

export const fold = (s) => s.normalize('NFKC').toLowerCase()
export const secret = (s) =>
  /private key-----|(?:password|token|secret|api[ _-]?key|cookie|パスワード|暗証番号|秘密鍵)["']?\s*[:=は]\s*\S|bearer\s+\S|(?:gh[pousr]_|github_pat_|sk-|cfat_|tskey-)\S{16,}|[\w.+-]@[\w.-]+\.\w+|0\d{1,4}-\d{1,4}-\d{4}|https?:\/\/[^\s/:]+:[^\s/]+@/iu.test(
    fold(s),
  )
const valid = (s, n) => typeof s === 'string' && s.length <= n && !secret(s)
const reply = (data, status = 200) =>
  Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } })
const fail = (status) => reply({ ok: false }, status)
export function context(env, memory = false) {
  const { USER_ID, PROJECT_ID, AGENT_ID, CHANNEL, MODE, DB } = env
  if (
    ![USER_ID, PROJECT_ID, AGENT_ID, CHANNEL].every((x) => typeof x === 'string' && x.trim()) ||
    !(memory ? MODE === 'memory' : ['mochi', 'native'].includes(MODE))
  )
    throw Error('Missing binding')
  const mochi = MODE === 'mochi'
  const workspace = JSON.stringify(['mochi-v1', USER_ID, PROJECT_ID])
  const scope = JSON.stringify([MODE, USER_ID, PROJECT_ID, AGENT_ID, CHANNEL])
  const docs = memory
    ? "SELECT CAST(id AS TEXT) id, revision, updated, created, kind, json_extract(content,'$.body') body, json_extract(content,'$.title')||char(10)||json_extract(content,'$.body') content,source FROM cp_records WHERE scope=? AND kind='mem'"
    : mochi
      ? "SELECT id,revision,updatedAt updated,'mem' kind,title||char(10)||body content,source FROM astra_knowledge WHERE workspace=? AND kind='memory'"
      : 'SELECT CAST(id AS TEXT) id,revision,updated,created,kind,content,source FROM cp_records WHERE scope=?'
  const stmt = (sql, ...params) => DB.prepare(sql).bind(...params)
  const read = (sql, ...params) =>
    stmt('WITH d AS (' + docs + ') ' + sql, mochi ? workspace : scope, ...params)
  const join = 'i.scope=? AND d.id=i.id AND d.revision=i.revision AND d.updated=i.updated'
  return { mochi, scope, workspace, stmt, read, join }
}
export async function namespace(scope) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(scope))
  return [...new Uint8Array(hash)].map((x) => x.toString(16).padStart(2, '0')).join('')
}
export async function embeddings(env, text) {
  const { data } = await env.AI.run('@cf/baai/bge-m3', { text })
  if (
    !Array.isArray(data) ||
    data.length !== text.length ||
    !data.every((v) => v?.length === 1024 && v.every(Number.isFinite))
  )
    throw Error('Embedding unavailable')
  return data
}
async function embed(env, text) {
  return (await embeddings(env, [text]))[0]
}
export const vectors = (env) => env.EMBEDDING === 'workers-ai' && env.AI && env.VECTORS
export async function sync(env) {
  const { scope, stmt, read, join } = context(env)
  const stale = await read(
    'SELECT i.* FROM cp_index i LEFT JOIN d ON ' + join + ' WHERE i.scope=? AND d.id IS NULL LIMIT 8',
    scope,
    scope,
  ).all()
  let failed = false
  for (const { token, state } of stale.results) {
    await stmt('DELETE FROM cp_fts WHERE token=?', token).run()
    if (['ready', 'sending'].includes(state)) {
      try {
        await env.VECTORS.deleteByIds([token])
      } catch {
        failed = true
        continue
      }
    }
    await stmt('DELETE FROM cp_index WHERE scope=? AND token=?', scope, token).run()
  }
  const missing = await read(
    'SELECT d.* FROM d LEFT JOIN cp_index i ON ' + join + ' WHERE i.token IS NULL LIMIT 8',
    scope,
  ).all()
  for (const r of missing.results) {
    const token = crypto.randomUUID(),
      blocked = secret(r.content)
    const batch = [
      stmt(
        'INSERT INTO cp_index VALUES(?,?,?,?,?,?)',
        token,
        scope,
        r.id,
        r.revision,
        r.updated,
        blocked ? 'blocked' : 'pending',
      ),
    ]
    if (!blocked) batch.push(stmt('INSERT INTO cp_fts VALUES(?,?)', token, fold(r.content)))
    await env.DB.batch(batch)
  }
  if (vectors(env)) {
    const pending = await read(
      'SELECT d.content,i.token FROM d JOIN cp_index i ON ' +
        join +
        " WHERE i.state IN ('pending','sending') LIMIT 4",
      scope,
    ).all()
    for (const { token, content } of pending.results) {
      if (secret(content)) continue
      try {
        const values = await embed(env, content)
        const marked = await stmt(
          "UPDATE cp_index SET state='sending' WHERE token=? RETURNING token",
          token,
        ).first()
        if (!marked) continue
        await env.VECTORS.upsert([{ id: token, namespace: await namespace(scope), values }])
        const saved = await stmt(
          "UPDATE cp_index SET state='ready' WHERE token=? RETURNING token",
          token,
        ).first()
        if (!saved) await env.VECTORS.deleteByIds([token])
      } catch {
        failed = true
      }
    }
  }
  if (failed) throw Error('Index retry required')
}

export async function recall(env, c, p) {
  const { read, join, scope, mochi } = c
  const { query, limit = 10, mode = env.RECALL_MODE ?? 'rrf', min_score = 0 } = p
  if (
    !valid(query, 2000) ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 32 ||
    !['rrf', 'rsf'].includes(mode) ||
    !Number.isFinite(min_score) ||
    min_score < 0 ||
    min_score > 1
  )
    return fail(400)
  const q = fold(query.trim())
  let ranked,
    semantic = false
  const safe = (r) => !secret(r.content)
  if (!q) {
    ranked = (await read('SELECT * FROM d ORDER BY updated DESC,id DESC LIMIT ?', limit).all()).results
      .filter(safe)
      .reverse()
  } else {
    const terms = [
      ...new Set(
        [...new Intl.Segmenter('ja', { granularity: 'word' }).segment(q)]
          .filter((x) => x.isWordLike)
          .map((x) => x.segment),
      ),
    ].slice(0, 24)
    const match = [q, ...terms]
      .filter((t) => [...t].length >= 3)
      .map((t) => '"' + t.replaceAll('"', '""') + '"')
      .join(' OR ')
    const arms = []
    for (const kind of ['mem', 'ep']) {
      if ((mochi || env.MODE === 'memory') && kind === 'ep') continue
      const arm = match
        ? (
            await read(
              'SELECT d.*, -bm25(cp_fts) raw FROM d JOIN cp_index i ON ' +
                join +
                ' JOIN cp_fts f ON f.token=i.token WHERE cp_fts MATCH ? AND d.kind=? ORDER BY bm25(cp_fts) LIMIT 32',
              scope,
              match,
              kind,
            ).all()
          ).results
        : []
      // Short CJK words and new records need a substring fallback.
      const short = [q, ...terms.filter((t) => t.length < 3 && !/^\p{Script=Hiragana}$/u.test(t))].slice(
        0,
        8,
      )
      const more = await read(
        'SELECT d.*,0 raw FROM d WHERE kind=? AND (' +
          short.map(() => 'instr(lower(content),?)>0').join(' OR ') +
          ') ORDER BY updated DESC LIMIT 32',
        kind,
        ...short,
      ).all()
      arms.push(
        arm
          .concat(more.results.filter((r) => !arm.some((x) => x.id === r.id)))
          .filter(safe)
          .slice(0, 32),
      )
    }
    if (vectors(env)) {
      try {
        const { matches } = await env.VECTORS.query(await embed(env, query), {
          namespace: await namespace(scope),
          topK: 32,
        })
        const scores = new Map(matches.filter((m) => m.score >= 0.6).map((m) => [m.id, m.score]))
        if (scores.size) {
          const candidates = await read(
            'SELECT d.*,i.token FROM d JOIN cp_index i ON ' +
              join +
              " WHERE i.state='ready' AND token IN (" +
              [...scores].map(() => '?').join(',') +
              ')',
            scope,
            ...scores.keys(),
          ).all()
          arms.push(
            candidates.results
              .filter(safe)
              .map((r) => ({ ...r, vector: true, raw: scores.get(r.token) }))
              .sort((a, b) => b.raw - a.raw),
          )
        }
        semantic = true
      } catch {
        /* return lexical results with explicit degradation */
      }
    }
    const boundary =
      !mochi && env.EPISODE_PENALTY === 'true'
        ? await read("SELECT max(created) t FROM d WHERE kind='ep'").first()
        : null
    ranked = fuse(arms, mode, boundary?.t ?? 0, limit, min_score)
  }
  const messages = ranked.map((r) => ({
    id: mochi ? r.id : Number(r.id),
    revision: r.revision,
    updatedAt: r.updated,
    kind: r.kind,
    ...(!mochi ? { content: r.content, source: r.source } : {}),
    lexical: r.lexical ?? false,
    semantic: r.semantic ?? 0,
    match_reason: { signal: q ? mode : 'recent', score: r.score, prior: r.prior, quality: r.quality },
  }))
  return reply({ messages, semantic, degraded: !!q && !semantic })
}

async function mutate(c, path, p) {
  const { scope, stmt } = c
  const { id, revision, content, msg = '', source = '' } = p
  if (path === '/store' || path === '/archive_episode') {
    if (!valid(content, 16000) || !content.trim() || !valid(msg, 256) || !valid(source, 256))
      return fail(400)
    const kind = path === '/store' ? 'mem' : 'ep'
    const row = await stmt(
      'INSERT INTO cp_records(scope,kind,msg,content,source,created,updated) VALUES(?,?,?,?,?,?,?) ON CONFLICT DO NOTHING RETURNING id,revision',
      scope,
      kind,
      msg,
      content,
      source,
      Date.now(),
      Date.now(),
    ).first()
    if (row) return reply({ ok: true, result: 'stored', ...row })
    const existing = await stmt(
      "SELECT id,revision FROM cp_records WHERE scope=? AND ((msg=? AND msg<>'') OR (kind=? AND content=? AND source=?)) ORDER BY msg=? DESC LIMIT 1",
      scope,
      msg,
      kind,
      content,
      source,
      msg,
    ).first()
    return existing ? reply({ ok: true, result: 'skipped', ...existing }) : fail(409)
  }
  if (!Number.isSafeInteger(id)) return fail(400)
  if (path === '/traverse') {
    const edges = await stmt(
      'SELECT a,b,relation FROM cp_edges WHERE scope=? AND a=? ORDER BY b,relation LIMIT 64',
      scope,
      id,
    ).all()
    return reply({ links: edges.results })
  }
  if (path === '/associate') {
    if (!Number.isSafeInteger(p.target) || !valid(p.relation, 100) || !p.relation.trim()) return fail(400)
    const row = await stmt(
      'INSERT INTO cp_edges SELECT a.scope,a.id,b.id,? FROM cp_records a JOIN cp_records b ON a.scope=b.scope WHERE a.scope=? AND a.id=? AND b.id=? AND a.id<>b.id ON CONFLICT DO NOTHING RETURNING a',
      p.relation,
      scope,
      id,
      p.target,
    ).first()
    return row ? reply({ ok: true }) : fail(409)
  }
  if (!Number.isSafeInteger(revision)) return fail(400)
  let row
  if (path === '/delete')
    row = await stmt(
      'DELETE FROM cp_records WHERE scope=? AND id=? AND revision=? RETURNING id',
      scope,
      id,
      revision,
    ).first()
  else if (path === '/update' && valid(content, 16000) && content.trim())
    row = await stmt(
      'UPDATE OR IGNORE cp_records SET content=?,updated=?,revision=revision+1 WHERE scope=? AND id=? AND revision=? RETURNING id,revision',
      content,
      Date.now(),
      scope,
      id,
      revision,
    ).first()
  else return fail(400)
  return row ? reply({ ok: true, ...row }) : fail(409)
}
export default {
  async scheduled(event, env) {
    if (env.MODE !== 'embed') await sync(env)
  },
  async fetch(request, env) {
    if (request.method !== 'POST') return fail(405)
    if (
      !env.API_TOKEN ||
      env.API_TOKEN.length < 32 ||
      request.headers.get('Authorization') !== 'Bearer ' + env.API_TOKEN
    )
      return fail(401)
    try {
      const path = new URL(request.url).pathname
      const body = await request.text()
      if (body.length > 100000) return fail(413)
      const p = JSON.parse(body)
      if (!p || typeof p !== 'object') return fail(400)
      if (env.MODE === 'embed') {
        if (
          path !== '/embed' ||
          !Array.isArray(p.texts) ||
          !p.texts.length ||
          p.texts.length > 32 ||
          !p.texts.every((t) => valid(t, 16000))
        )
          return fail(400)
        const { data } = await env.AI.run('@cf/baai/bge-m3', { text: p.texts })
        if (
          data?.length !== p.texts.length ||
          !data.every((v) => v.length === 1024 && v.every(Number.isFinite))
        )
          return fail(503)
        return reply({ embeddings: data })
      }
      const c = context(env)
      if (c.mochi) {
        if (path !== '/mochi/recall' || p.workspace !== c.workspace) return fail(403)
        return await recall(env, c, p)
      }
      if (
        p.agent_id !== env.AGENT_ID ||
        p.channel !== env.CHANNEL ||
        p.project_id !== env.PROJECT_ID ||
        p.user_id !== env.USER_ID
      )
        return fail(403)
      return path === '/recall' ? await recall(env, c, p) : await mutate(c, path, p)
    } catch (e) {
      return fail(e instanceof SyntaxError ? 400 : 503)
    }
  },
}
