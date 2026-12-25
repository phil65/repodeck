import { createFileRoute } from '@tanstack/react-router'
import { withSseKeepAlive } from '../lib/acp-sse'
import { closeStdioBridge, handleStdioAcpProxyPost } from '../server/acp-stdio'
import { getStoredRunner, resolveAcpBearerToken, type StoredAcpRunner } from '../server/runners'

type BunFetchInit = RequestInit & { timeout?: false }

const FORWARDED_ACP_HEADERS = ['acp-connection-id', 'acp-session-id', 'mcp-session-id', 'x-acp-session-id'] as const

const NULL_BODY_STATUSES = new Set([204, 205, 304])

function jsonError(error: string, status: number): Response {
  return new Response(JSON.stringify({ error }), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

async function resolveProxyRunner(request: Request): Promise<{ runner: StoredAcpRunner } | { error: Response }> {
  const url = new URL(request.url)
  const runnerId = url.searchParams.get('runnerId')
  if (!runnerId) {
    return { error: jsonError('Missing runnerId query parameter', 400) }
  }
  const runner = await getStoredRunner(runnerId)
  if (!runner || runner.kind !== 'acp') {
    return { error: jsonError(`ACP runner "${runnerId}" not found`, 404) }
  }
  return { runner }
}

function buildUpstreamHeaders(
  runner: StoredAcpRunner,
  request: Request,
  defaults: { accept?: string; contentType?: string },
): Headers {
  const headers = new Headers()
  const accept = request.headers.get('accept') ?? defaults.accept
  if (accept) headers.set('accept', accept)
  const ct = request.headers.get('content-type') ?? defaults.contentType
  if (ct) headers.set('content-type', ct)

  const token = resolveAcpBearerToken(runner)
  if (token) {
    headers.set('authorization', `Bearer ${token}`)
  }
  for (const name of FORWARDED_ACP_HEADERS) {
    const val = request.headers.get(name)
    if (val) headers.set(name, val)
  }
  return headers
}

function toProxyResponse(upstream: Response): Response {
  const responseHeaders = new Headers()
  const ct = upstream.headers.get('content-type')
  if (ct) responseHeaders.set('content-type', ct)
  responseHeaders.set('cache-control', 'no-cache, no-transform')
  if (ct?.includes('text/event-stream')) {
    responseHeaders.set('x-accel-buffering', 'no')
  }
  for (const name of FORWARDED_ACP_HEADERS) {
    const val = upstream.headers.get(name)
    if (val) responseHeaders.set(name, val)
  }
  if (NULL_BODY_STATUSES.has(upstream.status)) {
    void upstream.body?.cancel().catch(() => {})
    return new Response(null, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: responseHeaders,
    })
  }
  const body = ct?.includes('text/event-stream') && upstream.body ? withSseKeepAlive(upstream.body) : upstream.body
  return new Response(body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: responseHeaders,
  })
}

export const Route = createFileRoute('/api/acp-proxy')({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const resolved = await resolveProxyRunner(request)
        if ('error' in resolved) return resolved.error
        const { runner } = resolved

        if (runner.transport !== 'http-sse') {
          return jsonError(`Runner "${runner.label}" does not use HTTP/SSE streaming`, 400)
        }

        const upstreamHeaders = buildUpstreamHeaders(runner, request, {
          accept: 'text/event-stream',
        })

        try {
          const init: BunFetchInit = {
            method: 'GET',
            headers: upstreamHeaders,
            signal: request.signal,
            timeout: false,
          }
          const upstream = await fetch(runner.url, init)
          return toProxyResponse(upstream)
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          return jsonError(`ACP upstream unreachable: ${msg}`, 502)
        }
      },
      DELETE: async ({ request }) => {
        const url = new URL(request.url)
        const runnerId = url.searchParams.get('runnerId')
        if (runnerId) {
          const runner = await getStoredRunner(runnerId)
          if (runner?.kind === 'acp' && runner.transport === 'http-sse') {
            const upstreamHeaders = buildUpstreamHeaders(runner, request, {})
            try {
              const upstream = await fetch(runner.url, {
                method: 'DELETE',
                headers: upstreamHeaders,
                signal: AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]),
              })
              return toProxyResponse(upstream)
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err)
              return jsonError(`ACP upstream unreachable: ${msg}`, 502)
            }
          }
        }

        const bridgeId =
          request.headers.get('acp-session-id') ??
          request.headers.get('mcp-session-id') ??
          request.headers.get('x-acp-session-id')
        if (bridgeId) {
          closeStdioBridge(bridgeId)
        }
        return new Response(null, { status: 204 })
      },
      POST: async ({ request }) => {
        const resolved = await resolveProxyRunner(request)
        if ('error' in resolved) return resolved.error
        const { runner } = resolved

        if (runner.transport === 'stdio') {
          return handleStdioAcpProxyPost(runner, request)
        }
        if (runner.transport !== 'http-sse') {
          return jsonError(`Runner "${runner.label}" uses WebSocket, not HTTP/SSE`, 400)
        }

        const upstreamHeaders = buildUpstreamHeaders(runner, request, {
          accept: 'text/event-stream, application/json',
          contentType: 'application/json',
        })
        const bodyText = await request.text()

        try {
          const init: BunFetchInit = {
            method: 'POST',
            headers: upstreamHeaders,
            body: bodyText,
            signal: request.signal,
            timeout: false,
          }
          const upstream = await fetch(runner.url, init)
          return toProxyResponse(upstream)
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          return jsonError(`ACP upstream unreachable: ${msg}`, 502)
        }
      },
    },
  },
})
