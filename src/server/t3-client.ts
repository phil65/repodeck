/**
 * Thin TypeScript client for T3 Code environments' `/mcp` endpoint.
 *
 * Faithful port of `pyt3client`'s `auth.py` + `mcp.py` (which mirror upstream
 * `apps/server/src/peer/PeerLinks.ts` and `PeerMcpClient.ts` in `pingdotgg/t3code`):
 * - Headless OAuth 2.1 + PKCE S256 sign-in using a one-time pairing code or app
 *   approval code (`READ-…`, `SUPERVISED-…`, `EDITS-…`, `AUTO-…`, `FULL-…`).
 * - Streamable HTTP MCP JSON-RPC (`2025-06-18`) with `mcp-session-id` tracking,
 *   automatic single reopen on 404, JSON + SSE decoding, and no `Origin` header.
 */

import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import { promisify } from 'node:util'
import type {
  T3AccessLevel,
  T3EnvironmentInfo,
  T3PendingQuestion,
  T3ProjectInfo,
  T3ProviderInfo,
  T3ThreadItemSummary,
} from '../lib/runner-types'

const execFileAsync = promisify(execFile)

export const T3_MCP_PROTOCOL_VERSION = '2025-06-18'
const DEFAULT_CLIENT_NAME = 'repodeck'
const REDIRECT_URI = 'http://127.0.0.1/repodeck'

const APPROVAL_CODE_PREFIXES: Record<string, T3AccessLevel> = {
  READ: 'read-only',
  SUPERVISED: 'approval-required',
  EDITS: 'auto-accept-edits',
  AUTO: 'auto',
  FULL: 'full-access',
}

const APPROVAL_CODE_REGEX = /^(READ|SUPERVISED|EDITS|AUTO|FULL)-([23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{12})$/i

export interface T3EnvironmentDescriptor {
  environmentId: string
  label?: string
  version?: string
  [key: string]: unknown
}

export interface T3PairedCredentials {
  baseUrl: string
  environmentId: string
  accessToken: string
  expiresAt: string
  scopes: string[]
  access: T3AccessLevel
  clientId: string
}

export function normalizeT3BaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, '')
  return trimmed.endsWith('/mcp') ? trimmed.slice(0, -4) : trimmed
}

export function isLoopbackT3Url(rawUrl: string): boolean {
  try {
    const u = new URL(normalizeT3BaseUrl(rawUrl))
    const host = u.hostname.toLowerCase()
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
  } catch {
    return false
  }
}

/**
 * Mints a short-lived one-time pairing code from the local `t3` CLI without touching
 * `~/.t3/userdata` directly. Only intended for loopback T3 servers owned by the local user.
 */
export async function createLocalT3PairingCode(opts?: { ttl?: string; label?: string }): Promise<string> {
  const args = ['auth', 'pairing', 'create', '--ttl', opts?.ttl ?? '5m', '--label', opts?.label ?? 'repodeck', '--json']
  let stdout: string
  try {
    const res = await execFileAsync('t3', args, { timeout: 10_000 })
    stdout = res.stdout.trim()
  } catch (err: any) {
    const detail = [err?.stderr, err?.stdout, err?.message].filter(Boolean).join(' ').trim()
    throw new Error(`Failed to run "t3 auth pairing create --json": ${detail}`, { cause: err })
  }

  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(stdout) as Record<string, unknown>
  } catch {
    throw new Error(`Unexpected non-JSON output from t3 CLI: ${stdout.slice(0, 200)}`)
  }
  const code =
    (typeof parsed.credential === 'string' && parsed.credential) ||
    (typeof parsed.code === 'string' && parsed.code) ||
    (typeof parsed.token === 'string' && parsed.token) ||
    ''
  if (!code) {
    throw new Error(`t3 CLI JSON output did not contain a "credential" field`)
  }
  return code
}

export function parseT3ApprovalCode(code: string): { access: T3AccessLevel; canonicalCode: string } | null {
  const match = APPROVAL_CODE_REGEX.exec(code.trim())
  if (!match) return null
  const prefix = match[1].toUpperCase()
  const access = APPROVAL_CODE_PREFIXES[prefix]
  if (!access) return null
  return { access, canonicalCode: `${prefix}-${match[2].toUpperCase()}` }
}

function base64Url(buf: Buffer): string {
  return buf.toString('base64url')
}

