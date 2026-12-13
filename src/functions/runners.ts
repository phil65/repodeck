import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import {
  acpTransportKindSchema,
  t3AccessLevelSchema,
  type AgentRunStatus,
  type DetectedLocalRunner,
  type T3HubDiscovery,
  type T3RunPollResult,
} from '../lib/runner-types'
import {
  createAgentRun,
  deleteAgentRun,
  getStoredRunner,
  listRunnerSummaries,
  loadAgentRuns,
  removeStoredRunner,
  resolveAcpBearerToken,
  savePairedT3Runner,
  updateAgentRun,
  upsertAcpRunner,
  type StoredT3Runner,
} from '../server/runners'
import {
  cloneAndRegisterT3Project,
  createLocalT3PairingCode,
  discoverT3Environments,
  fetchT3Descriptor,
  getT3Session,
  interruptT3Thread,
  isLoopbackT3Url,
  launchT3Thread,
  pairT3Environment,
  pollT3Thread,
  respondT3PendingRequest,
  revokeT3Token,
  sendT3ThreadMessage,
  type T3McpSession,
} from '../server/t3-client'

const RENEW_WINDOW_MS = 24 * 60 * 60 * 1000

async function renewLocalT3Runner(runner: StoredT3Runner): Promise<StoredT3Runner> {
  if (!isLoopbackT3Url(runner.baseUrl)) {
    throw new Error('Auto-renewal via local t3 CLI is only available for loopback URLs')
  }
  const code = await createLocalT3PairingCode({ ttl: '5m', label: 'repodeck' })
  const creds = await pairT3Environment({
    baseUrl: runner.baseUrl,
    pairingCode: code,
    access: runner.access,
    clientName: 'repodeck',
  })
  await savePairedT3Runner({
    label: runner.label,
    ...creds,
    autoRenewLocal: true,
  })
  const reloaded = await getStoredRunner(runner.id)
  if (reloaded && reloaded.kind === 't3') return reloaded
  return { ...runner, ...creds, autoRenewLocal: true }
}

async function withFreshT3Session<T>(
  runner: StoredT3Runner,
  fn: (session: T3McpSession, activeRunner: StoredT3Runner) => Promise<T>,
): Promise<T> {
  let active = runner
  const expMs = Date.parse(active.expiresAt)
  if (
    active.autoRenewLocal &&
    isLoopbackT3Url(active.baseUrl) &&
    Number.isFinite(expMs) &&
    expMs - Date.now() < RENEW_WINDOW_MS
  ) {
    try {
      active = await renewLocalT3Runner(active)
    } catch {
      // Fall through and try existing token first
    }
  }

  try {
    return await fn(getT3Session(active.baseUrl, active.accessToken), active)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (
      active.autoRenewLocal &&
      isLoopbackT3Url(active.baseUrl) &&
      (msg.includes('HTTP 401') || msg.includes('rejected the credential'))
    ) {
      const renewed = await renewLocalT3Runner(active)
      return fn(getT3Session(renewed.baseUrl, renewed.accessToken), renewed)
    }
    throw err
  }
}

export const getRunners = createServerFn({ method: 'GET' }).handler(async () => {
  return listRunnerSummaries()
})

export const saveAcpRunnerFn = createServerFn({ method: 'POST' })
  .validator(
    z.object({
      id: z.string().min(1).optional(),
      label: z.string().min(1),
      transport: acpTransportKindSchema,
      url: z.string().url(),
      tokenEnv: z
        .string()
        .regex(/^[A-Z0-9_]*$/)
        .optional(),
      bearerToken: z.string().optional(),
      defaultCwd: z.string().optional(),
      enabled: z.boolean().optional(),
    }),
  )
  .handler(async ({ data }) => {
    await upsertAcpRunner(data)
    return listRunnerSummaries()
  })

