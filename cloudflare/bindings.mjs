// Only ContainerProxy can call these handlers. They are never HTTP routes
// of the public Worker. The container does not hold a Cloudflare API key.
export const model = '@cf/baai/bge-m3'

export async function embed(request, { AI }) {
  const { pathname } = new URL(request.url)
  if (pathname === '/capabilities' && request.method === 'GET') {
    return Response.json({
      identity: { provider: 'workers-ai', model, dimensions: 1024 },
      fingerprint: null,
      incomplete: ['provider-managed weights'],
    })
  }
  if (pathname !== '/embed' || request.method !== 'POST') return new Response(null, { status: 404 })
  const { texts } = await request.json()
  if (!Array.isArray(texts) || !texts.every((t) => typeof t === 'string'))
    return new Response(null, { status: 400 })
  const embeddings = []
  for (let i = 0; i < texts.length; i += 16) {
    const text = texts.slice(i, i + 16)
    const { data } = await AI.run(model, { text })
    if (
      !Array.isArray(data) ||
      data.length !== text.length ||
      !data.every((v) => v?.length === 1024 && v.every(Number.isFinite))
    )
      return new Response(null, { status: 502 })
    embeddings.push(...data)
  }
  return Response.json({ embeddings })
}

const part = /^[0-9a-f]{32}$/
const valid = (value) =>
  value?.version === 1 &&
  Array.isArray(value.parts) &&
  value.parts.length > 0 &&
  value.parts.every((p) => part.test(p)) &&
  /^[a-f0-9]{64}$/.test(value.sha256)

export async function storage(request, { STATE }) {
  const key = new URL(request.url).pathname.slice(1)
  if (key !== 'head' && !(key.startsWith('part/') && part.test(key.slice(5))))
    return new Response(null, { status: 404 })
  if (request.method === 'GET') {
    const object = await STATE.get(key)
    return object
      ? new Response(object.body, { headers: { etag: object.httpEtag } })
      : new Response(null, { status: 404 })
  }
  if (request.method !== 'PUT') return new Response(null, { status: 405 })
  if (key !== 'head') {
    const saved = await STATE.put(key, await request.arrayBuffer(), { onlyIf: { etagDoesNotMatch: '*' } })
    return new Response(null, { status: saved ? 201 : 412 })
  }

  const manifest = await request.json()
  if (!valid(manifest)) return new Response(null, { status: 400 })
  const previous = await STATE.get('head')
  if (!previous || previous.httpEtag !== request.headers.get('if-match'))
    return new Response(null, { status: 412 })
  const old = await previous.json()
  const next = await STATE.put('head', JSON.stringify(manifest), {
    onlyIf: { etagMatches: previous.etag },
  })
  if (!next) return new Response(null, { status: 412 })
  if (valid(old)) {
    const expired = old.parts.filter((p) => !manifest.parts.includes(p)).map((p) => 'part/' + p)
    for (let i = 0; i < expired.length; i += 1000)
      await STATE.delete(expired.slice(i, i + 1000)).catch(() => {})
  }
  return new Response(null, { headers: { etag: next.httpEtag } })
}