async function formatOAuthError(response: Response, what: string): Promise<Error> {
  const text = await response.text().catch(() => '')
  let detail = text || response.statusText
  try {
    const body = JSON.parse(text) as Record<string, unknown>
    const desc = body.error_description ?? body.message ?? body.error
    if (typeof desc === 'string' && desc) detail = desc
  } catch {
    // keep raw text
  }
  return new Error(`${what} failed (HTTP ${response.status}): ${detail}`)
}

export async function fetchT3Descriptor(baseUrl: string): Promise<T3EnvironmentDescriptor> {
  const origin = normalizeT3BaseUrl(baseUrl)
  const url = `${origin}/.well-known/t3/environment`
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) })
  if (!res.ok) {
    throw new Error(`${url} is not a T3 Code environment (HTTP ${res.status})`)
  }
  const data = (await res.json()) as Record<string, unknown>
  const environmentId =
    (typeof data.environmentId === 'string' && data.environmentId) ||
    (typeof data.environment_id === 'string' && data.environment_id) ||
    ''
  if (!environmentId) {
    throw new Error(`Unexpected environment descriptor from ${url}: missing environmentId`)
  }
  return { ...data, environmentId }
}

export async function pairT3Environment(opts: {
  baseUrl: string
  pairingCode: string
  access?: T3AccessLevel
  clientName?: string
}): Promise<T3PairedCredentials> {
  const origin = normalizeT3BaseUrl(opts.baseUrl)
  const clientName = opts.clientName ?? DEFAULT_CLIENT_NAME
  let access: T3AccessLevel = opts.access ?? 'auto'
  let code = opts.pairingCode.trim()

  const approval = parseT3ApprovalCode(code)
  if (approval) {
    access = approval.access
    code = approval.canonicalCode
  }

  const descriptor = await fetchT3Descriptor(origin)

  const metaRes = await fetch(`${origin}/.well-known/oauth-authorization-server`, {
    signal: AbortSignal.timeout(15_000),
  })
  if (!metaRes.ok) {
    throw new Error(`Environment does not offer MCP sign-in (HTTP ${metaRes.status})`)
  }
  const metadata = (await metaRes.json()) as {
    registration_endpoint?: string
    token_endpoint?: string
  }
  if (!metadata.registration_endpoint || !metadata.token_endpoint) {
    throw new Error('OAuth metadata missing registration_endpoint or token_endpoint')
  }

  const regRes = await fetch(metadata.registration_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: clientName,
      redirect_uris: [REDIRECT_URI],
    }),
    signal: AbortSignal.timeout(15_000),
  })
  if (regRes.status !== 200 && regRes.status !== 201) {
    throw await formatOAuthError(regRes, 'Client registration')
  }
  const registered = (await regRes.json()) as { client_id?: string }
  if (!registered.client_id) {
    throw new Error('Client registration response missing client_id')
  }

  const verifier = base64Url(crypto.randomBytes(32))
  const challenge = base64Url(crypto.createHash('sha256').update(verifier, 'ascii').digest())
  const state = base64Url(crypto.randomBytes(16))
  const resource = `${origin}/mcp`

  const decisionRes = await fetch(`${origin}/oauth/mcp/decision`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      authorization: {
        response_type: 'code',
        client_id: registered.client_id,
        redirect_uri: REDIRECT_URI,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state,
        resource,
      },
      decision: {
        _tag: 'pairing-code',
        access,
        code,
      },
    }),
    signal: AbortSignal.timeout(15_000),
  })
  if (!decisionRes.ok) {
    throw await formatOAuthError(decisionRes, 'Pairing approval')
  }
  const decisionBody = (await decisionRes.json()) as {
    redirectTo?: string
    redirect_to?: string
  }
  const redirectTo = decisionBody.redirectTo ?? decisionBody.redirect_to
  if (!redirectTo) {
    throw new Error('Approval response missing redirectTo')
  }
  const redirectUrl = new URL(redirectTo)
  const returnedState = redirectUrl.searchParams.get('state')
  const authCode = redirectUrl.searchParams.get('code')
  if (returnedState !== state || !authCode) {
    const reason =
      redirectUrl.searchParams.get('error_description') ??
      redirectUrl.searchParams.get('error') ??
      'no authorization code'
    throw new Error(`Approval was refused: ${reason}`)
  }

  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    code: authCode,
    redirect_uri: REDIRECT_URI,
    client_id: registered.client_id,
    code_verifier: verifier,
    resource,
  })
  const tokenRes = await fetch(metadata.token_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
    signal: AbortSignal.timeout(15_000),
  })
  if (!tokenRes.ok) {
    throw await formatOAuthError(tokenRes, 'Token exchange')
  }
  const tokenBody = (await tokenRes.json()) as {
    access_token?: string
    expires_in?: number
    scope?: string
  }
  if (!tokenBody.access_token) {
    throw new Error('Token exchange response missing access_token')
  }
  const expiresIn = typeof tokenBody.expires_in === 'number' ? tokenBody.expires_in : 30 * 86400
  const expiresAt = new Date(Date.now() + expiresIn * 1000).toISOString()

  return {
    baseUrl: origin,
    environmentId: descriptor.environmentId,
    accessToken: tokenBody.access_token,
    expiresAt,
    scopes: (tokenBody.scope ?? '').split(/\s+/).filter(Boolean),
    access,
    clientId: registered.client_id,
  }
}