export const pairT3RunnerFn = createServerFn({ method: 'POST' })
  .validator(
    z.object({
      label: z.string().min(1),
      baseUrl: z.string().url(),
      pairingCode: z.string().min(4),
      access: t3AccessLevelSchema.optional(),
      autoRenewLocal: z.boolean().optional(),
    }),
  )
  .handler(async ({ data }) => {
    const creds = await pairT3Environment({
      baseUrl: data.baseUrl,
      pairingCode: data.pairingCode,
      access: data.access ?? 'auto',
      clientName: 'repodeck',
    })
    const saved = await savePairedT3Runner({
      label: data.label,
      ...creds,
      autoRenewLocal: data.autoRenewLocal ?? isLoopbackT3Url(creds.baseUrl),
    })
    const runners = await listRunnerSummaries()
    return { runner: saved, runners }
  })

export const autoPairLocalT3Fn = createServerFn({ method: 'POST' })
  .validator(
    z.object({
      label: z.string().min(1),
      baseUrl: z.string().url(),
      access: t3AccessLevelSchema.optional(),
    }),
  )
  .handler(async ({ data }) => {
    if (!isLoopbackT3Url(data.baseUrl)) {
      throw new Error(
        'Auto-pairing via local `t3` CLI only works for loopback URLs (http://127.0.0.1:3773). For remote hubs, paste a pairing code or link them as peers to your local T3 hub.',
      )
    }
    const code = await createLocalT3PairingCode({ ttl: '5m', label: 'repodeck' })
    const creds = await pairT3Environment({
      baseUrl: data.baseUrl,
      pairingCode: code,
      access: data.access ?? 'auto',
      clientName: 'repodeck',
    })
    const saved = await savePairedT3Runner({
      label: data.label,
      ...creds,
      autoRenewLocal: true,
    })
    const runners = await listRunnerSummaries()
    return { runner: saved, runners }
  })

export const removeRunnerFn = createServerFn({ method: 'POST' })
  .validator(
    z.object({
      id: z.string().min(1),
      revokeRemote: z.boolean().optional(),
    }),
  )
  .handler(async ({ data }) => {
    const removed = await removeStoredRunner(data.id)
    if (removed && removed.kind === 't3' && data.revokeRemote !== false) {
      await revokeT3Token(removed.baseUrl, removed.accessToken)
    }
    return listRunnerSummaries()
  })

export const testAcpRunnerFn = createServerFn({ method: 'POST' })
  .validator(z.object({ id: z.string().min(1) }))
  .handler(async ({ data }) => {
    const runner = await getStoredRunner(data.id)
    if (!runner || runner.kind !== 'acp') {
      throw new Error('ACP runner not found')
    }

    if (runner.transport === 'websocket') {
      // Check optional HTTP `/health` endpoint for `acp-web bridge` (same host:port)
      try {
        const wsUrl = new URL(runner.url)
        const healthUrl = `${wsUrl.protocol === 'wss:' ? 'https:' : 'http:'}//${wsUrl.host}/health`
        const res = await fetch(healthUrl, { signal: AbortSignal.timeout(4000) })
        if (res.ok) {
          const text = await res.text()
          return { ok: true, detail: `Bridge health OK: ${text.slice(0, 120)}` }
        }
        return {
          ok: true,
          detail: `Endpoint reachable (HTTP ${res.status}); WebSocket connects directly from browser`,
        }
      } catch (err) {
        return {
          ok: false,
          detail: err instanceof Error ? err.message : String(err),
        }
      }
    }

    // HTTP/SSE: send an ACP `initialize` probe
    const headers: Record<string, string> = {
      accept: 'text/event-stream, application/json',
      'content-type': 'application/json',
    }
    const token = resolveAcpBearerToken(runner)
    if (token) headers.authorization = `Bearer ${token}`
    try {
      const res = await fetch(runner.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: 2,
            clientInfo: { name: 'repodeck', version: '0.1.0' },
            capabilities: {},
          },
        }),
        signal: AbortSignal.timeout(8000),
      })
      if (!res.ok) {
        const body = await res.text().catch(() => '')
        return { ok: false, detail: `HTTP ${res.status}: ${body.slice(0, 180)}` }
      }
      const text = await res.text()
      return { ok: true, detail: `ACP initialize OK (${text.slice(0, 140)})` }
    } catch (err) {
      return { ok: false, detail: err instanceof Error ? err.message : String(err) }
    }
  })

