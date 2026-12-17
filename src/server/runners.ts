import crypto from 'node:crypto'
import path from 'node:path'
import { AcpClient, createHttpSseTransport } from 'acp-web'
import { z } from 'zod'
import { getCacheDir } from './config'
import {
  atomicWriteJson,
  readValidatedListStore,
  updateValidatedListStore,
} from './json-store'
import {
  acpTransportKindSchema,
  t3AccessLevelSchema,
  type AcpRunnerSummary,
  type AgentRunRecord,
  type RunnerSummary,
  type T3RunnerSummary,
} from '../lib/runner-types'

const storedAcpRunnerSchema = z.object({
  id: z.string().min(1),
  kind: z.literal('acp'),
  label: z.string().min(1),
  transport: acpTransportKindSchema,
  url: z.string().default(''),
  command: z.string().min(1).optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  unsetEnv: z.array(z.string()).optional(),
  registryId: z.string().min(1).optional(),
  registryVersion: z.string().min(1).optional(),
  tokenEnv: z
    .string()
    .regex(/^[A-Z0-9_]+$/)
    .optional(),
  bearerToken: z.string().optional(),
  defaultCwd: z.string().optional(),
  enabled: z.boolean().default(true),
  createdAt: z.string(),
})

const storedT3RunnerSchema = z.object({
  id: z.string().min(1),
  kind: z.literal('t3'),
  label: z.string().min(1),
  baseUrl: z.string().url(),
  environmentId: z.string().min(1),
  accessToken: z.string().min(1),
  expiresAt: z.string(),
  scopes: z.array(z.string()).default([]),
  access: t3AccessLevelSchema,
  clientId: z.string().min(1),
  autoRenewLocal: z.boolean().optional(),
  nativeAccessToken: z.string().min(1).optional(),
  nativeExpiresAt: z.string().optional(),
  enabled: z.boolean().default(true),
  createdAt: z.string(),
})

const storedRunnerSchema = z.discriminatedUnion('kind', [
  storedAcpRunnerSchema,
  storedT3RunnerSchema,
])

export type StoredAcpRunner = z.infer<typeof storedAcpRunnerSchema>
export type StoredT3Runner = z.infer<typeof storedT3RunnerSchema>
export type StoredRunner = z.infer<typeof storedRunnerSchema>

const agentRunSchema = z.object({
  id: z.string().min(1),
  runnerId: z.string().min(1),
  runnerKind: z.enum(['acp', 't3']),
  runnerLabel: z.string().min(1),
  repoKey: z.string().min(1),
  repoFullName: z.string().nullable().optional(),
  localPath: z.string().nullable().optional(),
  watcherId: z.string().nullable().optional(),
  taskId: z.string().nullable().optional(),
  title: z.string().min(1),
  prompt: z.string(),
  status: z.enum(['starting', 'running', 'waiting', 'completed', 'failed', 'cancelled']),
  createdAt: z.string(),
  updatedAt: z.string(),
  acpSessionId: z.string().nullable().optional(),
  acpCwd: z.string().nullable().optional(),
  t3EnvironmentId: z.string().nullable().optional(),
  t3EnvironmentLabel: z.string().nullable().optional(),
  t3ProjectId: z.string().nullable().optional(),
  t3ThreadId: z.string().nullable().optional(),
  t3RunId: z.string().nullable().optional(),
  t3Link: z.string().nullable().optional(),
  t3ModelLabel: z.string().nullable().optional(),
  t3WorkspaceStrategy: z.enum(['worktree', 'default', 'scratch']).nullable().optional(),
  lastMessagePreview: z.string().nullable().optional(),
  error: z.string().nullable().optional(),
})

function getRunnersJsonPath(): string {
  return path.join(getCacheDir(), 'runners.json')
}

function getRunsJsonPath(): string {
  return path.join(getCacheDir(), 'agent-runs.json')
}

