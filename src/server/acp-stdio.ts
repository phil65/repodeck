import crypto from 'node:crypto'
import os from 'node:os'
import {
  AcpClient,
  type JsonRpcMessage,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type Meta,
  type SessionConfigOption,
} from 'acp-web'
import { createStdioTransport, type StdioTransport } from 'acp-web/stdio'
import { SSE_KEEPALIVE_COMMENT, SSE_KEEPALIVE_INTERVAL_MS } from '../lib/acp-sse'
import type { EvalAgentConfigOption, EvalAgentOptionsResult } from '../lib/eval-results-types'
import { assertStdioRunnersAllowed } from './acp-registry'
import { getWorkspaceRoot } from './config'
import type { StoredAcpRunner } from './runners'

const BRIDGE_IDLE_TTL_MS = 15 * 60 * 1000
const PROBE_TIMEOUT_MS = 12_000

interface StdioBridgeSession {
  id: string
  runnerId: string
  transport: StdioTransport
  lastActivityAt: number
  stderrTail: string[]
  closed: boolean
  listeners: Set<(msg: JsonRpcMessage) => void>
  closeListeners: Set<(reason?: string) => void>
}

const bridges = new Map<string, StdioBridgeSession>()
let reaperTimer: ReturnType<typeof setInterval> | null = null

function ensureReaper() {
  if (reaperTimer) return
  reaperTimer = setInterval(() => {
    const now = Date.now()
    for (const [id, session] of bridges) {
      if (session.closed || (session.listeners.size === 0 && now - session.lastActivityAt > BRIDGE_IDLE_TTL_MS)) {
        closeStdioBridge(id)
      }
    }
    if (bridges.size === 0 && reaperTimer) {
      clearInterval(reaperTimer)
      reaperTimer = null
    }
  }, 60_000)
  if (typeof reaperTimer.unref === 'function') {
    reaperTimer.unref()
  }
}

export function closeStdioBridge(bridgeId: string): void {
  const session = bridges.get(bridgeId)
  if (!session) return
  bridges.delete(bridgeId)
  session.closed = true
  try {
    session.transport.close()
  } catch {
    // Ignore close errors
  }
}

export function closeAllStdioBridges(): void {
  for (const id of [...bridges.keys()]) {
    closeStdioBridge(id)
  }
}

// Clean up spawned child agents when the RepoDeck server exits
if (typeof process !== 'undefined' && typeof process.once === 'function') {
  process.once('exit', () => closeAllStdioBridges())
}

function createBridgeForRunner(runner: StoredAcpRunner): StdioBridgeSession {
  assertStdioRunnersAllowed()
  if (runner.transport !== 'stdio' || !runner.command) {
    throw new Error(`Runner "${runner.label}" is not a valid stdio ACP runner`)
  }

  const stderrTail: string[] = []
  const transport = createStdioTransport({
    command: runner.command,
    args: runner.args ?? [],
    cwd: runner.defaultCwd || getWorkspaceRoot(),
    env: runner.env,
    unsetEnv: runner.unsetEnv,
    onStderr: (chunk) => {
      const line = chunk.trim()
      if (!line) return
      stderrTail.push(line)
      if (stderrTail.length > 25) stderrTail.shift()
    },
    onWarning: () => {},
  })

  const id = `stdio_${crypto.randomBytes(8).toString('hex')}`
  const session: StdioBridgeSession = {
    id,
    runnerId: runner.id,
    transport,
    lastActivityAt: Date.now(),
    stderrTail,
    closed: false,
    listeners: new Set(),
    closeListeners: new Set(),
  }

  transport.onMessage((msg) => {
    session.lastActivityAt = Date.now()
    for (const cb of session.listeners) {
      try {
        cb(msg)
      } catch {
        // Listener error shouldn't break other listeners
      }
    }
  })

  transport.onClose?.((reason) => {
    session.closed = true
    bridges.delete(id)
    const reasonText =
      typeof reason === 'string'
        ? reason
        : reason instanceof Error
          ? reason.message
          : reason != null
            ? String(reason)
            : undefined
    for (const cb of session.closeListeners) {
      try {
        cb(reasonText)
      } catch {
        // Ignore
      }
    }
  })

  bridges.set(id, session)
  ensureReaper()
  return session
}

function isJsonRpcRequest(msg: JsonRpcMessage): msg is JsonRpcRequest {
  return 'method' in msg && typeof msg.method === 'string' && 'id' in msg && msg.id !== undefined
}

