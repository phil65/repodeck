import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  createHttpSseTransport,
  createWebSocketTransport,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
} from 'acp-web'
import { useAcpSession } from 'acp-web/react'
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cpu,
  ExternalLink,
  Loader2,
  Network,
  RefreshCw,
  Send,
  Server,
  ShieldAlert,
  Square,
  Terminal,
  Trash2,
  Wrench,
  X,
  XCircle,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  deleteAgentRunFn,
  getAgentRunsFn,
  getRunners,
  interruptT3RunFn,
  pollT3RunFn,
  sendT3FollowUpFn,
  updateAgentRunFn,
} from '../functions/runners'
import { cn, formatRelativeTime } from '../lib/utils'
import type {
  AcpRunnerSummary,
  AgentRunRecord,
  AgentRunStatus,
  RunnerSummary,
} from '../lib/runner-types'

interface RunDrawerProps {
  open: boolean
  activeRunId: string | null
  onSelectRun: (runId: string) => void
  onClose: () => void
}

interface PendingPermission {
  id: string
  request: RequestPermissionRequest
  resolve: (res: RequestPermissionResponse) => void
}

export function RunStatusBadge({ status }: { status: AgentRunStatus }) {
  switch (status) {
    case 'starting':
    case 'running':
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-sky-500/20 px-2 py-0.5 text-[10px] font-semibold uppercase text-sky-300">
          <Loader2 className="h-2.5 w-2.5 animate-spin" />
          {status}
        </span>
      )
    case 'waiting':
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/20 px-2 py-0.5 text-[10px] font-semibold uppercase text-amber-300">
          <AlertTriangle className="h-2.5 w-2.5" />
          Waiting
        </span>
      )
    case 'completed':
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/20 px-2 py-0.5 text-[10px] font-semibold uppercase text-emerald-300">
          <CheckCircle2 className="h-2.5 w-2.5" />
          Done
        </span>
      )
    case 'failed':
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-rose-500/20 px-2 py-0.5 text-[10px] font-semibold uppercase text-rose-300">
          <XCircle className="h-2.5 w-2.5" />
          Failed
        </span>
      )
    case 'cancelled':
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-slate-500/20 px-2 py-0.5 text-[10px] font-semibold uppercase text-slate-300">
          Stopped
        </span>
      )
  }
}

// ---------------------------------------------------------------------------
// Live ACP Run View (powered by `acp-web` + `acp-web/react`)
// ---------------------------------------------------------------------------

