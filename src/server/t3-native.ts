import type { QuotaMeter, QuotaPool, RunnerQuotaSnapshot } from '../lib/quota-types'
import { createLocalT3PairingCode, isLoopbackT3Url } from './t3-client'
import type { StoredT3Runner } from './runners'

const ORCHESTRATION_PROTOCOL = 2
const TOKEN_EXCHANGE_GRANT = 'urn:ietf:params:oauth:grant-type:token-exchange'
const BOOTSTRAP_TOKEN_TYPE = 'urn:t3:params:oauth:token-type:environment-bootstrap'
const ACCESS_TOKEN_TYPE = 'urn:t3:params:oauth:token-type:access_token'
const RPC_TIMEOUT_MS = 12_000

export interface T3NativeCredentials {
  nativeAccessToken: string
  nativeExpiresAt: string
}

export interface T3UsageLimitWindow {
  id: string
  kind: 'session' | 'weekly' | 'monthly' | 'other' | string
  label: string
  modelIds?: string[]
  providerIds?: string[]
  usedPercent: number
  resetsAt?: string
  windowDurationMins?: number
}

export interface T3ProviderUsageLimits {
  checkedAt: string
  windows: T3UsageLimitWindow[]
  zeroSpendCap?: boolean
  needsUsageAccess?: boolean
  unavailable?: { reason: string; message?: string }
}

export interface T3NativeProviderEntry {
  instanceId: string
  driver: string
  displayName?: string
  enabled?: boolean
  installed?: boolean
  version?: string | null
  status?: string
  usageLimits?: T3ProviderUsageLimits | null
}

const DRIVER_LABELS: Record<string, string> = {
  claudeAgent: 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
  grok: 'Grok',
  cursor: 'Grok Build',
  opencode: 'OpenCode',
  pi: 'Pi',
  muse: 'Muse Code',
}

function normalizeOrigin(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, '').replace(/\/mcp$/, '')
}

/**
 * Exchanges a one-time T3 pairing token (from `t3 auth pairing create` or T3 Settings)
 * for a 30-day native WebSocket RPC bearer token.
 */
export async function signInT3Native(opts: {
  baseUrl: string
  pairingToken: string
  label?: string
}): Promise<T3NativeCredentials> {
  const origin = normalizeOrigin(opts.baseUrl)
  const form = new URLSearchParams({
    grant_type: TOKEN_EXCHANGE_GRANT,
    subject_token: opts.pairingToken.trim(),
    subject_token_type: BOOTSTRAP_TOKEN_TYPE,
    requested_token_type: ACCESS_TOKEN_TYPE,
    client_label: opts.label ?? 'repodeck-quota',
    client_device_type: 'bot',
  })

  const res = await fetch(`${origin}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
    signal: AbortSignal.timeout(10_000),
  })

  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new Error(`T3 native sign-in failed (HTTP ${res.status}): ${body.slice(0, 240)}`)
  }

  const data = (await res.json()) as { access_token?: string; expires_in?: number }
  if (!data.access_token) {
    throw new Error('T3 native sign-in response missing access_token')
  }
  const expiresInSec = typeof data.expires_in === 'number' ? data.expires_in : 30 * 24 * 3600
  return {
    nativeAccessToken: data.access_token,
    nativeExpiresAt: new Date(Date.now() + expiresInSec * 1000).toISOString(),
  }
}

async function fetchWebsocketUrl(baseUrl: string, nativeAccessToken: string): Promise<string> {
  const origin = normalizeOrigin(baseUrl)
  const res = await fetch(`${origin}/api/auth/websocket-ticket`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${nativeAccessToken}`,
      'x-t3-orchestration-protocol': String(ORCHESTRATION_PROTOCOL),
    },
    signal: AbortSignal.timeout(8_000),
  })
  if (res.status === 401 || res.status === 403) {
    throw new Error('T3_NATIVE_AUTH_EXPIRED')
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new Error(`T3 websocket ticket failed (HTTP ${res.status}): ${body.slice(0, 200)}`)
  }
  const data = (await res.json()) as { ticket?: string }
  if (!data.ticket) {
    throw new Error('T3 websocket ticket response missing ticket')
  }
  const wsOrigin = origin.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:')
  return `${wsOrigin}/ws?orchestrationProtocol=${ORCHESTRATION_PROTOCOL}&wsTicket=${encodeURIComponent(data.ticket)}`
}

/**
 * Performs a single Effect-RPC request over T3's native WebSocket and closes cleanly.
 */
