import { createFileRoute } from '@tanstack/react-router'
import { closeStdioBridge, handleStdioAcpProxyPost } from '../server/acp-stdio'
import { getStoredRunner, resolveAcpBearerToken } from '../server/runners'

export const Route = createFileRoute('/api/acp-proxy')({
  server: {
    handlers: {
      DELETE: async ({ request }) => {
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
        const url = new URL(request.url)
        const runnerId = url.searchParams.get('runnerId')
        if (!runnerId) {
          return new Response(JSON.stringify({ error: 'Missing runnerId query parameter' }), {
            status: 400,
            headers: { 'content-type': 'application/json' },
          })
        }

        const runner = await getStoredRunner(runnerId)
        if (!runner || runner.kind !== 'acp') {
          return new Response(JSON.stringify({ error: `ACP runner "${runnerId}" not found` }), {
            status: 404,
            headers: { 'content-type': 'application/json' },
          })
        }
        if (runner.transport === 'stdio') {
          return handleStdioAcpProxyPost(runner, request)
        }
        if (runner.transport !== 'http-sse') {
          return new Response(
            JSON.stringify({ error: `Runner "${runner.label}" uses WebSocket, not HTTP/SSE` }),
            { status: 400, headers: { 'content-type': 'application/json' } },
          )
        }

        const upstreamHeaders = new Headers()
        upstreamHeaders.set(
          'accept',
          request.headers.get('accept') ?? 'text/event-stream, application/json',
        )
        upstreamHeaders.set(
          'content-type',
          request.headers.get('content-type') ?? 'application/json',
        )

        const token = resolveAcpBearerToken(runner)
        if (token) {
          upstreamHeaders.set('authorization', `Bearer ${token}`)
        }

        // Forward session headers if present (e.g. Acp-Session-Id / Mcp-Session-Id)
        for (const name of ['acp-session-id', 'mcp-session-id', 'x-acp-session-id']) {
          const val = request.headers.get(name)
          if (val) upstreamHeaders.set(name, val)
        }

        const bodyText = await request.text()

        try {
          const upstream = await fetch(runner.url, {
            method: 'POST',
            headers: upstreamHeaders,
            body: bodyText,
            signal: request.signal,
          })

          const responseHeaders = new Headers()
          const ct = upstream.headers.get('content-type')
          if (ct) responseHeaders.set('content-type', ct)
          responseHeaders.set('cache-control', 'no-cache, no-transform')
          for (const name of ['acp-session-id', 'mcp-session-id', 'x-acp-session-id']) {
            const val = upstream.headers.get(name)
            if (val) responseHeaders.set(name, val)
          }

          return new Response(upstream.body, {
            status: upstream.status,
            statusText: upstream.statusText,
            headers: responseHeaders,
          })
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          return new Response(JSON.stringify({ error: `ACP upstream unreachable: ${msg}` }), {
            status: 502,
            headers: { 'content-type': 'application/json' },
          })
        }
      },
    },
  },
})