export const discoverT3HubFn = createServerFn({ method: 'GET' })
  .validator(z.object({ runnerId: z.string().min(1) }))
  .handler(async ({ data }): Promise<T3HubDiscovery> => {
    const runner = await getStoredRunner(data.runnerId)
    if (!runner || runner.kind !== 't3') {
      throw new Error(`T3 runner "${data.runnerId}" not found`)
    }
    try {
      const { environments, projectsByEnv, providersByEnv } = await withFreshT3Session(
        runner,
        (session, active) =>
          discoverT3Environments(session, active.environmentId, active.label),
      )
      return {
        runnerId: runner.id,
        hubEnvironmentId: runner.environmentId,
        environments,
        projectsByEnv,
        providersByEnv,
        checkedAt: new Date().toISOString(),
        error: null,
      }
    } catch (err) {
      return {
        runnerId: runner.id,
        hubEnvironmentId: runner.environmentId,
        environments: [],
        projectsByEnv: {},
        providersByEnv: {},
        checkedAt: new Date().toISOString(),
        error: err instanceof Error ? err.message : String(err),
      }
    }
  })

// ---------------------------------------------------------------------------
// Agent Run History & T3 Orchestration
// ---------------------------------------------------------------------------

export const getAgentRunsFn = createServerFn({ method: 'GET' }).handler(async () => {
  return loadAgentRuns()
})

export const createAcpRunFn = createServerFn({ method: 'POST' })
  .validator(
    z.object({
      runnerId: z.string().min(1),
      repoKey: z.string().min(1),
      repoFullName: z.string().nullable().optional(),
      localPath: z.string().nullable().optional(),
      watcherId: z.string().nullable().optional(),
      taskId: z.string().nullable().optional(),
      title: z.string().min(1),
      prompt: z.string().min(1),
      acpCwd: z.string().nullable().optional(),
    }),
  )
  .handler(async ({ data }) => {
    const runner = await getStoredRunner(data.runnerId)
    if (!runner || runner.kind !== 'acp') {
      throw new Error(`ACP runner "${data.runnerId}" not found`)
    }
    return createAgentRun({
      runnerId: runner.id,
      runnerKind: 'acp',
      runnerLabel: runner.label,
      repoKey: data.repoKey,
      repoFullName: data.repoFullName ?? null,
      localPath: data.localPath ?? null,
      watcherId: data.watcherId ?? null,
      taskId: data.taskId ?? null,
      title: data.title,
      prompt: data.prompt,
      status: 'starting',
      acpCwd: data.acpCwd ?? runner.defaultCwd ?? data.localPath ?? null,
    })
  })

export const updateAgentRunFn = createServerFn({ method: 'POST' })
  .validator(
    z.object({
      id: z.string().min(1),
      status: z
        .enum(['starting', 'running', 'waiting', 'completed', 'failed', 'cancelled'])
        .optional(),
      acpSessionId: z.string().nullable().optional(),
      lastMessagePreview: z.string().nullable().optional(),
      error: z.string().nullable().optional(),
    }),
  )
  .handler(async ({ data }) => {
    const { id, ...patch } = data
    return updateAgentRun(id, patch)
  })

export const deleteAgentRunFn = createServerFn({ method: 'POST' })
  .validator(z.object({ id: z.string().min(1) }))
  .handler(async ({ data }) => {
    await deleteAgentRun(data.id)
    return loadAgentRuns()
  })