export async function loadStoredRunners(): Promise<StoredRunner[]> {
  try {
    const res = await readValidatedListStore(getRunnersJsonPath(), 'runners', storedRunnerSchema)
    return res.items
  } catch {
    return []
  }
}

export async function saveStoredRunners(runners: StoredRunner[]): Promise<void> {
  await atomicWriteJson(getRunnersJsonPath(), { runners }, { mode: 0o600 })
}

export function resolveAcpBearerToken(runner: StoredAcpRunner): string | null {
  if (runner.bearerToken?.trim()) return runner.bearerToken.trim()
  if (runner.tokenEnv) {
    const fromEnv = process.env[runner.tokenEnv]?.trim()
    if (fromEnv) return fromEnv
  }
  return null
}

export function toRunnerSummary(runner: StoredRunner): RunnerSummary {
  if (runner.kind === 'acp') {
    const summary: AcpRunnerSummary = {
      id: runner.id,
      kind: 'acp',
      label: runner.label,
      transport: runner.transport,
      url: runner.url,
      command: runner.command,
      args: runner.args,
      env: runner.env,
      unsetEnv: runner.unsetEnv,
      registryId: runner.registryId,
      registryVersion: runner.registryVersion,
      tokenEnv: runner.tokenEnv,
      hasToken: Boolean(resolveAcpBearerToken(runner)),
      defaultCwd: runner.defaultCwd,
      enabled: runner.enabled,
      createdAt: runner.createdAt,
    }
    return summary
  }
  const summary: T3RunnerSummary = {
    id: runner.id,
    kind: 't3',
    label: runner.label,
    baseUrl: runner.baseUrl,
    environmentId: runner.environmentId,
    access: runner.access,
    expiresAt: runner.expiresAt,
    clientId: runner.clientId,
    scopes: runner.scopes,
    autoRenewLocal: runner.autoRenewLocal,
    hasNativeQuota: Boolean(runner.nativeAccessToken),
    nativeExpiresAt: runner.nativeExpiresAt,
    enabled: runner.enabled,
    createdAt: runner.createdAt,
  }
  return summary
}

export async function listRunnerSummaries(): Promise<RunnerSummary[]> {
  const stored = await loadStoredRunners()
  return stored.map(toRunnerSummary)
}

export async function getStoredRunner(id: string): Promise<StoredRunner | null> {
  const stored = await loadStoredRunners()
  return stored.find((r) => r.id === id) ?? null
}

export async function upsertAcpRunner(input: {
  id?: string
  label: string
  transport: 'http-sse' | 'websocket' | 'stdio'
  url?: string
  command?: string
  args?: string[]
  env?: Record<string, string>
  unsetEnv?: string[]
  registryId?: string
  registryVersion?: string
  tokenEnv?: string
  bearerToken?: string
  defaultCwd?: string
  enabled?: boolean
}): Promise<AcpRunnerSummary> {
  if (input.transport === 'stdio') {
    if (!input.command?.trim()) {
      throw new Error('Stdio ACP runner requires a command')
    }
  } else {
    if (!input.url?.trim()) {
      throw new Error(`${input.transport} ACP runner requires a URL`)
    }
  }

  return updateValidatedListStore(
    getRunnersJsonPath(),
    'runners',
    storedRunnerSchema,
    (runners) => {
      const existingIdx = input.id ? runners.findIndex((r) => r.id === input.id) : -1
      const existing = existingIdx >= 0 ? runners[existingIdx] : null
      const id = input.id ?? `acp-${crypto.randomBytes(4).toString('hex')}`

      const next: StoredAcpRunner = {
        id,
        kind: 'acp',
        label: input.label.trim(),
        transport: input.transport,
        url: input.transport === 'stdio' ? '' : (input.url ?? '').trim(),
        command: input.transport === 'stdio' ? input.command?.trim() : undefined,
        args:
          input.transport === 'stdio' && input.args && input.args.length > 0
            ? input.args
            : undefined,
        env:
          input.transport === 'stdio' && input.env && Object.keys(input.env).length > 0
            ? input.env
            : undefined,
        unsetEnv:
          input.transport === 'stdio' && input.unsetEnv && input.unsetEnv.length > 0
            ? input.unsetEnv
            : undefined,
        registryId: input.registryId?.trim() || undefined,
        registryVersion: input.registryVersion?.trim() || undefined,
        tokenEnv: input.tokenEnv?.trim() || undefined,
        bearerToken:
          input.bearerToken !== undefined
            ? input.bearerToken.trim() || undefined
            : existing?.kind === 'acp'
              ? existing.bearerToken
              : undefined,
        defaultCwd: input.defaultCwd?.trim() || undefined,
        enabled: input.enabled ?? true,
        createdAt: existing?.createdAt ?? new Date().toISOString(),
      }

      if (existingIdx >= 0) {
        runners[existingIdx] = next
      } else {
        runners.push(next)
      }
      return { next: runners, result: toRunnerSummary(next) as AcpRunnerSummary }
    },
    { mode: 0o600 },
  )
}