function isJsonRpcResponse(msg: JsonRpcMessage): msg is JsonRpcResponse {
  return !('method' in msg) && 'id' in msg && msg.id !== undefined
}

function isJsonRpcNotification(msg: JsonRpcMessage): msg is JsonRpcNotification {
  return 'method' in msg && (!('id' in msg) || msg.id === undefined)
}

/**
 * Handles a Streamable HTTP / SSE JSON-RPC POST from `acp-web`'s `createHttpSseTransport`
 * against a local stdio ACP child process.
 *
 * - First request (`initialize`, no `acp-session-id` header) spawns a managed stdio bridge
 *   and returns `acp-session-id: <bridgeId>`.
 * - Client responses (permission approvals, elicitation answers) & notifications (`session/cancel`)
 *   are forwarded to child stdin and return `202 Accepted`.
 * - Requests (`session/new`, `session/prompt`, `quota/status`, etc.) stream SSE `data: {...}`
 *   events (forwarding live `session/update`, `quota/status_update`, `session/request_permission`,
 *   `elicitation/create`, `elicitation/complete`) until the matching JSON-RPC response arrives.
 */
export async function handleStdioAcpProxyPost(runner: StoredAcpRunner, request: Request): Promise<Response> {
  try {
    assertStdioRunnersAllowed()
  } catch (err) {
    return new Response(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }), {
      status: 403,
      headers: { 'content-type': 'application/json' },
    })
  }

  let msg: JsonRpcMessage
  try {
    msg = (await request.json()) as JsonRpcMessage
  } catch {
    return new Response(JSON.stringify({ error: 'Invalid JSON-RPC body' }), {
      status: 400,
      headers: { 'content-type': 'application/json' },
    })
  }

  const incomingBridgeId =
    request.headers.get('acp-session-id') ??
    request.headers.get('mcp-session-id') ??
    request.headers.get('x-acp-session-id')

  let session: StdioBridgeSession | undefined
  if (incomingBridgeId) {
    session = bridges.get(incomingBridgeId)
    if (session && (session.closed || session.runnerId !== runner.id)) {
      session = undefined
    }
  }

  if (!session) {
    // Allow spawning on `initialize` (or when no session header was provided yet)
    if (incomingBridgeId && !(isJsonRpcRequest(msg) && msg.method === 'initialize')) {
      return new Response(
        JSON.stringify({
          error: 'Stdio ACP bridge session expired or exited — start a fresh connection.',
        }),
        { status: 410, headers: { 'content-type': 'application/json' } },
      )
    }
    try {
      session = createBridgeForRunner(runner)
    } catch (err) {
      return new Response(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      })
    }
  }

  session.lastActivityAt = Date.now()
  const bridgeId = session.id

  // Client notification or response to an agent-initiated request (permission / elicitation)
  if (!isJsonRpcRequest(msg)) {
    if (!isJsonRpcNotification(msg) && !isJsonRpcResponse(msg)) {
      return new Response(JSON.stringify({ error: 'Malformed JSON-RPC message' }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      })
    }
    try {
      await session.transport.send(msg)
      return new Response(null, {
        status: 202,
        headers: { 'acp-session-id': bridgeId },
      })
    } catch (err) {
      return new Response(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }), {
        status: 502,
        headers: { 'content-type': 'application/json' },
      })
    }
  }

  const reqId = msg.id
  const activeSession = session
  const encoder = new TextEncoder()

  let cancelFinish: (() => void) | null = null

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let finished = false
      let keepAliveTimer: ReturnType<typeof setTimeout> | null = null

      const clearKeepAlive = () => {
        if (keepAliveTimer !== null) {
          clearTimeout(keepAliveTimer)
          keepAliveTimer = null
        }
      }

      const finish = () => {
        if (finished) return
        finished = true
        clearKeepAlive()
        activeSession.listeners.delete(onMessage)
        activeSession.closeListeners.delete(onClose)
        activeSession.lastActivityAt = Date.now()
        request.signal.removeEventListener('abort', onAbort)
        try {
          controller.close()
        } catch {
          // Already closed
        }
      }
      cancelFinish = finish

      const scheduleKeepAlive = () => {
        clearKeepAlive()
        if (finished) return
        keepAliveTimer = setTimeout(() => {
          keepAliveTimer = null
          if (finished) return
          try {
            controller.enqueue(encoder.encode(SSE_KEEPALIVE_COMMENT))
          } catch {
            finish()
            return
          }
          scheduleKeepAlive()
        }, SSE_KEEPALIVE_INTERVAL_MS)
        if (typeof keepAliveTimer.unref === 'function') {
          keepAliveTimer.unref()
        }
      }

      const pushSse = (payload: JsonRpcMessage) => {
        if (finished) return
        scheduleKeepAlive()
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`))
        } catch {
          finish()
        }
      }

      const onMessage = (incoming: JsonRpcMessage) => {
        if (finished) return
        // Final response for THIS request -> emit and close stream
        if (isJsonRpcResponse(incoming) && incoming.id === reqId) {
          pushSse(incoming)
          finish()
          return
        }
        // Responses for *other* concurrent requests belong to their own SSE streams
        if (isJsonRpcResponse(incoming)) {
          return
        }
        // Notifications (`session/update`, `quota/status_update`, `elicitation/complete`) and
        // agent-initiated requests (`session/request_permission`, `elicitation/create`)
        pushSse(incoming)
      }

      const onClose = (reason?: string) => {
        if (finished) return
        const stderrHint =
          activeSession.stderrTail.length > 0 ? ` (${activeSession.stderrTail.slice(-3).join(' | ')})` : ''
        pushSse({
          jsonrpc: '2.0',
          id: reqId,
          error: {
            code: -32000,
            message: `Stdio ACP agent exited${reason ? `: ${reason}` : ''}${stderrHint}`,
          },
        })
        finish()
      }

      const onAbort = () => {
        finish()
      }

      activeSession.listeners.add(onMessage)
      activeSession.closeListeners.add(onClose)
      request.signal.addEventListener('abort', onAbort, { once: true })
      scheduleKeepAlive()

      void Promise.resolve()
        .then(() => activeSession.transport.send(msg))
        .catch((err) => {
          pushSse({
            jsonrpc: '2.0',
            id: reqId,
            error: {
              code: -32603,
              message: err instanceof Error ? err.message : String(err),
            },
          })
          finish()
        })
    },
    cancel() {
      cancelFinish?.()
    },
  })

  return new Response(stream, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'acp-session-id': bridgeId,
    },
  })
}

export interface StdioProbeResult {
  ok: boolean
  protocolVersion?: number
  agentName?: string | null
  agentVersion?: string | null
  supportsQuota?: boolean
  authMethods?: string[]
  detail: string
}

/**
 * Spawns a stdio ACP runner, runs `initialize`, reports capabilities/auth/quota, and exits cleanly.
 */
export async function probeStdioAcpRunner(runner: StoredAcpRunner): Promise<StdioProbeResult> {
  assertStdioRunnersAllowed()
  if (runner.transport !== 'stdio' || !runner.command) {
    return { ok: false, detail: 'Not a stdio ACP runner' }
  }

  const stderrLines: string[] = []
  const transport = createStdioTransport({
    command: runner.command,
    args: runner.args ?? [],
    cwd: runner.defaultCwd || getWorkspaceRoot(),
    env: runner.env,
    unsetEnv: runner.unsetEnv,
    onStderr: (chunk) => {
      const s = chunk.trim()
      if (s) stderrLines.push(s)
    },
    onWarning: () => {},
  })

  const client = new AcpClient(transport, {
    clientInfo: { name: 'repodeck-probe', version: '0.1.0' },
  })

  try {
    const init = await new Promise<Awaited<ReturnType<AcpClient['initialize']>>>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`Timed out after ${PROBE_TIMEOUT_MS / 1000}s waiting for initialize`)),
        PROBE_TIMEOUT_MS,
      )
      client.initialize().then(
        (v) => {
          clearTimeout(timer)
          resolve(v)
        },
        (err) => {
          clearTimeout(timer)
          reject(err)
        },
      )
    })

    const agentName = init.info?.name ?? runner.command
    const agentVersion = init.info?.version ?? null
    const supportsQuota = client.supportsQuota
    const authMethods = (init.authMethods ?? []).map((m) => m.name || 'auth')

    const parts = [
      `${agentName}${agentVersion ? ` ${agentVersion}` : ''}`,
      `ACP v${init.protocolVersion}`,
      supportsQuota ? 'quota ✓' : 'no quota',
      authMethods.length > 0 ? `auth: ${authMethods.join(', ')}` : null,
    ].filter(Boolean)

    return {
      ok: true,
      protocolVersion: init.protocolVersion,
      agentName,
      agentVersion,
      supportsQuota,
      authMethods,
      detail: parts.join(' · '),
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    const stderrHint = stderrLines.length > 0 ? ` — ${stderrLines.slice(-2).join(' | ')}` : ''
    return { ok: false, detail: `${msg}${stderrHint}` }
  } finally {
    try {
      client.dispose()
    } catch {
      // Ignore
    }
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out after ${ms / 1000}s waiting for ${label}`)), ms)
    promise.then(
      (v) => {
        clearTimeout(timer)
        resolve(v)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      },
    )
  })
}