export const dispatchT3TaskFn = createServerFn({ method: 'POST' })
  .validator(
    z.object({
      runnerId: z.string().min(1),
      environmentId: z.string().min(1),
      environmentLabel: z.string().min(1),
      isHub: z.boolean(),
      projectId: z.string().nullable().optional(),
      workspaceStrategy: z.enum(['worktree', 'default', 'scratch']).default('worktree'),
      baseRef: z.string().nullable().optional(),
      modelSelection: z
        .object({
          instanceId: z.string().min(1),
          model: z.string().min(1),
          label: z.string().optional(),
        })
        .nullable()
        .optional(),
      repoKey: z.string().min(1),
      repoFullName: z.string().nullable().optional(),
      localPath: z.string().nullable().optional(),
      watcherId: z.string().nullable().optional(),
      taskId: z.string().nullable().optional(),
      title: z.string().min(1),
      prompt: z.string().min(1),
    }),
  )
  .handler(async ({ data }) => {
    const runner = await getStoredRunner(data.runnerId)
    if (!runner || runner.kind !== 't3') {
      throw new Error(`T3 runner "${data.runnerId}" not found`)
    }
    const launched = await withFreshT3Session(runner, (session) =>
      launchT3Thread(session, {
        environmentId: data.environmentId,
        isHub: data.isHub,
        projectId: data.projectId ?? null,
        scratch: data.workspaceStrategy === 'scratch' || !data.projectId,
        workspaceStrategy: data.workspaceStrategy,
        baseRef: data.baseRef ?? null,
        modelSelection: data.modelSelection
          ? {
              instanceId: data.modelSelection.instanceId,
              model: data.modelSelection.model,
            }
          : null,
        title: data.title,
        message: data.prompt,
      }),
    )

    const fallbackLink = `${runner.baseUrl}/threads/${launched.threadId}`
    return createAgentRun({
      runnerId: runner.id,
      runnerKind: 't3',
      runnerLabel: runner.label,
      repoKey: data.repoKey,
      repoFullName: data.repoFullName ?? null,
      localPath: data.localPath ?? null,
      watcherId: data.watcherId ?? null,
      taskId: data.taskId ?? null,
      title: data.title,
      prompt: data.prompt,
      status: 'running',
      t3EnvironmentId: data.environmentId,
      t3EnvironmentLabel: data.environmentLabel,
      t3ProjectId: data.projectId ?? null,
      t3ThreadId: launched.threadId,
      t3RunId: launched.runId,
      t3Link: launched.link ?? fallbackLink,
      t3ModelLabel: data.modelSelection?.label ?? data.modelSelection?.model ?? null,
      t3WorkspaceStrategy: data.workspaceStrategy,
    })
  })

function inferRunStatusFromT3(
  threadStatus: string | null,
  activeRunId: string | null,
  waitingApproval: boolean,
  pendingQuestionsCount: number,
): AgentRunStatus {
  if (waitingApproval || pendingQuestionsCount > 0) return 'waiting'
  const lower = (threadStatus ?? '').toLowerCase()
  if (lower.includes('wait') || lower.includes('approval') || lower.includes('input')) {
    return 'waiting'
  }
  if (lower.includes('fail') || lower.includes('error')) return 'failed'
  if (lower.includes('cancel') || lower.includes('interrupt') || lower.includes('stop')) {
    return 'cancelled'
  }
  if (activeRunId || lower.includes('run') || lower.includes('active') || lower.includes('stream')) {
    return 'running'
  }
  if (lower === 'idle' || lower === 'completed' || lower === 'done' || lower === 'settled') {
    return 'completed'
  }
  return 'running'
}

