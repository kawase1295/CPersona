// Read only an offline SQLite backup. No network, no database credentials.
import { DatabaseSync } from 'node:sqlite'
import { writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { secret } from './worker.mjs'
const literal = (s) => "'" + s.replaceAll("'", "''") + "'"
export function plan(db, user, project, agent, channel) {
  if (![user, project, agent, channel].every((s) => s?.trim() && !secret(s)))
    throw Error('Explicit nonempty scope required')
  const scope = JSON.stringify(['native', user, project, agent, channel])
  const sql = [],
    skipped = []
  for (const [kind, fields] of [
    ['mem', 'content,locked,msg_id,source,timestamp'],
    ['ep', "summary AS content,0 locked,'' msg_id,'{}' source,created_at AS timestamp"],
  ]) {
    const table = kind === 'mem' ? 'memories' : 'episodes'
    for (const r of db
      .prepare(
        'SELECT id,created_at,' +
          fields +
          ' FROM ' +
          table +
          ' WHERE agent_id=? AND project_id=? AND channel=? ORDER BY id',
      )
      .iterate(agent, project, channel)) {
      const source = JSON.parse(r.source)?.id ?? ''
      const time = Date.parse(
        r.timestamp.replace(' ', 'T') + (/(?:Z|[+-]\d\d:\d\d)$/i.test(r.timestamp) ? '' : 'Z'),
      )
      const created = Date.parse(
        r.created_at.replace(' ', 'T') + (/(?:Z|[+-]\d\d:\d\d)$/i.test(r.created_at) ? '' : 'Z'),
      )
      if (
        r.locked ||
        !r.content.trim() ||
        r.content.length > 16000 ||
        !Number.isFinite(time) ||
        !Number.isFinite(created) ||
        [source, r.msg_id, r.content].some((s) => typeof s !== 'string' || secret(s) || s.includes('\0')) ||
        source.length > 256 ||
        r.msg_id.length > 256
      ) {
        skipped.push(kind + ':' + r.id)
        continue
      }
      const values = [scope, kind, r.msg_id, r.content, source].map(literal)
      sql.push(
        'INSERT INTO cp_records(scope,kind,msg,content,source,created,updated) VALUES(' +
          [...values, created, time].join(',') +
          ') ON CONFLICT DO NOTHING;',
      )
    }
  }
  return { sql, skipped }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [file, user, project, agent, channel, out] = process.argv.slice(2)
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    const { sql, skipped } = plan(db, user, project, agent, channel)
    console.log({ eligible: sql.length, skipped })
    if (out) writeFileSync(out, sql.join('\n') + '\n', { flag: 'wx', mode: 0o600 })
  } finally {
    db.close()
  }
}
