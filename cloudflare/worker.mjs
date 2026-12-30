import { Container } from '@cloudflare/containers'
import { embed, model, storage } from './bindings.mjs'

export { ContainerProxy } from '@cloudflare/containers'

export class Persona extends Container {
  defaultPort = 8402
  interceptHttps = true
  sleepAfter = '5m'
  envVars = {
    CPERSONA_AUTH_TOKEN: this.env.TOKEN,
    CPERSONA_TOOL_SURFACE: this.env.TOOL_SURFACE || 'full',
    CPERSONA_DASHBOARD_REMOTE: 'true',
    CPERSONA_DASHBOARD_PUBLIC_URL: this.env.PUBLIC_URL,
    CPERSONA_HTTP_WRITE_ROUTE: 'true',
    CPERSONA_LOGICAL_DIRECTORY: 'true',
    CPERSONA_DECLARED_FOLDERS: 'true',
    CPERSONA_RECALL_MODE: this.env.RECALL_MODE || 'rrf',
    CPERSONA_EMBEDDING_MODE: 'http',
    CPERSONA_EMBEDDING_URL: 'https://ai.cpersona.invalid/embed',
    CPERSONA_EMBEDDING_MODEL: model,
    CPERSONA_RECALL_LOG: this.env.RECALL_LOG || 'false',
    CPERSONA_MAX_CONTENT_LENGTH: this.env.MAX_CONTENT_LENGTH || '16000',
  }
}

Persona.outboundByHost = {
  'storage.cpersona.invalid': storage,
  'ai.cpersona.invalid': embed,
}

function authenticated(request, token) {
  const bytes = new TextEncoder()
  const header = bytes.encode(request.headers.get('authorization') ?? '')
  const expected = bytes.encode('Bearer ' + token)
  return header.length === expected.length && crypto.subtle.timingSafeEqual(header, expected)
}

export default {
  async fetch(request, env) {
    const { pathname, origin } = new URL(request.url)
    if (!env.TOKEN || env.TOKEN.length < 32 || origin !== env.PUBLIC_URL)
      return new Response(null, { status: 403 })
    const dashboard = pathname === '/dashboard' || pathname.startsWith('/dashboard/')
    const mcp = pathname === '/mcp' || pathname === '/mcp/'
    if (!dashboard && !mcp && !pathname.startsWith('/api/v1/') && !pathname.startsWith('/files/'))
      return new Response(null, { status: 404 })
    // The upstream dashboard exchanges a one-use code for a signed read-only
    // session. It never gets the owner's token. All other routes require it.
    if (!dashboard && request.method !== 'OPTIONS' && !authenticated(request, env.TOKEN))
      return new Response(null, { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } })
    if (mcp && !['POST', 'OPTIONS'].includes(request.method))
      return new Response(null, { status: 405, headers: { Allow: 'POST, OPTIONS' } })
    const stub = env.PERSONA.getByName('owner')
    const result = await stub.fetch(request)
    if (result.status >= 500) return new Response('CPersona unavailable', { status: 503 })
    const response = new Response(result.body, result)
    response.headers.set('cache-control', 'private, no-store')
    return response
  },
}
