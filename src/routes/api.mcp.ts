import crypto from 'node:crypto'
import { createFileRoute } from '@tanstack/react-router'
import {
  handleMcpJsonRpc,
  MCP_PROTOCOL_VERSION,
  type JsonRpcRequest,
} from '../server/mcp-server'

const activeSessions = new Set<string>()

function isAllowedOrigin(origin: string | null, request: Request): boolean {
  if (!origin) return true
  try {
    const u = new URL(origin)
    const host = u.hostname.toLowerCase()
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') {
      return true
    }
    const reqUrl = new URL(request.url)
    if (u.origin === reqUrl.origin) {
      return true
    }
    const reqHost = request.headers.get('x-forwarded-host') || request.headers.get('host')
    if (reqHost && u.host.toLowerCase() === reqHost.toLowerCase()) {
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
      GET: async () => {
        return new Response(
          JSON.stringify({ error: 'Method Not Allowed: SSE stream is not supported on this endpoint' }),
          {
            status: 405,
            headers: {
              Allow: 'POST, DELETE',
              'content-type': 'application/json',
            },
          },
        )
      },
      POST: async ({ request }) => {
        if (!isAllowedOrigin(request.headers.get('origin'), request)) {
          return new Response(JSON.stringify({ error: 'Forbidden origin' }), {
            status: 403,
            headers: { 'content-type': 'application/json' },
          })
        }

        const contentType = (request.headers.get('content-type') ?? '').toLowerCase()
        if (!contentType.includes('application/json')) {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: null,
              error: { code: -32600, message: 'Content-Type must be application/json' },
            }),
            { status: 415, headers: { 'content-type': 'application/json' } },
          )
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
        const requests: unknown[] = Array.isArray(body) ? body : [body]
        let sessionId = request.headers.get('mcp-session-id')

        const responses = []
        for (const req of requests) {
          if (
            req &&
            typeof req === 'object' &&
            (req as JsonRpcRequest).method === 'initialize' &&
            !sessionId
          ) {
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