function normalizeConfigOptions(raw: SessionConfigOption[] | undefined): EvalAgentConfigOption[] {
  const out: EvalAgentConfigOption[] = []
  for (const opt of raw ?? []) {
    if (opt.type === 'boolean') {
      out.push({
        configId: opt.configId,
        name: opt.name || opt.configId,
        description: opt.description ?? null,
        category: opt.category ?? null,
        type: 'boolean',
        currentValue: Boolean(opt.currentValue),
      })
    } else if (opt.type === 'select') {
      const choices = (opt.options ?? []).flatMap((item) =>
        'options' in item
          ? item.options.map((c) => ({
              value: c.value,
              name: c.name || c.value,
              description: c.description ?? null,
            }))
          : [
              {
                value: item.value,
                name: item.name || item.value,
                description: item.description ?? null,
              },
            ],
      )
      out.push({
        configId: opt.configId,
        name: opt.name || opt.configId,
        description: opt.description ?? null,
        category: opt.category ?? null,
        type: 'select',
        currentValue: opt.currentValue,
        choices,
      })
    }
  }
  return out
}

export interface StdioAcpOptionsProbeSpec {
  command: string
  args?: string[]
  cwd?: string
  env?: Record<string, string>
  unsetEnv?: string[]
  sessionMeta?: Meta
  timeoutMs?: number
}