async function callT3NativeRpc<T>(
  baseUrl: string,
  nativeAccessToken: string,
  tag: string,
  payload: Record<string, unknown>,
): Promise<T> {
  const wsUrl = await fetchWebsocketUrl(baseUrl, nativeAccessToken)

  return new Promise<T>((resolve, reject) => {
    let settled = false
    const ws = new WebSocket(wsUrl)
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try {
        ws.close()
      } catch {
        // Ignore
      }
      reject(new Error(`T3 native RPC "${tag}" timed out after ${RPC_TIMEOUT_MS}ms`))
    }, RPC_TIMEOUT_MS)

    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        ws.close()
      } catch {
        // Ignore
      }
      fn()
    }

    ws.addEventListener('open', () => {
      ws.send(
        JSON.stringify({
          _tag: 'Request',
          id: '1',
          tag,
          payload,
          headers: [],
        }),
      )
    })

    ws.addEventListener('message', (ev) => {
      try {
        const raw = typeof ev.data === 'string' ? ev.data : String(ev.data)
        const frame = JSON.parse(raw) as Record<string, unknown>
        if (frame._tag === 'Ping') {
          ws.send(JSON.stringify({ _tag: 'Pong' }))
          return
        }
        if (frame._tag === 'Defect' || frame._tag === 'ClientProtocolError') {
          finish(() => reject(new Error(`T3 RPC ${String(frame._tag)}: ${JSON.stringify(frame).slice(0, 240)}`)))
          return
        }
        if (frame._tag === 'Exit' && String(frame.requestId) === '1') {
          const exit = frame.exit as
            | { _tag: 'Success'; value: T }
            | { _tag: 'Failure'; cause?: Array<{ _tag?: string; error?: unknown; defect?: unknown }> }
            | undefined
          if (exit?._tag === 'Success') {
            finish(() => resolve(exit.value))
          } else {
            const first = exit?.cause?.[0]
            const errObj = first?.error as { message?: string } | undefined
            const msg = errObj?.message ?? JSON.stringify(first ?? exit).slice(0, 240)
            finish(() => reject(new Error(`T3 RPC "${tag}" failed: ${msg}`)))
          }
        }
      } catch {
        // Ignore non-JSON frames
      }
    })

    ws.addEventListener('error', () => {
      finish(() => reject(new Error(`T3 native WebSocket error connecting to ${normalizeOrigin(baseUrl)}`)))
    })

    ws.addEventListener('close', (ev) => {
      if (!settled) {
        finish(() =>
          reject(new Error(`T3 native WebSocket closed before response (code ${ev.code})`)),
        )
      }
    })
  })
}

function minsToIsoDuration(mins?: number, kind?: string): string | null {
  if (typeof mins === 'number' && mins > 0) {
    if (mins % (24 * 60) === 0) return `P${mins / (24 * 60)}D`
    if (mins % 60 === 0) return `PT${mins / 60}H`
    return `PT${mins}M`
  }
  if (kind === 'session') return 'PT5H'
  if (kind === 'weekly') return 'P7D'
  if (kind === 'monthly') return 'P30D'
  return null
}

/**
 * Converts a single T3 provider's `usageLimits` into RepoDeck's canonical ACP-compatible `QuotaPool[]`.
 */
export function t3ProviderLimitsToQuotaPools(provider: T3NativeProviderEntry): QuotaPool[] {
  const limits = provider.usageLimits
  if (!limits || !Array.isArray(limits.windows) || limits.windows.length === 0) {
    return []
  }

  const planMeters: QuotaMeter[] = []
  const modelPools: QuotaPool[] = []

  for (const w of limits.windows) {
    const windowIso = minsToIsoDuration(w.windowDurationMins, w.kind)
    const isModelScoped = Array.isArray(w.modelIds) && w.modelIds.length > 0
    const meterId =
      w.kind === 'session'
        ? 'five_hour'
        : w.kind === 'weekly'
          ? 'seven_day'
          : w.id || w.kind

    const meter: QuotaMeter = {
      meterId,
      label: w.label || (w.kind === 'session' ? '5-hour limit' : w.kind === 'weekly' ? 'Weekly limit' : w.id),
      usedPercent: w.usedPercent,
      window: windowIso,
      resetsAt: w.resetsAt ?? null,
      status: w.usedPercent >= 100 ? 'exceeded' : w.usedPercent >= 85 ? 'warning' : 'ok',
    }

    if (isModelScoped) {
      modelPools.push({
        poolId: `model_${w.id}`,
        label: w.label,
        state: w.usedPercent >= 100 ? 'exhausted' : 'available',
        meters: [meter],
      })
    } else {
      planMeters.push(meter)
    }
  }

  const pools: QuotaPool[] = []
  if (planMeters.length > 0) {
    const exhausted = planMeters.some((m) => (m.usedPercent ?? 0) >= 100)
    pools.push({
      poolId: 'plan',
      label: `${provider.displayName || DRIVER_LABELS[provider.driver] || provider.driver} usage`,
      state: exhausted ? 'exhausted' : 'available',
      meters: planMeters,
    })
  }
  pools.push(...modelPools)
  return pools
}