export async function revokeT3Token(baseUrl: string, token: string): Promise<boolean> {
  const origin = normalizeT3BaseUrl(baseUrl)
  try {
    const metaRes = await fetch(`${origin}/.well-known/oauth-authorization-server`, {
      signal: AbortSignal.timeout(10_000),
    })
    if (!metaRes.ok) return false
    const metadata = (await metaRes.json()) as { revocation_endpoint?: string }
    if (!metadata.revocation_endpoint) return false
    const form = new URLSearchParams({
      token,
      token_type_hint: 'access_token',
    })
    const res = await fetch(metadata.revocation_endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
      signal: AbortSignal.timeout(10_000),
    })
    return res.ok || res.status === 204
  } catch {
    return false
  }
}

interface JsonRpcResponse {
  jsonrpc?: string
  id?: number | string | null
  result?: Record<string, unknown>
  error?: { code: number; message: string; data?: unknown }
}

interface McpCallToolResult {
  content?: Array<{ type: string; text?: string }>
  structuredContent?: Record<string, unknown>
  isError?: boolean
}

function parseMcpResponseBody(contentType: string, text: string): JsonRpcResponse[] {
  if (!contentType.includes('text/event-stream')) {
    return [JSON.parse(text) as JsonRpcResponse]
  }
  const messages: JsonRpcResponse[] = []
  for (const event of text.replace(/\r\n/g, '\n').split('\n\n')) {
    const data = event
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart())
      .join('\n')
    if (!data) continue
    const parsed = JSON.parse(data) as JsonRpcResponse
    if (parsed && typeof parsed === 'object' && 'id' in parsed) {
      messages.push(parsed)
    }
  }
  return messages
}

/**
 * Stateful Streamable HTTP MCP session for one T3 Code hub.
 */
export class T3McpSession {
  private readonly mcpUrl: string
  private readonly token: string
  private sessionId: string | null = null
  private nextId = 1
  private openingPromise: Promise<string> | null = null

  constructor(baseUrl: string, accessToken: string) {
    this.mcpUrl = `${normalizeT3BaseUrl(baseUrl)}/mcp`
    this.token = accessToken
  }

  private headers(sessionId: string | null): Record<string, string> {
    const h: Record<string, string> = {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      authorization: `Bearer ${this.token}`,
    }
    if (sessionId) {
      h['mcp-session-id'] = sessionId
      h['mcp-protocol-version'] = T3_MCP_PROTOCOL_VERSION
    }
    return h
  }

