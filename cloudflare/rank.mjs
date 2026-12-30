// MIT, ClotoCore Project. Worker port of cpersona/memory_handlers.py:
// _recall_rrf, _minmax_norm, _recall_rsf, _episode_boundary_factor.
// Each arm is strongest first. Only the final response is reversed.
export function combine(arms, mode, boundary) {
  const rows = new Map()
  const active = arms.filter((a) => a.length)
  for (const arm of active) {
    const values = arm.map((r) => r.raw)
    const lo = Math.min(...values),
      hi = Math.max(...values)
    for (const [index, row] of arm.entries()) {
      const hit = rows.get(row.id) ?? { ...row, score: 0, lexical: false, semantic: 0 }
      const vote =
        mode === 'rrf' ? 1 / (61 + index) : (hi === lo ? 1 : (row.raw - lo) / (hi - lo)) / active.length
      hit.score += vote
      if (row.vector) hit.semantic = row.raw
      else hit.lexical = true
      rows.set(row.id, hit)
    }
  }
  for (const r of rows.values()) {
    const hours = Math.max(0, boundary - r.updated) / 3600000
    r.prior = r.kind === 'mem' ? Math.max(0.5, Math.exp(-0.01 * hours)) : 1
    r.score *= r.prior
    // Fixed quality gate, with single-arm ceiling. No calibration data on D1.
    r.quality = mode === 'rsf' ? r.score : r.semantic || Math.min(1, (r.score * 61) / active.length)
  }
  return [...rows.values()]
}

export function fuse(arms, mode, boundary, limit, threshold) {
  return combine(arms, mode, boundary)
    .filter((r) => r.quality >= threshold)
    .sort((a, b) => b.score - a.score || b.updated - a.updated || String(a.id).localeCompare(String(b.id)))
    .slice(0, limit)
    .reverse()
}