export const pollT3RunFn = createServerFn({ method: 'GET' })
  .validator(z.object({ runId: z.string().min(1) }))
  .handler(async ({ data }): Promise<T3RunPollResult> => {
    const runs = await loadAgentRuns()
    const run = runs.find((r) => r.id === data.runId)
    if (!run || run.runnerKind !== 't3' || !run.t3ThreadId) {
      throw new Error(`T3 run "${data.runId}" not found`)
    }
    const runner = await getStoredRunner(run.runnerId)
    if (!runner || runner.kind !== 't3') {
      return {
        run,
        threadStatus: null,
        activeRunId: null,
        items: [],
        pendingQuestions: [],
        waitingApproval: false,
        error: 'Associated T3 runner was removed',
      }
    }

    const isHub = !run.t3EnvironmentId || run.t3EnvironmentId === runner.environmentId
    try {
      const polled = await withFreshT3Session(runner, (session) =>
        pollT3Thread(session, {
          environmentId: run.t3EnvironmentId,
          isHub,
          threadId: run.t3ThreadId!,
        }),
      )

      const nextStatus = inferRunStatusFromT3(
        polled.threadStatus,
        polled.activeRunId,
        polled.waitingApproval,
        polled.pendingQuestions.length,
      )
      const latestText =
        [...polled.items]
          .reverse()
          .find((it) => it.role === 'assistant' && it.text)
          ?.text?.slice(0, 220) ?? run.lastMessagePreview

      const updated =
        (await updateAgentRun(run.id, {
          status: nextStatus,
          t3RunId: polled.activeRunId ?? run.t3RunId,
          lastMessagePreview: latestText ?? null,
          error: null,
        })) ?? run

      return {
        run: updated,
        ...polled,
        error: null,
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return {
        run,
        threadStatus: null,
        activeRunId: null,
        items: [],
        pendingQuestions: [],
        waitingApproval: false,
        error: msg,
      }
    }
  })

export const sendT3FollowUpFn = createServerFn({ method: 'POST' })
  .validator(
    z.object({
      runId: z.string().min(1),
      message: z.string().min(1),
    }),
  )
  .handler(async ({ data }) => {
    const runs = await loadAgentRuns()
    const run = runs.find((r) => r.id === data.runId)
    if (!run || run.runnerKind !== 't3' || !run.t3ThreadId) {
      throw new Error('T3 run not found')
    }
    const runner = await getStoredRunner(run.runnerId)
    if (!runner || runner.kind !== 't3') {
      throw new Error('T3 runner not found')
    }
    const isHub = !run.t3EnvironmentId || run.t3EnvironmentId === runner.environmentId
    const res = await withFreshT3Session(runner, (session) =>
      sendT3ThreadMessage(session, {
        environmentId: run.t3EnvironmentId,
        isHub,
        threadId: run.t3ThreadId!,
        message: data.message,
      }),
    )
    return updateAgentRun(run.id, {
      status: 'running',
      t3RunId: res.runId ?? run.t3RunId,
      error: null,
    })
  })

export const respondT3QuestionFn = createServerFn({ method: 'POST' })
  .validator(
    z.object({
      runId: z.string().min(1),
      requestId: z.string().min(1),
      answers: z.record(z.string(), z.union([z.string(), z.array(z.string())])),
    }),
  )
  .handler(async ({ data }) => {
    const runs = await loadAgentRuns()
    const run = runs.find((r) => r.id === data.runId)
    if (!run || run.runnerKind !== 't3' || !run.t3ThreadId) {
      throw new Error('T3 run not found')
    }
    const runner = await getStoredRunner(run.runnerId)
    if (!runner || runner.kind !== 't3') {
      throw new Error('T3 runner not found')
    }
    const isHub = !run.t3EnvironmentId || run.t3EnvironmentId === runner.environmentId
    await withFreshT3Session(runner, (session) =>
      respondT3PendingRequest(session, {
        environmentId: run.t3EnvironmentId,
        isHub,
        threadId: run.t3ThreadId!,
        requestId: data.requestId,
        answers: data.answers,
      }),
    )
    return updateAgentRun(run.id, { status: 'running', error: null })
  })

export const interruptT3RunFn = createServerFn({ method: 'POST' })
  .validator(
    z.object({
      runId: z.string().min(1),
      force: z.boolean().optional(),
    }),
  )
  .handler(async ({ data }) => {
    const runs = await loadAgentRuns()
    const run = runs.find((r) => r.id === data.runId)
    if (!run || run.runnerKind !== 't3' || !run.t3ThreadId) {
      throw new Error('T3 run not found')
    }
    const runner = await getStoredRunner(run.runnerId)
    if (!runner || runner.kind !== 't3') {
      throw new Error('T3 runner not found')
    }
    const isHub = !run.t3EnvironmentId || run.t3EnvironmentId === runner.environmentId
    await withFreshT3Session(runner, (session) =>
      interruptT3Thread(session, {
        environmentId: run.t3EnvironmentId,
        isHub,
        threadId: run.t3ThreadId!,
        runId: run.t3RunId,
        force: data.force ?? false,
      }),
    )
    return updateAgentRun(run.id, { status: 'cancelled' })
  })

export const cloneOrRegisterT3ProjectFn = createServerFn({ method: 'POST' })
  .validator(
    z.object({
      runnerId: z.string().min(1),
      environmentId: z.string().min(1),
      isHub: z.boolean(),
      title: z.string().min(1),
      destinationPath: z.string().min(1),
      remoteUrl: z.string().url().nullable().optional(),
      skipClone: z.boolean().optional(),
    }),
  )
  .handler(async ({ data }) => {
    const runner = await getStoredRunner(data.runnerId)
    if (!runner || runner.kind !== 't3') {
      throw new Error(`T3 runner "${data.runnerId}" not found`)
    }
    return withFreshT3Session(runner, (session) =>
      cloneAndRegisterT3Project(session, {
        environmentId: data.environmentId,
        isHub: data.isHub,
        title: data.title,
        destinationPath: data.destinationPath,
        remoteUrl: data.remoteUrl ?? null,
        skipClone: data.skipClone ?? false,
      }),
    )
  })

export const detectLocalRunnersFn = createServerFn({ method: 'GET' }).handler(
  async (): Promise<DetectedLocalRunner[]> => {
    const existing = await listRunnerSummaries()
    const detected: DetectedLocalRunner[] = []

    const probes = [
      // 1. Local T3 Code server on default port 3773
      (async () => {
        const url = 'http://127.0.0.1:3773'
        try {
          const desc = await fetchT3Descriptor(url)
          const alreadyConfigured = existing.some(
            (r) =>
              r.kind === 't3' &&
              (r.environmentId === desc.environmentId ||
                r.baseUrl.replace(/\/+$/, '') === url),
          )
          detected.push({
            kind: 't3',
            label: desc.label ? `Local T3 (${desc.label})` : 'Local T3 Hub',
            url,
            environmentId: desc.environmentId,
            detail: desc.version ? `T3 Code ${desc.version}` : 'Running on :3773',
            alreadyConfigured,
          })
        } catch {
          // not running
        }
      })(),
      // 2. Local `acp-web bridge` on default port 4174
      (async () => {
        const healthUrl = 'http://127.0.0.1:4174/health'
        const wsUrl = 'ws://127.0.0.1:4174'
        try {
          const res = await fetch(healthUrl, { signal: AbortSignal.timeout(1200) })
          if (!res.ok) return
          let detail = 'Running on :4174'
          let label = 'Local acp-web bridge'
          try {
            const body = (await res.json()) as Record<string, unknown>
            if (typeof body.agent === 'string' && body.agent) {
              label = `acp-web (${body.agent})`
            }
            if (typeof body.cwd === 'string' && body.cwd) {
              detail = `cwd: ${body.cwd}`
            }
          } catch {
            // plain text ok
          }
          const alreadyConfigured = existing.some(
            (r) => r.kind === 'acp' && r.url.replace(/\/+$/, '') === wsUrl,
          )
          detected.push({
            kind: 'acp',
            transport: 'websocket',
            label,
            url: wsUrl,
            detail,
            alreadyConfigured,
          })
        } catch {
          // not running
        }
      })(),
    ]

    await Promise.all(probes)
    return detected
  },
)