  private async open(): Promise<string> {
    const res = await fetch(this.mcpUrl, {
      method: 'POST',
      headers: this.headers(null),
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 0,
        method: 'initialize',
        params: {
          protocolVersion: T3_MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: DEFAULT_CLIENT_NAME, version: '0.1.0' },
        },
      }),
      signal: AbortSignal.timeout(20_000),
    })

    if (res.status === 401) {
      throw new Error('T3 environment rejected the credential (HTTP 401). It may be expired or revoked — pair again.')
    }
    if (!res.ok && res.status !== 202) {
      const body = await res.text().catch(() => '')
      throw new Error(`T3 MCP initialize failed (HTTP ${res.status}): ${body.slice(0, 300)}`)
    }

    const sessionId = res.headers.get('mcp-session-id')
    if (!sessionId) {
      throw new Error('T3 MCP initialize did not return an mcp-session-id header')
    }
    const text = await res.text()
    this.extractResult('initialize', res.headers.get('content-type') ?? '', text, 0)

    const notifyRes = await fetch(this.mcpUrl, {
      method: 'POST',
      headers: this.headers(sessionId),
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/initialized',
      }),
      signal: AbortSignal.timeout(15_000),
    })
    if (!notifyRes.ok && notifyRes.status !== 202) {
      throw new Error(`T3 MCP notifications/initialized failed (HTTP ${notifyRes.status})`)
    }
    this.sessionId = sessionId
    return sessionId
  }

  private async ensureSession(staleSessionId?: string | null): Promise<string> {
    if (this.sessionId && this.sessionId !== staleSessionId) {
      return this.sessionId
    }
    if (!this.openingPromise) {
      this.sessionId = null
      this.openingPromise = this.open().finally(() => {
        this.openingPromise = null
      })
    }
    return this.openingPromise
  }

  private extractResult(
    method: string,
    contentType: string,
    bodyText: string,
    requestId: number,
  ): Record<string, unknown> {
    const messages = parseMcpResponseBody(contentType, bodyText)
    const msg = messages.find((m) => m.id === requestId)
    if (!msg) {
      throw new Error(`${method}: T3 server returned no JSON-RPC response for id ${requestId}`)
    }
    if (msg.error) {
      throw new Error(`${method} MCP error (${msg.error.code}): ${msg.error.message}`)
    }
    if (!msg.result) {
      throw new Error(`${method}: T3 server returned neither result nor error`)
    }
    return msg.result
  }

  async request(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 35_000,
  ): Promise<Record<string, unknown>> {
    await this.ensureSession()
    for (let attempt = 0; attempt < 2; attempt++) {
      const sid = this.sessionId
      const reqId = this.nextId++
      const res = await fetch(this.mcpUrl, {
        method: 'POST',
        headers: this.headers(sid),
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: reqId,
          method,
          params,
        }),
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (res.status === 404 && attempt === 0) {
        await this.ensureSession(sid)
        continue
      }
      if (res.status === 401) {
        throw new Error('T3 credential rejected (HTTP 401). Revoked or expired under Settings → Sharing & access.')
      }
      const text = await res.text()
      if (!res.ok && res.status !== 202) {
        throw new Error(`${method} failed (HTTP ${res.status}): ${text.slice(0, 300)}`)
      }
      return this.extractResult(method, res.headers.get('content-type') ?? '', text, reqId)
    }
    throw new Error(`${method}: T3 MCP session dropped twice`)
  }

  async callTool<T = Record<string, unknown>>(
    name: string,
    args: Record<string, unknown> = {},
    timeoutMs = 35_000,
  ): Promise<T> {
    const raw = (await this.request('tools/call', { name, arguments: args }, timeoutMs)) as McpCallToolResult
    const text = (raw.content ?? []).map((b) => b.text ?? '').join('')
    if (raw.isError) {
      let detail = text || `T3 tool ${name} failed`
      try {
        const parsed = JSON.parse(text) as { code?: string; message?: string }
        if (parsed.message) {
          detail = parsed.code ? `[${parsed.code}] ${parsed.message}` : parsed.message
        }
      } catch {
        // keep raw text
      }
      throw new Error(detail)
    }
    if (raw.structuredContent && typeof raw.structuredContent === 'object') {
      return raw.structuredContent as T
    }
    if (!text.trim()) {
      return {} as T
    }
    return JSON.parse(text) as T
  }
}

// In-memory session cache keyed by `${baseUrl}::${tokenHash}`
const sessionPool = new Map<string, T3McpSession>()

export function getT3Session(baseUrl: string, accessToken: string): T3McpSession {
  const origin = normalizeT3BaseUrl(baseUrl)
  const tokenHash = crypto.createHash('sha256').update(accessToken).digest('hex').slice(0, 12)
  const key = `${origin}::${tokenHash}`
  let session = sessionPool.get(key)
  if (!session) {
    session = new T3McpSession(origin, accessToken)
    sessionPool.set(key, session)
  }
  return session
}

// ---------------------------------------------------------------------------
// High-level discovery & orchestration helpers
// ---------------------------------------------------------------------------

function asString(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null
}