function AcpRunSessionView({
  run,
  runner,
}: {
  run: AgentRunRecord
  runner: AcpRunnerSummary | null
}) {
  const queryClient = useQueryClient()
  const [followUp, setFollowUp] = useState('')
  const [pendingPerms, setPendingPerms] = useState<PendingPermission[]>([])
  const [openThoughts, setOpenThoughts] = useState<Record<string, boolean>>({})
  const sentInitialForRunRef = useRef<Set<string>>(new Set())
  const bottomRef = useRef<HTMLDivElement | null>(null)

  const handlePermissionRequest = useCallback(
    (request: RequestPermissionRequest): Promise<RequestPermissionResponse> => {
      return new Promise<RequestPermissionResponse>((resolve) => {
        const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
        setPendingPerms((prev) => [...prev, { id, request, resolve }])
      })
    },
    [],
  )

  const resolvePermission = (permId: string, optionId: string | null) => {
    setPendingPerms((prev) => {
      const target = prev.find((p) => p.id === permId)
      if (target) {
        target.resolve({
          outcome: optionId
            ? { outcome: 'selected', optionId }
            : { outcome: 'cancelled' },
        })
      }
      return prev.filter((p) => p.id !== permId)
    })
  }

  const createTransport = useCallback(() => {
    if (!runner) {
      throw new Error('Associated ACP runner was deleted')
    }
    if (runner.transport === 'websocket') {
      return createWebSocketTransport(runner.url)
    }
    return createHttpSseTransport(`/api/acp-proxy?runnerId=${encodeURIComponent(runner.id)}`)
  }, [runner])

  const acp = useAcpSession({
    createTransport,
    autoConnect: Boolean(runner && run.status === 'starting'),
    resetKey: run.id,
    clientOptions: {
      clientInfo: { name: 'repodeck', version: '0.1.0' },
      onPermissionRequest: handlePermissionRequest,
    },
    sessionParams: run.acpCwd ? { cwd: run.acpCwd } : undefined,
  })

  // Auto-send initial prompt once for freshly created runs
  useEffect(() => {
    if (!runner) return
    if (run.status !== 'starting') return
    if (sentInitialForRunRef.current.has(run.id)) return
    sentInitialForRunRef.current.add(run.id)

    void (async () => {
      try {
        const sid = await acp.connect()
        await updateAgentRunFn({
          data: { id: run.id, status: 'running', acpSessionId: sid, error: null },
        })
        queryClient.invalidateQueries({ queryKey: ['agent-runs'] })
        await acp.send(run.prompt)
        const snap = acp.store.getSnapshot()
        const lastAssistant = [...snap.messages]
          .reverse()
          .find((m) => m.role === 'assistant')
        await updateAgentRunFn({
          data: {
            id: run.id,
            status: snap.error ? 'failed' : 'completed',
            lastMessagePreview: lastAssistant?.text.slice(0, 220) ?? null,
            error: snap.error ?? null,
          },
        })
        queryClient.invalidateQueries({ queryKey: ['agent-runs'] })
      } catch (err) {
        await updateAgentRunFn({
          data: {
            id: run.id,
            status: 'failed',
            error: err instanceof Error ? err.message : String(err),
          },
        })
        queryClient.invalidateQueries({ queryKey: ['agent-runs'] })
      }
    })()
  }, [run.id, run.status, run.prompt, runner, acp, queryClient])

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
  }, [acp.messages, pendingPerms.length])

  const modelOption = useMemo(
    () => acp.configOptions.find((o) => o.configId === 'model' || o.category === 'model'),
    [acp.configOptions],
  )

  const handleSendFollowUp = async (delivery?: 'steer' | 'queue') => {
    const text = followUp.trim()
    if (!text) return
    setFollowUp('')
    try {
      await updateAgentRunFn({ data: { id: run.id, status: 'running', error: null } })
      queryClient.invalidateQueries({ queryKey: ['agent-runs'] })
      await acp.store.send(text, delivery ? { delivery } : undefined)
      const snap = acp.store.getSnapshot()
      await updateAgentRunFn({
        data: {
          id: run.id,
          status: snap.error ? 'failed' : 'completed',
          error: snap.error ?? null,
        },
      })
      queryClient.invalidateQueries({ queryKey: ['agent-runs'] })
    } catch (err) {
      await updateAgentRunFn({
        data: {
          id: run.id,
          status: 'failed',
          error: err instanceof Error ? err.message : String(err),
        },
      })
      queryClient.invalidateQueries({ queryKey: ['agent-runs'] })
    }
  }

  if (!runner) {
    return (
      <div className="p-5 text-xs text-rose-300">
        The ACP runner for this run (<code className="font-mono">{run.runnerLabel}</code>) has been
        removed.
      </div>
    )
  }

  const isBusy = acp.status === 'streaming' || acp.status === 'connecting'

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* ACP session toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/8 bg-[#111622] px-4 py-2 text-[11px]">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1 rounded bg-sky-500/20 px-1.5 py-0.5 font-mono text-[10px] text-sky-300">
            <Server className="h-3 w-3" />
            {runner.label}
          </span>
          <span
            className={cn(
              'rounded px-1.5 py-0.5 font-mono text-[10px]',
              acp.status === 'streaming'
                ? 'bg-sky-500/20 text-sky-200'
                : acp.status === 'ready'
                  ? 'bg-emerald-500/15 text-emerald-300'
                  : acp.status === 'error'
                    ? 'bg-rose-500/20 text-rose-300'
                    : 'bg-white/6 text-slate-400',
            )}
          >
            {acp.status}
          </span>
          {acp.agentInfo && (
            <span className="font-mono text-[10px] text-slate-400">
              {acp.agentInfo.name}
              {acp.agentInfo.version ? ` v${acp.agentInfo.version}` : ''}
            </span>
          )}
          {acp.sessionId && (
            <span className="font-mono text-[10px] text-slate-500" title={acp.sessionId}>
              sid:{acp.sessionId.slice(0, 8)}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          {modelOption && modelOption.type === 'select' && (
            <select
              value={String(modelOption.currentValue)}
              onChange={(e) => void acp.setConfigOption(modelOption.configId, e.target.value)}
              className="max-w-[180px] rounded border border-white/10 bg-[#0b0e14] px-1.5 py-0.5 text-[10px] text-slate-200 outline-none"
            >
              {modelOption.options.flatMap((opt) =>
                'options' in opt
                  ? opt.options.map((child) => (
                      <option key={child.value} value={child.value}>
                        {child.name}
                      </option>
                    ))
                  : [
                      <option key={opt.value} value={opt.value}>
                        {opt.name}
                      </option>,
                    ],
              )}
            </select>
          )}

          {acp.status === 'idle' && (
            <button
              type="button"
              onClick={() => void acp.connect()}
              className="rounded border border-sky-500/30 bg-sky-500/15 px-2 py-0.5 text-[10px] font-medium text-sky-200 hover:bg-sky-500/25"
            >
              Connect
            </button>
          )}
          {isBusy && (
            <button
              type="button"
              onClick={() => void acp.cancel()}
              className="inline-flex items-center gap-1 rounded border border-rose-500/30 bg-rose-500/15 px-2 py-0.5 text-[10px] font-medium text-rose-200 hover:bg-rose-500/25"
            >
              <Square className="h-2.5 w-2.5" />
              Cancel
            </button>
          )}
        </div>
      </div>

      {/* Transcript stream */}
      <div className="flex-1 space-y-3 overflow-y-auto px-4 py-4">
        {acp.messages.length === 0 && !acp.error && (
          <div className="rounded-xl border border-white/8 bg-[#111622] p-3.5 text-xs text-slate-400">
            <div className="font-semibold text-slate-200">Initial Task Prompt</div>
            <pre className="mt-2 whitespace-pre-wrap font-mono text-[11px] text-slate-400">
              {run.prompt}
            </pre>
            {acp.status === 'idle' && (
              <button
                type="button"
                onClick={() => void acp.send(run.prompt)}
                className="mt-3 inline-flex items-center gap-1.5 rounded-lg bg-sky-500/20 px-3 py-1.5 text-xs font-semibold text-sky-200 hover:bg-sky-500/30"
              >
                <Send className="h-3 w-3" />
                Re-run Prompt on {runner.label}
              </button>
            )}
          </div>
        )}

        {acp.messages.map((msg) => (
          <div
            key={msg.id}
            className={cn(
              'rounded-xl border p-3 text-xs',
              msg.role === 'user'
                ? 'border-sky-500/25 bg-sky-500/[0.08] text-slate-100'
                : 'border-white/8 bg-[#111622] text-slate-200',
            )}
          >
            <div className="mb-1.5 flex items-center justify-between text-[10px] text-slate-500">
              <span className="font-semibold uppercase tracking-wider text-slate-400">
                {msg.role === 'user' ? 'You' : acp.agentInfo?.name ?? 'Agent'}
              </span>
              {msg.usage && (
                <span className="font-mono">
                  {msg.usage.inputTokens} in · {msg.usage.outputTokens} out
                </span>
              )}
            </div>

            {msg.thoughts && (
              <div className="mb-2 rounded-lg border border-white/6 bg-[#0b0e14] px-2.5 py-1.5">
                <button
                  type="button"
                  onClick={() =>
                    setOpenThoughts((prev) => ({ ...prev, [msg.id]: !prev[msg.id] }))
                  }
                  className="flex items-center gap-1 text-[10px] font-medium text-slate-400 hover:text-slate-200"
                >
                  {openThoughts[msg.id] ? (
                    <ChevronDown className="h-3 w-3" />
                  ) : (
                    <ChevronRight className="h-3 w-3" />
                  )}
                  Thinking ({msg.thoughts.length} chars)
                </button>
                {openThoughts[msg.id] && (
                  <pre className="mt-1.5 whitespace-pre-wrap font-mono text-[10px] text-slate-400">
                    {msg.thoughts}
                  </pre>
                )}
              </div>
            )}

            {msg.toolCalls.length > 0 && (
              <div className="mb-2 space-y-1.5">
                {msg.toolCalls.map((tc) => (
                  <div
                    key={tc.toolCallId}
                    className="rounded-lg border border-white/8 bg-[#0b0e14] px-2.5 py-1.5 text-[11px]"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex items-center gap-1.5 font-mono text-slate-200">
                        <Wrench className="h-3 w-3 text-sky-400" />
                        {tc.title || tc.name || tc.toolCallId}
                      </span>
                      <span
                        className={cn(
                          'rounded px-1.5 py-0.5 text-[9px] uppercase',
                          tc.status === 'completed'
                            ? 'bg-emerald-500/15 text-emerald-300'
                            : tc.status === 'failed'
                              ? 'bg-rose-500/20 text-rose-300'
                              : 'bg-sky-500/15 text-sky-300',
                        )}
                      >
                        {tc.status}
                      </span>
                    </div>
                    {tc.diffs && tc.diffs.length > 0 && (
                      <div className="mt-1.5 space-y-1">
                        {tc.diffs.map((d, i) => {
                          const paths = d.changes
                            .map((c) => c.toPath ?? c.fromPath)
                            .filter((p): p is string => Boolean(p))
                          return (
                            <div
                              key={`${tc.toolCallId}-diff-${i}`}
                              className="rounded bg-white/5 px-2 py-1 font-mono text-[10px] text-amber-200"
                            >
                              <div>diff: {paths.length > 0 ? paths.join(', ') : 'patch'}</div>
                              {d.patch?.content && (
                                <pre className="mt-1 max-h-36 overflow-auto whitespace-pre-wrap text-[10px] text-slate-300">
                                  {d.patch.content.slice(0, 1200)}
                                </pre>
                              )}
                            </div>
                          )
                        })}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}

            {msg.text && (
              <pre className="whitespace-pre-wrap break-words font-sans text-xs leading-relaxed text-slate-200">
                {msg.text}
              </pre>
            )}
          </div>
        ))}

        {/* Interactive ACP permission approval cards */}
        {pendingPerms.map((perm) => (
          <div
            key={perm.id}
            className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3.5 text-xs"
          >
            <div className="flex items-center gap-2 font-semibold text-amber-200">
              <ShieldAlert className="h-4 w-4 text-amber-400" />
              Permission Required: {perm.request.title}
            </div>
            {perm.request.description && (
              <p className="mt-1 text-[11px] text-amber-100/80">{perm.request.description}</p>
            )}
            {perm.request.subject?.type === 'command' && (
              <pre className="mt-2 rounded bg-black/40 px-2.5 py-1.5 font-mono text-[11px] text-amber-100">
                $ {perm.request.subject.command}
              </pre>
            )}
            <div className="mt-2.5 flex flex-wrap gap-1.5">
              {perm.request.options.map((opt) => (
                <button
                  key={opt.optionId}
                  type="button"
                  onClick={() => resolvePermission(perm.id, opt.optionId)}
                  className={cn(
                    'rounded-md px-2.5 py-1 text-[11px] font-semibold transition',
                    opt.kind.startsWith('allow')
                      ? 'bg-emerald-500/25 text-emerald-100 hover:bg-emerald-500/35'
                      : 'bg-rose-500/25 text-rose-100 hover:bg-rose-500/35',
                  )}
                >
                  {opt.name}
                </button>
              ))}
              <button
                type="button"
                onClick={() => resolvePermission(perm.id, null)}
                className="rounded-md bg-white/10 px-2.5 py-1 text-[11px] text-slate-300 hover:bg-white/15"
              >
                Cancel
              </button>
            </div>
          </div>
        ))}

        {/* Pending steered/queued messages */}
        {acp.pending.length > 0 && (
          <div className="space-y-1">
            {acp.pending.map((p) => (
              <div
                key={p.id}
                className="flex items-center justify-between gap-2 rounded-lg border border-sky-500/25 bg-sky-500/10 px-3 py-1.5 text-[11px] text-sky-200"
              >
                <span className="truncate">
                  [{p.delivery ?? 'queued'}] {p.text}
                </span>
                <button
                  type="button"
                  onClick={() => acp.store.withdraw(p.id)}
                  className="text-[10px] text-slate-400 hover:text-white"
                >
                  Withdraw
                </button>
              </div>
            ))}
          </div>
        )}

        {(acp.error || run.error) && (
          <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-300">
            {acp.error ?? run.error}
          </div>
        )}

        <div ref={bottomRef} />
      </div>

      {/* Follow-up / Steer composer */}
      <div className="border-t border-white/8 bg-[#111622] px-4 py-3">
        <div className="flex gap-2">
          <input
            type="text"
            value={followUp}
            onChange={(e) => setFollowUp(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                void handleSendFollowUp()
              }
            }}
            placeholder={
              isBusy && acp.promptDelivery.includes('steer')
                ? 'Steer running agent…'
                : 'Send follow-up message…'
            }
            className="flex-1 rounded-lg border border-white/10 bg-[#0b0e14] px-3 py-1.5 text-xs text-slate-100 outline-none focus:border-sky-500/50"
          />
          {isBusy && acp.promptDelivery.includes('steer') ? (
            <button
              type="button"
              onClick={() => void handleSendFollowUp('steer')}
              disabled={!followUp.trim()}
              className="rounded-lg bg-amber-500/25 px-3 py-1.5 text-xs font-semibold text-amber-100 hover:bg-amber-500/35 disabled:opacity-40"
            >
              Steer
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => void handleSendFollowUp(isBusy ? 'queue' : undefined)}
            disabled={!followUp.trim() || (isBusy && acp.promptDelivery.length === 0)}
            className="inline-flex items-center gap-1 rounded-lg bg-sky-500/25 px-3 py-1.5 text-xs font-semibold text-sky-100 hover:bg-sky-500/35 disabled:opacity-40"
          >
            <Send className="h-3.5 w-3.5" />
            {isBusy ? 'Queue' : 'Send'}
          </button>
        </div>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// T3 Network Run View (polls `/mcp` + deep-link into T3 Code UI)
// ---------------------------------------------------------------------------

function T3RunMonitorView({ run }: { run: AgentRunRecord }) {
  const queryClient = useQueryClient()
  const [followUp, setFollowUp] = useState('')

  const shouldPoll =
    run.status === 'starting' || run.status === 'running' || run.status === 'waiting'

  const pollQuery = useQuery({
    queryKey: ['t3-run-poll', run.id],
    queryFn: () => pollT3RunFn({ data: { runId: run.id } }),
    refetchInterval: shouldPoll ? 3500 : false,
  })

  const sendMutation = useMutation({
    mutationFn: (message: string) =>
      sendT3FollowUpFn({ data: { runId: run.id, message } }),
    onSuccess: () => {
      setFollowUp('')
      queryClient.invalidateQueries({ queryKey: ['agent-runs'] })
      queryClient.invalidateQueries({ queryKey: ['t3-run-poll', run.id] })
    },
  })

  const stopMutation = useMutation({
    mutationFn: (force: boolean) =>
      interruptT3RunFn({ data: { runId: run.id, force } }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['agent-runs'] })
      queryClient.invalidateQueries({ queryKey: ['t3-run-poll', run.id] })
    },
  })

  const data = pollQuery.data
  const displayRun = data?.run ?? run

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* T3 toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/8 bg-[#111622] px-4 py-2.5 text-[11px]">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1 rounded bg-violet-500/20 px-1.5 py-0.5 font-mono text-[10px] text-violet-300">
            <Cpu className="h-3 w-3" />
            {displayRun.t3EnvironmentLabel ?? displayRun.runnerLabel}
          </span>
          <RunStatusBadge status={displayRun.status} />
          {displayRun.t3WorkspaceStrategy && (
            <span className="rounded bg-white/6 px-1.5 py-0.5 font-mono text-[10px] text-slate-400">
              {displayRun.t3WorkspaceStrategy}
            </span>
          )}
          {displayRun.t3ModelLabel && (
            <span className="truncate font-mono text-[10px] text-slate-400">
              {displayRun.t3ModelLabel}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          {displayRun.t3Link && (
            <a
              href={displayRun.t3Link}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 rounded-md bg-violet-500/25 px-2.5 py-1 text-[11px] font-semibold text-violet-100 ring-1 ring-violet-400/40 hover:bg-violet-500/35"
            >
              <ExternalLink className="h-3 w-3" />
              Open in T3
            </a>
          )}
          <button
            type="button"
            onClick={() => pollQuery.refetch()}
            className="rounded-md border border-white/10 bg-white/5 p-1 text-slate-300 hover:bg-white/10"
            title="Poll now"
          >
            <RefreshCw className={cn('h-3.5 w-3.5', pollQuery.isFetching && 'animate-spin')} />
          </button>
          {(displayRun.status === 'running' || displayRun.status === 'waiting') && (
            <button
              type="button"
              onClick={() => stopMutation.mutate(false)}
              disabled={stopMutation.isPending}
              className="inline-flex items-center gap-1 rounded-md border border-rose-500/30 bg-rose-500/15 px-2 py-1 text-[10px] font-medium text-rose-200 hover:bg-rose-500/25"
              title="Interrupt running T3 turn"
            >
              <Square className="h-2.5 w-2.5" />
              Stop
            </button>
          )}
        </div>
      </div>

      {/* Waiting for approval / questions callout */}
      {data && (data.waitingApproval || data.pendingQuestions.length > 0) && (
        <div className="mx-4 mt-3 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-200">
          <div className="flex items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 font-semibold">
              <ShieldAlert className="h-4 w-4 text-amber-400" />
              {data.waitingApproval
                ? 'This T3 thread is waiting for an approval in T3 Code.'
                : `${data.pendingQuestions.length} pending question(s) in T3 Code.`}
            </span>
            {displayRun.t3Link && (
              <a
                href={displayRun.t3Link}
                target="_blank"
                rel="noreferrer"
                className="shrink-0 rounded bg-amber-500/25 px-2 py-0.5 text-[11px] font-semibold text-amber-100 hover:bg-amber-500/35"
              >
                Review in T3 →
              </a>
            )}
          </div>
          {data.pendingQuestions.map((q) => (
            <div key={q.id} className="mt-1 text-[11px] text-amber-100/80">
              • {q.prompt ?? q.id}
            </div>
          ))}
        </div>
      )}

      {/* Activity items */}
      <div className="flex-1 space-y-2.5 overflow-y-auto px-4 py-4">
        {data?.error && (
          <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
            {data.error}
          </div>
        )}

        {pollQuery.isLoading ? (
          <div className="flex items-center gap-2 text-xs text-slate-400">
            <Loader2 className="h-4 w-4 animate-spin text-violet-400" />
            Reading T3 thread activity…
          </div>
        ) : (data?.items.length ?? 0) === 0 ? (
          <div className="rounded-xl border border-white/8 bg-[#111622] p-3.5 text-xs text-slate-400">
            Thread <code className="text-violet-300">{displayRun.t3ThreadId}</code> launched.
            Completed messages &amp; activity items appear here as T3 finishes each step (open in
            T3 Code for live token streaming).
          </div>
        ) : (
          [...(data?.items ?? [])].reverse().map((item) => (
            <div
              key={item.id}
              className={cn(
                'rounded-xl border p-3 text-xs',
                item.role === 'user'
                  ? 'border-violet-500/25 bg-violet-500/[0.08] text-slate-100'
                  : 'border-white/8 bg-[#111622] text-slate-200',
              )}
            >
              <div className="mb-1 flex items-center justify-between gap-2 text-[10px] text-slate-500">
                <span className="flex items-center gap-1.5 font-semibold uppercase tracking-wider text-slate-400">
                  {item.kind !== 'message' && <Terminal className="h-3 w-3 text-violet-400" />}
                  {item.title ?? item.role ?? item.kind}
                </span>
                <div className="flex items-center gap-1.5">
                  {item.status && (
                    <span className="rounded bg-white/6 px-1.5 py-0.5 font-mono text-[9px] text-slate-400">
                      {item.status}
                    </span>
                  )}
                  {item.createdAt && <span>{formatRelativeTime(item.createdAt)}</span>}
                </div>
              </div>
              {item.text && (
                <pre className="whitespace-pre-wrap break-words font-sans text-xs leading-relaxed text-slate-200">
                  {item.text}
                </pre>
              )}
            </div>
          ))
        )}
      </div>

      {/* Follow-up box */}
      <div className="border-t border-white/8 bg-[#111622] px-4 py-3">
        <div className="flex gap-2">
          <input
            type="text"
            value={followUp}
            onChange={(e) => setFollowUp(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && followUp.trim()) {
                e.preventDefault()
                sendMutation.mutate(followUp.trim())
              }
            }}
            placeholder="Send follow-up message to T3 thread…"
            className="flex-1 rounded-lg border border-white/10 bg-[#0b0e14] px-3 py-1.5 text-xs text-slate-100 outline-none focus:border-violet-500/50"
          />
          <button
            type="button"
            onClick={() => followUp.trim() && sendMutation.mutate(followUp.trim())}
            disabled={!followUp.trim() || sendMutation.isPending}
            className="inline-flex items-center gap-1 rounded-lg bg-violet-500/25 px-3 py-1.5 text-xs font-semibold text-violet-100 hover:bg-violet-500/35 disabled:opacity-40"
          >
            {sendMutation.isPending ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Send className="h-3.5 w-3.5" />
            )}
            Send
          </button>
        </div>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Main RunDrawer Shell
// ---------------------------------------------------------------------------

export function RunDrawer({ open, activeRunId, onSelectRun, onClose }: RunDrawerProps) {
  const queryClient = useQueryClient()

  const runsQuery = useQuery({
    queryKey: ['agent-runs'],
    queryFn: () => getAgentRunsFn(),
    enabled: open,
    refetchInterval: open ? 8000 : false,
  })

  const runnersQuery = useQuery({
    queryKey: ['runners-list'],
    queryFn: () => getRunners(),
    enabled: open,
  })

  const deleteRunMutation = useMutation({
    mutationFn: (id: string) => deleteAgentRunFn({ data: { id } }),
    onSuccess: (remaining) => {
      queryClient.setQueryData(['agent-runs'], remaining)
      if (remaining.length > 0 && remaining.every((r) => r.id !== activeRunId)) {
        onSelectRun(remaining[0].id)
      }
    },
  })

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  if (!open) return null

  const runs = runsQuery.data ?? []
  const runners: RunnerSummary[] = runnersQuery.data ?? []
  const activeRun =
    runs.find((r) => r.id === activeRunId) ?? (runs.length > 0 ? runs[0] : null)
  const acpRunner =
    activeRun?.runnerKind === 'acp'
      ? ((runners.find((r) => r.id === activeRun.runnerId && r.kind === 'acp') as
          | AcpRunnerSummary
          | undefined) ?? null)
      : null

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/50 backdrop-blur-[2px]">
      <div className="flex-1" onClick={onClose} />

      <aside className="flex h-full w-full max-w-[660px] flex-col border-l border-white/10 bg-[#0e131e] shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-white/8 px-5 py-3.5">
          <div className="flex min-w-0 items-center gap-2.5">
            <Bot className="h-4 w-4 shrink-0 text-sky-400" />
            <div className="min-w-0">
              <h2 className="truncate text-sm font-bold text-white">
                {activeRun ? activeRun.title : 'Agent Runs'}
              </h2>
              {activeRun && (
                <p className="truncate font-mono text-[10px] text-slate-400">
                  {activeRun.repoKey} · started {formatRelativeTime(activeRun.createdAt)}
                </p>
              )}
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-white/10 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Recent runs strip */}
        {runs.length > 0 && (
          <div className="flex items-center gap-1.5 overflow-x-auto border-b border-white/8 bg-[#0b0e14] px-4 py-2">
            {runs.slice(0, 12).map((r) => (
              <div
                key={r.id}
                className={cn(
                  'group flex shrink-0 items-center gap-1.5 rounded-lg border px-2 py-1 text-[11px] transition',
                  activeRun?.id === r.id
                    ? r.runnerKind === 't3'
                      ? 'border-violet-500/50 bg-violet-500/20 text-white'
                      : 'border-sky-500/50 bg-sky-500/20 text-white'
                    : 'border-white/8 bg-[#111622] text-slate-400 hover:text-slate-200',
                )}
              >
                <button
                  type="button"
                  onClick={() => onSelectRun(r.id)}
                  className="flex items-center gap-1.5"
                >
                  {r.runnerKind === 't3' ? (
                    <Network className="h-3 w-3 text-violet-400" />
                  ) : (
                    <Server className="h-3 w-3 text-sky-400" />
                  )}
                  <span className="max-w-[140px] truncate font-medium">{r.repoKey}</span>
                  <span
                    className={cn(
                      'h-1.5 w-1.5 rounded-full',
                      r.status === 'running' || r.status === 'starting'
                        ? 'animate-pulse bg-sky-400'
                        : r.status === 'waiting'
                          ? 'bg-amber-400'
                          : r.status === 'completed'
                            ? 'bg-emerald-400'
                            : r.status === 'failed'
                              ? 'bg-rose-400'
                              : 'bg-slate-500',
                    )}
                  />
                </button>
                <button
                  type="button"
                  onClick={() => deleteRunMutation.mutate(r.id)}
                  className="opacity-0 transition hover:text-rose-300 group-hover:opacity-100"
                  title="Remove from history"
                >
                  <Trash2 className="h-2.5 w-2.5" />
                </button>
              </div>
            ))}
          </div>
        )}

        {/* Active run body */}
        {!activeRun ? (
          <div className="flex flex-1 flex-col items-center justify-center p-8 text-center text-xs text-slate-400">
            <Bot className="mb-2 h-8 w-8 text-slate-600" />
            <p className="font-medium text-slate-300">No agent runs yet</p>
            <p className="mt-1 max-w-xs text-slate-500">
              Click <strong>Dispatch</strong> on any drifted watcher, declared task, or repo
              inspector to fire off an ACP or T3 Network task.
            </p>
          </div>
        ) : activeRun.runnerKind === 't3' ? (
          <T3RunMonitorView key={activeRun.id} run={activeRun} />
        ) : (
          <AcpRunSessionView key={activeRun.id} run={activeRun} runner={acpRunner} />
        )}
      </aside>
    </div>
  )
}