/**
 * Probes a stdio ACP agent for its live `configOptions` (models, reasoning/thinking effort, speed, etc.).
 * Uses ACP v2 `session/options` (no session created) when the agent advertises `capabilities.session.options`,
 * falling back to `session/new` (`mcpServers: []`) followed by `session/close` for v1/other agents.
 */
export async function probeStdioAcpConfigOptions(spec: StdioAcpOptionsProbeSpec): Promise<EvalAgentOptionsResult> {
  assertStdioRunnersAllowed()
  const cwd = spec.cwd || os.tmpdir()
  const timeoutMs = spec.timeoutMs ?? 20_000
  const stderrLines: string[] = []
  const transport = createStdioTransport({
    command: spec.command,
    args: spec.args ?? [],
    cwd,
    env: spec.env,
    unsetEnv: spec.unsetEnv,
    onStderr: (chunk) => {
      const s = chunk.trim()
      if (s) stderrLines.push(s)
    },
    onWarning: () => {},
  })

  const client = new AcpClient(transport, {
    clientInfo: { name: 'repodeck-probe', version: '0.1.0' },
  })

  let sessionId: string | null = null
  try {
    const init = await withTimeout(client.initialize(), timeoutMs, 'initialize')
    const agentName = init.info?.title ?? init.info?.name ?? spec.command
    const agentVersion = init.info?.version ?? null

    if (client.supportsSessionOptions) {
      try {
        const res = await withTimeout(client.sessionOptions({ cwd }), timeoutMs, 'session/options')
        return {
          agentName,
          agentVersion,
          protocolVersion: init.protocolVersion,
          source: 'session/options',
          options: normalizeConfigOptions(res.configOptions),
        }
      } catch {
        // Fall through to session/new when session/options fails despite being advertised
      }
    }

    const session = await withTimeout(
      client.newSession({
        cwd,
        mcpServers: [],
        ...(spec.sessionMeta ? { _meta: spec.sessionMeta } : {}),
      }),
      timeoutMs,
      'session/new',
    )
    sessionId = session.sessionId
    return {
      agentName,
      agentVersion,
      protocolVersion: init.protocolVersion,
      source: 'session/new',
      options: normalizeConfigOptions(session.configOptions),
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    const stderrHint = stderrLines.length > 0 ? ` — ${stderrLines.slice(-2).join(' | ')}` : ''
    throw new Error(`${msg}${stderrHint}`, { cause: err })
  } finally {
    if (sessionId) {
      try {
        await withTimeout(client.closeSession(sessionId), 2_000, 'session/close')
      } catch {
        // Best-effort cleanup; transport disposal terminates the process either way
      }
    }
    try {
      client.dispose()
    } catch {
      // Ignore
    }
  }
}
