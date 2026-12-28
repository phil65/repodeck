import fs from 'node:fs/promises'
import path from 'node:path'
import {
  AcpClient,
  createHttpSseTransport,
  createWebSocketTransport,
  quotaPoolUrl,
  type QuotaPool as AcpQuotaPool,
} from 'acp-web'
import { createStdioTransport } from 'acp-web/stdio'
import { z } from 'zod'
import { evaluateQuotaPolicy, extractPrimaryWindows } from '../lib/quota-policy'
import {
  DEFAULT_QUOTA_POLICY,
  type QuotaHistoryPoint,
  type QuotaOverviewResponse,
  type QuotaPolicyConfig,
  type QuotaPool,
  type RunnerQuotaSnapshot,
} from '../lib/quota-types'
import { isStdioRunnersAllowed } from './acp-registry'
import { isAgyRunner, readAgyUsage } from './agy-usage'
import { getCacheDir, getWorkspaceRoot } from './config'
import { atomicWriteJson, withFileLock } from './json-store'
import {
  loadStoredRunners,
  resolveAcpBearerToken,
  saveT3NativeCredentials,
  type StoredAcpRunner,
  type StoredT3Runner,
} from './runners'
import { probeT3RunnerQuotas } from './t3-native'

const PROBE_TIMEOUT_MS = 10_000
/** An adapter started through npx on a busy machine takes 3 to 10 s until it answers. */
const START_TIMEOUT_MS = 30_000
const HISTORY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
const HISTORY_MAX_POINTS = 1000
const HISTORY_MIN_GAP_MS = 10 * 60 * 1000

const quotaPolicySchema = z.object({
  quotaSource: z.enum(['acp', 't3']).default('acp'),
  autoDispatch: z.boolean().default(false),
  mode: z.enum(['pacing', 'end-of-window']).default('pacing'),
  targetWeeklyPct: z.number().min(10).max(100).default(85),
  shortWindowCeilingPct: z.number().min(10).max(95).default(65),
  endWindowHours: z.number().min(1).max(168).default(24),
  minSurplusPct: z.number().min(1).max(80).default(12),
  maxRecommendedBatch: z.number().int().min(1).max(10).default(3),
  pollIntervalMinutes: z.number().int().min(5).max(240).default(15),
})

interface PersistedQuotaState {
  snapshots: Record<string, RunnerQuotaSnapshot>
  history: QuotaHistoryPoint[]
}

export function normalizePools(rawPools: readonly (AcpQuotaPool | QuotaPool)[]): QuotaPool[] {
  return rawPools.map((p) => ({
    poolId: p.poolId,
    label: p.label ?? null,
    description: p.description ?? null,
    state: p.state ?? null,
    // Agent content: only an absolute http(s) link is kept
    url: quotaPoolUrl(p) ?? null,
    meters: (p.meters ?? []).map((m) => ({
      meterId: m.meterId,
      label: m.label ?? null,
      usedPercent: m.usedPercent ?? null,
      used: m.used ?? null,
      limit: m.limit ?? null,
      remaining: m.remaining ?? null,
      unit: m.unit ?? null,
      window: m.window ?? null,
      resetsAt: m.resetsAt ?? null,
      status: m.status ?? null,
    })),
  }))
}

function getQuotaStatePath(): string {
  return path.join(getCacheDir(), 'quota-state.json')
}