function asNumber(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

function parseEnvironmentRead(
  raw: Record<string, unknown>,
  fallbackId: string,
  fallbackLabel: string,
  isHub: boolean,
): T3EnvironmentInfo {
  const envObj = (raw.environment ?? raw) as Record<string, unknown>
  const machine = (raw.machine ?? envObj.machine ?? {}) as Record<string, unknown>
  const environmentId =
    asString(envObj.environmentId) ?? asString(envObj.id) ?? asString(raw.environmentId) ?? fallbackId
  const label = asString(envObj.label) ?? asString(envObj.name) ?? asString(machine.hostname) ?? fallbackLabel

  const loadRaw = machine.loadAverage ?? machine.loadAvg
  const loadAvg = Array.isArray(loadRaw) ? loadRaw.filter((n): n is number => typeof n === 'number') : null

  const memTotal =
    asNumber(machine.totalMemoryMb) ??
    (asNumber(machine.totalMemoryBytes) ? Math.round(Number(machine.totalMemoryBytes) / 1048576) : null)
  const memFree =
    asNumber(machine.freeMemoryMb) ??
    (asNumber(machine.freeMemoryBytes) ? Math.round(Number(machine.freeMemoryBytes) / 1048576) : null)

  return {
    environmentId,
    label,
    isHub,
    online: true,
    hostname: asString(machine.hostname),
    platform: asString(machine.platform) ?? asString(machine.os),
    loadAvg,
    cpuCount: asNumber(machine.cpuCount) ?? asNumber(machine.cpus),
    memoryFreeMb: memFree,
    memoryTotalMb: memTotal,
    error: null,
  }
}

export async function discoverT3Environments(
  session: T3McpSession,
  hubEnvironmentId: string,
  hubLabel: string,
): Promise<{
  environments: T3EnvironmentInfo[]
  projectsByEnv: Record<string, T3ProjectInfo[]>
  providersByEnv: Record<string, T3ProviderInfo[]>
}> {
  const environments: T3EnvironmentInfo[] = []
  const projectsByEnv: Record<string, T3ProjectInfo[]> = {}
  const providersByEnv: Record<string, T3ProviderInfo[]> = {}

  // 1. Read hub environment info + linked peers
  let hubInfo: T3EnvironmentInfo = {
    environmentId: hubEnvironmentId,
    label: hubLabel,
    isHub: true,
    online: true,
    error: null,
  }
  try {
    const rawHub = await session.callTool<Record<string, unknown>>('t3_environment_read', {})
    hubInfo = parseEnvironmentRead(rawHub, hubEnvironmentId, hubLabel, true)
  } catch (err) {
    hubInfo = {
      ...hubInfo,
      online: false,
      error: err instanceof Error ? err.message : String(err),
    }
  }
  environments.push(hubInfo)

  try {
    const linksRaw = await session.callTool<Record<string, unknown>>('t3_environment_links', {})
    const linksList = (linksRaw.links ?? linksRaw.environments ?? linksRaw.items ?? []) as Array<
      Record<string, unknown>
    >
    for (const link of linksList) {
      const peerId = asString(link.environmentId) ?? asString(link.id)
      if (!peerId || peerId === hubInfo.environmentId) continue
      const peerLabel = asString(link.label) ?? asString(link.name) ?? asString(link.url) ?? peerId
      const reachable =
        typeof link.online === 'boolean'
          ? link.online
          : typeof link.reachable === 'boolean'
            ? link.reachable
            : link.status === 'connected' || link.status === 'online'
      if (reachable) {
        try {
          const peerRead = await session.callTool<Record<string, unknown>>(
            't3_environment_read',
            { environmentId: peerId },
            10_000,
          )
          environments.push(parseEnvironmentRead(peerRead, peerId, peerLabel, false))
          continue
        } catch (err) {
          environments.push({
            environmentId: peerId,
            label: peerLabel,
            isHub: false,
            online: false,
            error: err instanceof Error ? err.message : String(err),
          })
          continue
        }
      }
      environments.push({
        environmentId: peerId,
        label: peerLabel,
        isHub: false,
        online: false,
        error: asString(link.error) ?? 'Offline',
      })
    }
  } catch {
    // Peer links may not be available on older servers or read-only tokens
  }

  // 2. For every online environment, fetch projects + provider/model capabilities in parallel
  await Promise.all(
    environments
      .filter((e) => e.online)
      .map(async (env) => {
        const envArgs = env.isHub ? {} : { environmentId: env.environmentId }

        try {
          const projRaw = await session.callTool<Record<string, unknown>>('t3_project_list', envArgs, 15_000)
          const projList = (projRaw.projects ?? projRaw.items ?? []) as Array<Record<string, unknown>>
          const mappedProjects: T3ProjectInfo[] = []
          for (const p of projList) {
            const id = asString(p.id) ?? asString(p.projectId) ?? ''
            if (!id) continue
            const workspaceRoot = asString(p.workspaceRoot) ?? asString(p.path)
            const name =
              asString(p.name) ??
              asString(p.title) ??
              (workspaceRoot ? (workspaceRoot.split('/').filter(Boolean).pop() ?? id) : id)
            mappedProjects.push({
              id,
              name,
              workspaceRoot,
              environmentId: env.environmentId,
            })
          }
          projectsByEnv[env.environmentId] = mappedProjects
        } catch {
          projectsByEnv[env.environmentId] = []
        }

        try {
          const capsRaw = await session.callTool<Record<string, unknown>>('orchestrator_capabilities', envArgs, 15_000)
          const provList = (capsRaw.providers ?? []) as Array<Record<string, unknown>>
          providersByEnv[env.environmentId] = provList
            .map((p) => {
              const providerInstanceId =
                asString(p.providerInstanceId) ?? asString(p.instanceId) ?? asString(p.id) ?? ''
              if (!providerInstanceId) return null
              const provider = asString(p.provider) ?? asString(p.kind) ?? providerInstanceId
              const label = asString(p.label) ?? asString(p.name) ?? provider
              const rawModels = (p.models ?? []) as Array<Record<string, unknown>>
              const models = rawModels
                .map((m) => {
                  const id = asString(m.id) ?? asString(m.model) ?? ''
                  if (!id) return null
                  return { id, name: asString(m.name) ?? asString(m.label) ?? id }
                })
                .filter((x): x is { id: string; name: string } => x !== null)
              return {
                providerInstanceId,
                provider,
                label,
                models,
              } satisfies T3ProviderInfo
            })
            .filter((x): x is T3ProviderInfo => x !== null)
        } catch {
          providersByEnv[env.environmentId] = []
        }
      }),
  )

  return { environments, projectsByEnv, providersByEnv }
}

/**
 * The T3 project of a repo: by its full key, by the folder it is cloned to here, by a folder that
 * ends in `owner/repo`, or else by the repo's bare name. A bare name is no match for a project in
 * the folder of another known repo. Throws when several projects fit.
 */
export function matchT3Project(
  projects: T3ProjectInfo[],
  repo: { key: string; localPath?: string | null },
  otherRepoPaths: string[],
): T3ProjectInfo | undefined {
  const folderOf = (p: T3ProjectInfo) => p.workspaceRoot?.replace(/\/+$/, '').toLowerCase() ?? ''
  const key = repo.key.toLowerCase()
  // Without the host that a key can start with
  const fullName = key.split('/').slice(-2).join('/')
  const bareName = fullName.split('/').pop()!
  const localPath = repo.localPath?.toLowerCase()
  const otherPaths = new Set(otherRepoPaths.map((p) => p.toLowerCase()))

  const rules: Array<(p: T3ProjectInfo) => boolean> = [
    (p) => fullName !== bareName && [key, fullName].includes(p.name.toLowerCase()),
    (p) => Boolean(localPath) && folderOf(p) === localPath,
    (p) => fullName !== bareName && folderOf(p).endsWith(`/${fullName}`),
    (p) => (p.name.toLowerCase() === bareName || folderOf(p).endsWith(`/${bareName}`)) && !otherPaths.has(folderOf(p)),
  ]
  for (const rule of rules) {
    const matches = projects.filter(rule)
    const folders = new Set(matches.map((p) => folderOf(p) || p.id))
    if (folders.size === 1) return matches[0]
    if (folders.size > 1) {
      const list = matches.map((p) => `"${p.name}" (${p.workspaceRoot ?? p.id})`).join(', ')
      throw new Error(
        `Several T3 projects match "${repo.key}": ${list}. Name the right one "${key}" in T3, or pass workspaceStrategy: "scratch".`,
      )
    }
  }
  return undefined
}

export async function launchT3Thread(
  session: T3McpSession,
  opts: {
    environmentId?: string
    isHub?: boolean
    projectId?: string | null
    scratch?: boolean
    title: string
    message: string
    modelSelection?: { instanceId: string; model: string } | null
    workspaceStrategy?: 'worktree' | 'default' | 'scratch'
    baseRef?: string | null
    clientRequestId?: string
  },
): Promise<{
  threadId: string
  runId: string | null
  link: string | null
}> {
  const args: Record<string, unknown> = {
    title: opts.title,
    message: opts.message,
    clientRequestId: opts.clientRequestId ?? crypto.randomUUID(),
  }

  if (opts.environmentId && !opts.isHub) {
    args.environmentId = opts.environmentId
  }

  if (opts.scratch || opts.workspaceStrategy === 'scratch' || !opts.projectId) {
    args.scratch = true
  } else {
    args.projectId = opts.projectId
    if (opts.workspaceStrategy === 'worktree') {
      args.workspaceStrategy = opts.baseRef ? { type: 'worktree', baseRef: opts.baseRef } : { type: 'worktree' }
    }
  }

  if (opts.modelSelection) {
    args.modelSelection = {
      instanceId: opts.modelSelection.instanceId,
      model: opts.modelSelection.model,
    }
  }

  const raw = await session.callTool<Record<string, unknown>>('t3_thread_launch', args, 45_000)
  const threadId = asString(raw.threadId) ?? asString(raw.id)
  if (!threadId) {
    throw new Error(`t3_thread_launch returned no threadId: ${JSON.stringify(raw).slice(0, 200)}`)
  }
  return {
    threadId,
    runId: asString(raw.runId),
    link: asString(raw.link) ?? asString(raw.url),
  }
}

export async function pollT3Thread(
  session: T3McpSession,
  opts: {
    environmentId?: string | null
    isHub?: boolean
    threadId: string
  },
): Promise<{
  threadStatus: string | null
  activeRunId: string | null
  items: T3ThreadItemSummary[]
  pendingQuestions: T3PendingQuestion[]
  waitingApproval: boolean
}> {
  const baseArgs: Record<string, unknown> = { threadId: opts.threadId }
  if (opts.environmentId && !opts.isHub) {
    baseArgs.environmentId = opts.environmentId
  }

  const [readRaw, pendingRaw] = await Promise.all([
    session.callTool<Record<string, unknown>>('t3_thread_read', { ...baseArgs, view: 'activity', limit: 40 }, 20_000),
    session
      .callTool<Record<string, unknown>>('t3_pending_request', { ...baseArgs, action: 'list' }, 10_000)
      .catch(() => ({})),
  ])

  const threadObj = (readRaw.thread ?? readRaw) as Record<string, unknown>
  const threadStatus = asString(readRaw.status) ?? asString(threadObj.status) ?? asString(readRaw.runStatus) ?? null
  const activeRunId = asString(readRaw.activeRunId) ?? asString(threadObj.activeRunId) ?? null

  const rawItems = (readRaw.items ?? readRaw.messages ?? []) as Array<Record<string, unknown>>
  let waitingApproval = false
  const items: T3ThreadItemSummary[] = rawItems.map((it, idx) => {
    const kind = asString(it.kind) ?? asString(it.type) ?? 'item'
    const status = asString(it.status)
    if ((kind === 'approval_request' || kind === 'approval') && (status === 'waiting' || status === 'pending')) {
      waitingApproval = true
    }
    const text =
      asString(it.text) ??
      asString(it.content) ??
      asString(it.message) ??
      asString(it.prompt) ??
      asString(it.summary) ??
      null
    return {
      id: asString(it.id) ?? asString(it.itemId) ?? `item-${idx}`,
      kind,
      role: asString(it.role),
      status,
      title: asString(it.title) ?? asString(it.toolName) ?? asString(it.name),
      text,
      createdAt: asString(it.createdAt) ?? asString(it.timestamp),
    }
  })

  const pendingObj = (pendingRaw ?? {}) as Record<string, unknown>
  const requestIds: string[] = Array.isArray(pendingObj.requestIds)
    ? pendingObj.requestIds.filter((x): x is string => typeof x === 'string' && x.length > 0)
    : []

  const pendingQuestions: T3PendingQuestion[] = []
  if (requestIds.length > 0) {
    const readResults = await Promise.all(
      requestIds.slice(0, 10).map(async (requestId) => {
        try {
          const detail = await session.callTool<Record<string, unknown>>(
            't3_pending_request',
            { ...baseArgs, action: 'read', requestId },
            10_000,
          )
          const rawQs = Array.isArray(detail.questions) ? (detail.questions as Array<Record<string, unknown>>) : []
          const questions = rawQs
            .map((q) => {
              const qId = asString(q.id)
              const qText = asString(q.question) ?? asString(q.prompt) ?? ''
              if (!qId) return null
              const rawOpts = Array.isArray(q.options) ? (q.options as Array<Record<string, unknown>>) : []
              const options = rawOpts
                .map((o) => {
                  const label = asString(o.label) ?? asString(o.title) ?? asString(o.value)
                  if (!label) return null
                  return {
                    label,
                    description: asString(o.description),
                    value: asString(o.value),
                  }
                })
                .filter((x): x is NonNullable<typeof x> => x !== null)
              return {
                id: qId,
                header: asString(q.header),
                question: qText,
                options,
                multiSelect: q.multiSelect === true,
                allowCustomAnswer: q.allowCustomAnswer !== false,
                initialAnswer: asString(q.initialAnswer),
                required: q.required !== false,
              }
            })
            .filter((x): x is NonNullable<typeof x> => x !== null)
          return {
            id: requestId,
            questions,
            prompt: questions[0]?.question ?? requestId,
            kind: 'user_input',
          } satisfies T3PendingQuestion
        } catch {
          return {
            id: requestId,
            questions: [],
            prompt: requestId,
            kind: 'user_input',
          } satisfies T3PendingQuestion
        }
      }),
    )
    pendingQuestions.push(...readResults)
  } else {
    const rawPending = (pendingObj.requests ?? pendingObj.items ?? pendingObj.questions ?? []) as Array<
      Record<string, unknown>
    >
    for (let idx = 0; idx < rawPending.length; idx++) {
      const q = rawPending[idx]
      pendingQuestions.push({
        id: asString(q.id) ?? asString(q.requestId) ?? `q-${idx}`,
        questions: [],
        prompt: asString(q.prompt) ?? asString(q.question) ?? asString(q.title),
        kind: asString(q.kind) ?? asString(q.type),
      })
    }
  }

  return {
    threadStatus,
    activeRunId,
    items,
    pendingQuestions,
    waitingApproval,
  }
}

export async function sendT3ThreadMessage(
  session: T3McpSession,
  opts: {
    environmentId?: string | null
    isHub?: boolean
    threadId: string
    message: string
  },
): Promise<{ runId: string | null }> {
  const args: Record<string, unknown> = {
    threadId: opts.threadId,
    message: opts.message,
    mode: 'auto',
  }
  if (opts.environmentId && !opts.isHub) {
    args.environmentId = opts.environmentId
  }
  const raw = await session.callTool<Record<string, unknown>>('t3_thread_send', args, 30_000)
  return { runId: asString(raw.runId) }
}

export async function respondT3PendingRequest(
  session: T3McpSession,
  opts: {
    environmentId?: string | null
    isHub?: boolean
    threadId: string
    requestId: string
    answers: Record<string, string | string[]>
  },
): Promise<void> {
  const args: Record<string, unknown> = {
    action: 'respond',
    threadId: opts.threadId,
    requestId: opts.requestId,
    answers: opts.answers,
  }
  if (opts.environmentId && !opts.isHub) {
    args.environmentId = opts.environmentId
  }
  await session.callTool('t3_pending_request', args, 20_000)
}

export async function interruptT3Thread(
  session: T3McpSession,
  opts: {
    environmentId?: string | null
    isHub?: boolean
    threadId: string
    runId?: string | null
    force?: boolean
  },
): Promise<void> {
  const args: Record<string, unknown> = { threadId: opts.threadId }
  if (opts.environmentId && !opts.isHub) {
    args.environmentId = opts.environmentId
  }
  if (opts.runId) {
    args.runId = opts.runId
  }
  await session.callTool(opts.force ? 't3_thread_force_stop' : 't3_thread_interrupt', args, 20_000)
}

export async function cloneAndRegisterT3Project(
  session: T3McpSession,
  opts: {
    environmentId: string
    isHub: boolean
    title: string
    destinationPath: string
    remoteUrl?: string | null
    skipClone?: boolean
  },
): Promise<T3ProjectInfo> {
  const envArgs = opts.isHub ? {} : { environmentId: opts.environmentId }

  if (!opts.skipClone && opts.remoteUrl) {
    await session.callTool(
      't3_project_clone',
      {
        ...envArgs,
        remoteUrl: opts.remoteUrl,
        destinationPath: opts.destinationPath,
      },
      90_000,
    )
  }

  const created = await session.callTool<Record<string, unknown>>(
    't3_project_create',
    {
      ...envArgs,
      title: opts.title,
      workspaceRoot: opts.destinationPath,
    },
    30_000,
  )

  const projObj = (created.project ?? created) as Record<string, unknown>
  const id = asString(projObj.id) ?? asString(projObj.projectId) ?? asString(created.projectId)
  if (!id) {
    throw new Error(`t3_project_create returned no project id: ${JSON.stringify(created).slice(0, 200)}`)
  }

  return {
    id,
    name: asString(projObj.name) ?? asString(projObj.title) ?? opts.title,
    workspaceRoot: asString(projObj.workspaceRoot) ?? opts.destinationPath,
    environmentId: opts.environmentId,
  }
}
