// Only the local CPersona process holds this credential. This Worker has
// neither a public dashboard nor an MCP endpoint.
import { embed, storage } from './bindings.mjs'

export default {
  async fetch(request, env) {
    const encoder = new TextEncoder()
    const expected = encoder.encode('Bearer ' + env.STORAGE_TOKEN)
    const supplied = encoder.encode(request.headers.get('authorization') || '')
    if (
      !env.STORAGE_TOKEN ||
      env.STORAGE_TOKEN.length < 32 ||
      supplied.length !== expected.length ||
      !crypto.subtle.timingSafeEqual(supplied, expected)
    )
      return new Response(null, { status: 401 })
    const url = new URL(request.url)
    if (url.protocol !== 'https:' || url.search) return new Response(null, { status: 400 })
    const route = url.pathname
    const response = await (route === '/embed' || route === '/capabilities'
      ? embed(request, env)
      : storage(request, env))
    const headers = new Headers(response.headers)
    headers.set('cache-control', 'no-store')
    return new Response(response.body, { status: response.status, headers })
  },
}