export async function savePairedT3Runner(input: {
  label: string
  baseUrl: string
  environmentId: string
  accessToken: string
  expiresAt: string
  scopes: string[]
  access: T3RunnerSummary['access']
  clientId: string
  autoRenewLocal?: boolean
}): Promise<T3RunnerSummary> {
  return updateValidatedListStore(
    getRunnersJsonPath(),
    'runners',
    storedRunnerSchema,
    (runners) => {
      const existingIdx = runners.findIndex(
        (r) => r.kind === 't3' && r.environmentId === input.environmentId,
      )
      const existing = existingIdx >= 0 ? runners[existingIdx] : null
      const id = existing ? existing.id : `t3-${crypto.randomBytes(4).toString('hex')}`

      const next: StoredT3Runner = {
        id,
        kind: 't3',
        label: input.label.trim(),
        baseUrl: input.baseUrl,
        environmentId: input.environmentId,
        accessToken: input.accessToken,
        expiresAt: input.expiresAt,
        scopes: input.scopes,
        access: input.access,
        clientId: input.clientId,
        autoRenewLocal:
          input.autoRenewLocal ??
          (existing?.kind === 't3' ? existing.autoRenewLocal : undefined),
        nativeAccessToken:
          existing?.kind === 't3' ? existing.nativeAccessToken : undefined,
        nativeExpiresAt:
          existing?.kind === 't3' ? existing.nativeExpiresAt : undefined,
        enabled: true,
        createdAt: existing ? existing.createdAt : new Date().toISOString(),
      }

      if (existingIdx >= 0) {
        runners[existingIdx] = next
      } else {
        runners.push(next)
      }
      return { next: runners, result: toRunnerSummary(next) as T3RunnerSummary }
    },
    { mode: 0o600 },
  )
}

export async function saveT3NativeCredentials(
  runnerId: string,
  creds: { nativeAccessToken: string; nativeExpiresAt: string },
): Promise<T3RunnerSummary | null> {
  return updateValidatedListStore<StoredRunner, T3RunnerSummary | null>(
    getRunnersJsonPath(),
    'runners',
    storedRunnerSchema,
    (runners) => {
      let updated: T3RunnerSummary | null = null
      const next = runners.map((r) => {
        if (r.kind !== 't3' || r.id !== runnerId) return r
        const patched: StoredT3Runner = {
          ...r,
          nativeAccessToken: creds.nativeAccessToken,
          nativeExpiresAt: creds.nativeExpiresAt,
        }
        updated = toRunnerSummary(patched) as T3RunnerSummary
        return patched
      })
      return { next, result: updated, skipWrite: updated === null }
    },
    { mode: 0o600 },
  )
}