function getQuotaPolicyPath(): string {
  return path.join(getCacheDir(), 'quota-policy.json')
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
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

async function readQuotaState(): Promise<PersistedQuotaState> {
  try {
    const raw = await fs.readFile(getQuotaStatePath(), 'utf8')
    const parsed = JSON.parse(raw) as Partial<PersistedQuotaState>
    return {
      snapshots: parsed.snapshots && typeof parsed.snapshots === 'object' ? parsed.snapshots : {},
      history: Array.isArray(parsed.history) ? parsed.history : [],
    }
  } catch {
    return { snapshots: {}, history: [] }
  }
}

function appendHistoryPoint(history: QuotaHistoryPoint[], snapshot: RunnerQuotaSnapshot): QuotaHistoryPoint[] {
  const cutoff = Date.now() - HISTORY_MAX_AGE_MS
  const pruned = history.filter((pt) => {
    const t = Date.parse(pt.timestamp)
    return Number.isFinite(t) && t >= cutoff
  })

  if (snapshot.status !== 'ok' || !snapshot.checkedAt) {
    return pruned.slice(-HISTORY_MAX_POINTS)
  }

  const { shortWindow, longWindow } = extractPrimaryWindows(snapshot.pools, Date.parse(snapshot.checkedAt))
  if (!shortWindow && !longWindow) {
    return pruned.slice(-HISTORY_MAX_POINTS)
  }

  const nextPoint: QuotaHistoryPoint = {
    timestamp: snapshot.checkedAt,
    runnerId: snapshot.runnerId,
    shortUsedPct: shortWindow ? shortWindow.usedPercent : null,
    longUsedPct: longWindow ? longWindow.usedPercent : null,
    longResetsAt: longWindow?.resetsAt ?? null,
  }

  // Deduplicate rapid identical samples for the same runner
  for (let i = pruned.length - 1; i >= 0; i--) {
    const prev = pruned[i]!
    if (prev.runnerId !== snapshot.runnerId) continue
    const gapMs = Date.parse(nextPoint.timestamp) - Date.parse(prev.timestamp)
    const shortDiff =
      prev.shortUsedPct !== null && nextPoint.shortUsedPct !== null
        ? Math.abs(prev.shortUsedPct - nextPoint.shortUsedPct)
        : prev.shortUsedPct === nextPoint.shortUsedPct
          ? 0
          : 100
    const longDiff =
      prev.longUsedPct !== null && nextPoint.longUsedPct !== null
        ? Math.abs(prev.longUsedPct - nextPoint.longUsedPct)
        : prev.longUsedPct === nextPoint.longUsedPct
          ? 0
          : 100
    if (gapMs < HISTORY_MIN_GAP_MS && shortDiff < 1 && longDiff < 1 && prev.longResetsAt === nextPoint.longResetsAt) {
      return pruned.slice(-HISTORY_MAX_POINTS)
    }
    break
  }

  pruned.push(nextPoint)
  return pruned.slice(-HISTORY_MAX_POINTS)
}

export async function loadQuotaPolicy(): Promise<QuotaPolicyConfig> {
  try {
    const raw = await fs.readFile(getQuotaPolicyPath(), 'utf8')
    const parsed = quotaPolicySchema.safeParse(JSON.parse(raw))
    if (parsed.success) {
      // Phase 1: keep autoDispatch disabled (preview & manual dispatch only)
      return { ...parsed.data, autoDispatch: false }
    }
  } catch {
    // Missing or invalid: fall back to defaults
  }
  return { ...DEFAULT_QUOTA_POLICY }
}

export async function saveQuotaPolicy(patch: Partial<QuotaPolicyConfig>): Promise<QuotaPolicyConfig> {
  const current = await loadQuotaPolicy()
  const merged = quotaPolicySchema.parse({
    ...current,
    ...patch,
    autoDispatch: false,
  })
  await atomicWriteJson(getQuotaPolicyPath(), merged)
  return merged
}

/**
 * Probes a single ACP runner for `quota/status` (`initialize` -> `quota/status` -> `dispose()`).
 * Creates no session and never modifies remote state.
 */
export async function probeAcpRunnerQuota(runner: StoredAcpRunner): Promise<RunnerQuotaSnapshot> {
  const checkedAt = new Date().toISOString()

  if (runner.transport === 'stdio') {
    if (!isStdioRunnersAllowed()) {
      return {
        runnerId: runner.id,
        runnerLabel: runner.label,
        transport: runner.transport,
        status: 'error',
        agentName: null,
        agentVersion: null,
        pools: [],
        checkedAt,
        error: 'Local stdio runners are disabled in server mirror mode.',
      }
    }
    if (!runner.command) {
      return {
        runnerId: runner.id,
        runnerLabel: runner.label,
        transport: runner.transport,
        status: 'error',
        agentName: null,
        agentVersion: null,
        pools: [],
        checkedAt,
        error: 'Stdio runner is missing a command.',
      }
    }
  }

  const token = resolveAcpBearerToken(runner)
  const transport =
    runner.transport === 'stdio'
      ? createStdioTransport({
          command: runner.command!,
          args: runner.args ?? [],
          cwd: runner.defaultCwd || getWorkspaceRoot(),
          env: runner.env,
          unsetEnv: runner.unsetEnv,
          onWarning: () => {},
        })
      : runner.transport === 'websocket'
        ? createWebSocketTransport(runner.url)
        : createHttpSseTransport(runner.url, {
            headers: token ? { Authorization: `Bearer ${token}` } : undefined,
          })

  const client = new AcpClient(transport, {
    clientInfo: { name: 'repodeck-quota', version: '0.1.0' },
  })

  try {
    const init = await withTimeout(client.initialize(), START_TIMEOUT_MS, 'ACP initialize')
    const agentName = init.info?.name ?? null
    const agentVersion = init.info?.version ?? null

    if (!client.supportsQuota) {
      // A stopgap for agy, which has no ACP quota yet (agy-usage.ts): goes when that file goes.
      // Its ACP server is closed first: two agy processes at once sometimes print no usage.
      let pools: QuotaPool[] = []
      if (isAgyRunner(runner)) {
        client.dispose()
        pools = await readAgyUsage(runner, runner.defaultCwd || getWorkspaceRoot())
      }
      return {
        runnerId: runner.id,
        runnerLabel: runner.label,
        transport: runner.transport,
        status: pools.length > 0 ? 'ok' : 'unsupported',
        agentName,
        agentVersion,
        pools,
        checkedAt,
        error: null,
      }
    }

    const res = await withTimeout(client.quotaStatus(), PROBE_TIMEOUT_MS, 'ACP quota/status')
    return {
      runnerId: runner.id,
      runnerLabel: runner.label,
      transport: runner.transport,
      status: 'ok',
      agentName,
      agentVersion,
      pools: Array.isArray(res.pools) ? normalizePools(res.pools) : [],
      checkedAt,
      error: null,
    }
  } catch (err) {
    return {
      runnerId: runner.id,
      runnerLabel: runner.label,
      transport: runner.transport,
      status: 'error',
      agentName: null,
      agentVersion: null,
      pools: [],
      checkedAt,
      error: err instanceof Error ? err.message : String(err),
    }
  } finally {
    try {
      client.dispose()
    } catch {
      // Ignore transport close errors
    }
  }
}

/**
 * Probes all enabled runners for the configured `quotaSource` (`acp` OR `t3`, strictly either-or
 * so overlapping accounts are never duplicated) and persists snapshots + rolling history.
 */
export async function pollAllRunnerQuotas(): Promise<RunnerQuotaSnapshot[]> {
  const [stored, policy] = await Promise.all([loadStoredRunners(), loadQuotaPolicy()])

  let results: RunnerQuotaSnapshot[] = []
  let activeT3RunnerIds: string[] = []

  if (policy.quotaSource === 't3') {
    const t3Runners = stored.filter((r): r is StoredT3Runner => r.kind === 't3' && r.enabled)
    activeT3RunnerIds = t3Runners.map((r) => r.id)
    if (t3Runners.length === 0) return []

    const perRunner = await Promise.all(
      t3Runners.map((r) =>
        probeT3RunnerQuotas(r, {
          onRenewedNativeCreds: async (creds) => {
            await saveT3NativeCredentials(r.id, creds)
          },
        }),
      ),
    )
    results = perRunner.flat()
  } else {
    const acpRunners = stored.filter((r): r is StoredAcpRunner => r.kind === 'acp' && r.enabled)
    if (acpRunners.length === 0) return []
    results = await Promise.all(acpRunners.map((r) => probeAcpRunnerQuota(r)))
  }

  await withFileLock(getQuotaStatePath(), async () => {
    const state = await readQuotaState()
    // For T3, clear stale sub-provider snapshots belonging to the probed T3 runners before saving fresh ones
    if (policy.quotaSource === 't3' && activeT3RunnerIds.length > 0) {
      for (const key of Object.keys(state.snapshots)) {
        if (activeT3RunnerIds.some((id) => key === id || key.startsWith(`${id}::`))) {
          delete state.snapshots[key]
        }
      }
    }
    let history = state.history
    for (const snap of results) {
      state.snapshots[snap.runnerId] = snap
      history = appendHistoryPoint(history, snap)
    }
    state.history = history
    await atomicWriteJson(getQuotaStatePath(), state)
  })

  return results
}

/**
 * Records a live `quota/status_update` snapshot received by an active browser `RunDrawer`
 * session so RepoDeck stays fresh without redundant polling.
 */
export async function recordLiveRunnerQuota(
  runnerId: string,
  pools: readonly (AcpQuotaPool | QuotaPool)[],
  agentInfo?: { name?: string | null; version?: string | null },
): Promise<RunnerQuotaSnapshot | null> {
  const stored = await loadStoredRunners()
  const runner = stored.find((r): r is StoredAcpRunner => r.kind === 'acp' && r.id === runnerId)
  if (!runner) return null

  const snap: RunnerQuotaSnapshot = {
    runnerId: runner.id,
    runnerLabel: runner.label,
    transport: runner.transport,
    status: 'ok',
    agentName: agentInfo?.name ?? null,
    agentVersion: agentInfo?.version ?? null,
    pools: normalizePools(pools),
    checkedAt: new Date().toISOString(),
    error: null,
  }

  await withFileLock(getQuotaStatePath(), async () => {
    const state = await readQuotaState()
    const prev = state.snapshots[runner.id]
    if (!snap.agentName && prev?.agentName) snap.agentName = prev.agentName
    if (!snap.agentVersion && prev?.agentVersion) snap.agentVersion = prev.agentVersion
    state.snapshots[runner.id] = snap
    state.history = appendHistoryPoint(state.history, snap)
    await atomicWriteJson(getQuotaStatePath(), state)
  })

  return snap
}

/**
 * Returns the combined quota overview (snapshots, dry-run pacing verdicts, history, policy).
 * When `refresh` is true, actively probes all enabled ACP runners first.
 */
export async function getQuotaOverview(opts?: { refresh?: boolean }): Promise<QuotaOverviewResponse> {
  if (opts?.refresh) {
    await pollAllRunnerQuotas()
  }

  const [stored, state, policy] = await Promise.all([loadStoredRunners(), readQuotaState(), loadQuotaPolicy()])

  const snapshots: RunnerQuotaSnapshot[] = []

  if (policy.quotaSource === 't3') {
    const t3Runners = stored.filter((r): r is StoredT3Runner => r.kind === 't3' && r.enabled)
    for (const r of t3Runners) {
      const savedProviderSnaps = Object.values(state.snapshots).filter(
        (s) => s.runnerId === r.id || s.runnerId.startsWith(`${r.id}::`),
      )
      if (savedProviderSnaps.length > 0) {
        snapshots.push(...savedProviderSnaps)
      } else {
        snapshots.push({
          runnerId: r.id,
          runnerLabel: r.label,
          transport: 't3',
          status: r.nativeAccessToken || r.autoRenewLocal ? 'never_checked' : 'unsupported',
          pools: [],
          checkedAt: null,
          error:
            r.nativeAccessToken || r.autoRenewLocal
              ? null
              : 'Native quota auth not paired yet — open Runners → Enable Native Quota on this T3 hub.',
        })
      }
    }
  } else {
    const acpRunners = stored.filter((r): r is StoredAcpRunner => r.kind === 'acp' && r.enabled)
    for (const r of acpRunners) {
      const saved = state.snapshots[r.id]
      if (saved) {
        snapshots.push({
          ...saved,
          runnerLabel: r.label,
          transport: r.transport,
        })
      } else {
        snapshots.push({
          runnerId: r.id,
          runnerLabel: r.label,
          transport: r.transport,
          status: 'never_checked',
          pools: [],
          checkedAt: null,
          error: null,
        })
      }
    }
  }

  const nowMs = Date.now()
  const verdicts = snapshots.map((s) => evaluateQuotaPolicy(s, policy, nowMs))
  const activeIds = new Set(snapshots.map((s) => s.runnerId))
  const history = state.history.filter((pt) => activeIds.has(pt.runnerId))

  return {
    snapshots,
    verdicts,
    history,
    policy,
    checkedAt: new Date(nowMs).toISOString(),
  }
}