/**
 * Probes a paired T3 runner's native WebSocket RPC for per-provider usage limits.
 * Returns one `RunnerQuotaSnapshot` per T3 provider that exposes quota windows
 * (or a single status/error snapshot if native auth isn't enabled yet).
 */
export async function probeT3RunnerQuotas(
  runner: StoredT3Runner,
  opts?: {
    onRenewedNativeCreds?: (creds: T3NativeCredentials) => Promise<void>
  },
): Promise<RunnerQuotaSnapshot[]> {
  const checkedAt = new Date().toISOString()

  let nativeToken = runner.nativeAccessToken
  const expired =
    !nativeToken ||
    (runner.nativeExpiresAt ? Date.parse(runner.nativeExpiresAt) <= Date.now() + 60_000 : false)

  if (expired && runner.autoRenewLocal && isLoopbackT3Url(runner.baseUrl)) {
    try {
      const code = await createLocalT3PairingCode({ ttl: '5m', label: 'repodeck-quota' })
      const creds = await signInT3Native({
        baseUrl: runner.baseUrl,
        pairingToken: code,
        label: 'repodeck-quota',
      })
      nativeToken = creds.nativeAccessToken
      await opts?.onRenewedNativeCreds?.(creds)
    } catch (err) {
      return [
        {
          runnerId: runner.id,
          runnerLabel: runner.label,
          transport: 't3',
          status: 'error',
          pools: [],
          checkedAt,
          error: `Auto-renewing T3 native quota token failed: ${err instanceof Error ? err.message : String(err)}`,
        },
      ]
    }
  }

  if (!nativeToken) {
    return [
      {
        runnerId: runner.id,
        runnerLabel: runner.label,
        transport: 't3',
        status: 'unsupported',
        pools: [],
        checkedAt,
        error: 'Native quota auth not paired yet — open Runners → Enable Native Quota on this T3 hub.',
      },
    ]
  }

  const fetchLimits = async (token: string) =>
    callT3NativeRpc<{ providers?: T3NativeProviderEntry[] }>(
      runner.baseUrl,
      token,
      'server.refreshProviders',
      { limitsOnly: true, fresh: true },
    )

  try {
    let result: { providers?: T3NativeProviderEntry[] }
    try {
      result = await fetchLimits(nativeToken)
    } catch (err) {
      if (
        err instanceof Error &&
        err.message === 'T3_NATIVE_AUTH_EXPIRED' &&
        runner.autoRenewLocal &&
        isLoopbackT3Url(runner.baseUrl)
      ) {
        const code = await createLocalT3PairingCode({ ttl: '5m', label: 'repodeck-quota' })
        const creds = await signInT3Native({
          baseUrl: runner.baseUrl,
          pairingToken: code,
          label: 'repodeck-quota',
        })
        await opts?.onRenewedNativeCreds?.(creds)
        result = await fetchLimits(creds.nativeAccessToken)
      } else {
        throw err
      }
    }

    const providers = Array.isArray(result?.providers) ? result.providers : []
    const snaps: RunnerQuotaSnapshot[] = []

    for (const p of providers) {
      if (p.enabled === false) continue
      const pools = t3ProviderLimitsToQuotaPools(p)
      if (pools.length === 0) continue
      const driverName = p.displayName || DRIVER_LABELS[p.driver] || p.driver
      snaps.push({
        runnerId: `${runner.id}::${p.instanceId || p.driver}`,
        runnerLabel: `${runner.label} · ${driverName}`,
        transport: 't3',
        status: 'ok',
        agentName: driverName,
        agentVersion: p.version ?? null,
        pools,
        checkedAt: p.usageLimits?.checkedAt ?? checkedAt,
        error: null,
      })
    }

    if (snaps.length === 0) {
      return [
        {
          runnerId: runner.id,
          runnerLabel: runner.label,
          transport: 't3',
          status: 'ok',
          agentName: 'T3 Code',
          pools: [],
          checkedAt,
          error: null,
        },
      ]
    }

    return snaps
  } catch (err) {
    return [
      {
        runnerId: runner.id,
        runnerLabel: runner.label,
        transport: 't3',
        status: 'error',
        pools: [],
        checkedAt,
        error: err instanceof Error ? err.message : String(err),
      },
    ]
  }
}
