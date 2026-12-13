import crypto from 'node:crypto'
import { createFileRoute } from '@tanstack/react-router'
import {
  handleMcpJsonRpc,
  MCP_PROTOCOL_VERSION,
  type JsonRpcRequest,
} from '../server/mcp-server'

const activeSessions = new Set<string>()

function isAllowedOrigin(origin: string | null): boolean {
  if (!origin) return true
  try {
    const u = new URL(origin)
    const host = u.hostname.toLowerCase()
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host === '[::1]' ||
      host.endsWith('.ts.net')
    ) {
      return true
    }
    const extra = process.env.REPODECK_ALLOWED_ORIGIN?.trim()
    return Boolean(extra && origin === extra)
  } catch {
    return false
  }
}

export const Route = createFileRoute('/api/mcp')({
  server: {
    handlers: {
      POST: async ({ request }) => {
        if (!isAllowedOrigin(request.headers.get('origin'))) {
          return new Response(JSON.stringify({ error: 'Forbidden origin' }), {
            status: 403,
            headers: { 'content-type': 'application/json' },
          })
        }

        let body: unknown
        try {
          body = await request.json()
        } catch {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: null,
              error: { code: -32700, message: 'Parse error' },
            }),
            { status: 400, headers: { 'content-type': 'application/json' } },
          )
        }

        const isBatch = Array.isArray(body)
        const requests = (isBatch ? body : [body]) as JsonRpcRequest[]
        let sessionId = request.headers.get('mcp-session-id')

        const responses = []
        for (const req of requests) {
          if (req.method === 'initialize' && !sessionId) {
            sessionId = crypto.randomUUID()
            activeSessions.add(sessionId)
          }
          const res = await handleMcpJsonRpc(req)
          if (res !== null) responses.push(res)
        }

        const headers = new Headers({
          'mcp-protocol-version': MCP_PROTOCOL_VERSION,
        })
        if (sessionId) {
          headers.set('mcp-session-id', sessionId)
        }

        if (responses.length === 0) {
          return new Response(null, { status: 202, headers })
        }

        headers.set('content-type', 'application/json')
        return new Response(JSON.stringify(isBatch ? responses : responses[0]), {
          status: 200,
          headers,
        })
      },
      DELETE: async ({ request }) => {
        const sid = request.headers.get('mcp-session-id')
        if (sid) activeSessions.delete(sid)
        return new Response(null, { status: 204 })
      },
    },
  },
})