export async function removeStoredRunner(id: string): Promise<StoredRunner | null> {
  return updateValidatedListStore(
    getRunnersJsonPath(),
    'runners',
    storedRunnerSchema,
    (runners) => {
      const idx = runners.findIndex((r) => r.id === id)
      if (idx < 0) return { next: runners, result: null, skipWrite: true }
      const [removed] = runners.splice(idx, 1)
      return { next: runners, result: removed }
    },
    { mode: 0o600 },
  )
}

// ---------------------------------------------------------------------------
// Agent run history persistence (both ACP and T3 runs)
// ---------------------------------------------------------------------------

const MAX_STORED_RUNS = 80

export async function loadAgentRuns(): Promise<AgentRunRecord[]> {
  try {
    const res = await readValidatedListStore(getRunsJsonPath(), 'runs', agentRunSchema)
    return res.items
  } catch {
    return []
  }
}

export async function createAgentRun(
  partial: Omit<AgentRunRecord, 'id' | 'createdAt' | 'updatedAt'>,
): Promise<AgentRunRecord> {
  const now = new Date().toISOString()
  const run: AgentRunRecord = {
    ...partial,
    id: `run-${crypto.randomBytes(5).toString('hex')}`,
    createdAt: now,
    updatedAt: now,
  }
  return updateValidatedListStore(getRunsJsonPath(), 'runs', agentRunSchema, (runs) => {
    runs.unshift(run)
    return { next: runs.slice(0, MAX_STORED_RUNS), result: run }
  })
}

export async function updateAgentRun(
  id: string,
  patch: Partial<AgentRunRecord>,
): Promise<AgentRunRecord | null> {
  return updateValidatedListStore(getRunsJsonPath(), 'runs', agentRunSchema, (runs) => {
    const idx = runs.findIndex((r) => r.id === id)
    if (idx < 0) return { next: runs, result: null, skipWrite: true }
    const updated: AgentRunRecord = {
      ...runs[idx],
      ...patch,
      id: runs[idx].id,
      updatedAt: new Date().toISOString(),
    }
    runs[idx] = updated
    return { next: runs.slice(0, MAX_STORED_RUNS), result: updated }
  })
}

export async function deleteAgentRun(id: string): Promise<void> {
  await updateValidatedListStore(getRunsJsonPath(), 'runs', agentRunSchema, (runs) => {
    const next = runs.filter((r) => r.id !== id)
    return { next, result: undefined, skipWrite: next.length === runs.length }
  })
}

export async function probeHttpAcpRunner(runner: StoredAcpRunner): Promise<{
  ok: boolean
  detail: string
  protocolVersion?: number
  agentName?: string
  agentVersion?: string | null
  supportsQuota?: boolean
  authMethods?: string[]
}> {
  if (runner.transport !== 'http-sse' || !runner.url) {
    return { ok: false, detail: 'Not an HTTP/SSE ACP runner' }
  }

  const token = resolveAcpBearerToken(runner)
  const transport = createHttpSseTransport(runner.url, {
    headers: token ? { Authorization: `Bearer ${token}` } : undefined,
  })
  const client = new AcpClient(transport, {
    clientInfo: { name: 'repodeck-probe', version: '0.1.0' },
  })

  try {
    const init = await new Promise<Awaited<ReturnType<AcpClient['initialize']>>>(
      (resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error('Timed out after 8s waiting for ACP initialize')),
          8000,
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
      },
    )

    const agentName = init.info?.name ?? runner.label
    const agentVersion = init.info?.version ?? null
    const supportsQuota = client.supportsQuota
    const authMethods = (init.authMethods ?? []).map((m) => m.name || 'auth')

    const parts = [
      `${agentName}${agentVersion ? ` ${agentVersion}` : ''}`,
      `ACP v${init.protocolVersion}`,
      transport.connectionId ? 'Streamable HTTP' : 'HTTP/SSE',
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
    return { ok: false, detail: err instanceof Error ? err.message : String(err) }
  } finally {
    try {
      client.dispose()
    } catch {
      // Ignore
    }
    await transport.closed.catch(() => {})
  }
}
