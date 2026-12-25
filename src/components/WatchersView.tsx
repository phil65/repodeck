import { useMutation, useQueryClient } from '@tanstack/react-query'
import {
  AlertTriangle,
  Bot,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  ExternalLink,
  FileCode2,
  Play,
  Radar,
  RefreshCw,
  Terminal,
  XCircle,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import { getWatchersSnapshot, runRepoTask } from '../functions/watchers'
import {
  applyDispatchOptionsToPrompt,
  buildTaskDispatchDraft,
  buildWatcherDispatchDraft,
  type AgentRunRecord,
  type DispatchDraft,
} from '../lib/runner-types'
import { cn, formatRelativeTime } from '../lib/utils'
import { RunStatusBadge } from './RunDrawer'
import { TechBadge } from './StatusBadges'
import type { ResolvedTask, TaskRunRecord, WatchCheckResult, WatchersSnapshot } from '../lib/manifest-schema'
import type { RepoRecord } from '../lib/types'

type SourceFilter = 'all' | 'manifest' | 'copier' | 'agents-md'
type StatusFilter = 'all' | 'actionable' | 'ok' | 'unconfigured'

function buildAgentSyncBrief(watch: WatchCheckResult, task?: ResolvedTask | null, verifyCmds?: string[]): string {
  const draft = buildWatcherDispatchDraft(watch, task, null, null, { verifyCmds })
  return applyDispatchOptionsToPrompt(draft.prompt, {
    kind: 'sync',
    strategy: 'triage',
  })
}

export function WatchStatusPill({ status }: { status: WatchCheckResult['status'] }) {
  switch (status) {
    case 'drifted':
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/20 px-2 py-0.5 text-[10px] font-semibold uppercase text-amber-300">
          <AlertTriangle className="h-3 w-3" />
          Drifted
        </span>
      )
    case 'overdue':
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-orange-500/20 px-2 py-0.5 text-[10px] font-semibold uppercase text-orange-300">
          <Clock className="h-3 w-3" />
          Overdue
        </span>
      )
    case 'ok':
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold uppercase text-emerald-300">
          <CheckCircle2 className="h-3 w-3" />
          Current
        </span>
      )
    case 'error':
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-rose-500/20 px-2 py-0.5 text-[10px] font-semibold uppercase text-rose-300">
          <XCircle className="h-3 w-3" />
          Error
        </span>
      )
    case 'unconfigured':
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-slate-500/15 px-2 py-0.5 text-[10px] font-medium text-slate-400">
          Inventory
        </span>
      )
    default:
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-slate-500/15 px-2 py-0.5 text-[10px] font-medium text-slate-400">
          Unknown
        </span>
      )
  }
}

interface WatchersViewProps {
  repos: RepoRecord[]
  snapshot: WatchersSnapshot | undefined
  runs?: AgentRunRecord[]
  isLoading: boolean
  isServerMirror?: boolean
  onSelectRepo: (repoKey: string) => void
  onDispatch: (draft: DispatchDraft) => void
  onOpenRun: (runId: string) => void
}

export function WatchersView({
  repos,
  snapshot,
  runs = [],
  isLoading,
  isServerMirror = false,
  onSelectRepo,
  onDispatch,
  onOpenRun,
}: WatchersViewProps) {
  const queryClient = useQueryClient()
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('all')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [isChecking, setIsChecking] = useState(false)
  const [checkError, setCheckError] = useState<string | null>(null)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [taskOutputs, setTaskOutputs] = useState<Record<string, TaskRunRecord>>({})
  const [runningTasks, setRunningTasks] = useState<Set<string>>(() => new Set())
  const [taskErrors, setTaskErrors] = useState<Record<string, string>>({})
  const [expandedTaskKey, setExpandedTaskKey] = useState<string | null>(null)

  const repoByKey = useMemo(() => new Map(repos.map((r) => [r.key, r])), [repos])

  const latestRunByWatcher = useMemo(() => {
    const map = new Map<string, AgentRunRecord>()
    for (const r of runs) {
      if (!r.watcherId) continue
      const norm = r.watcherId.toLowerCase()
      const k1 = `${r.repoKey}::${norm}`
      if (!map.has(k1)) map.set(k1, r)
      // Also index legacy bare watcher names (`watcherId` without `repoKey::` prefix)
      if (!norm.includes('::')) {
        const k2 = `${r.repoKey}::${r.repoKey.toLowerCase()}::${norm}`
        if (!map.has(k2)) map.set(k2, r)
      }
    }
    return map
  }, [runs])

  const latestRunByTask = useMemo(() => {
    const map = new Map<string, AgentRunRecord>()
    for (const r of runs) {
      if (!r.taskId) continue
      const k = `${r.repoKey}::${r.taskId}`
      if (!map.has(k)) map.set(k, r)
    }
    return map
  }, [runs])

  const filteredWatchers = useMemo(() => {
    const all = snapshot?.watchers ?? []
    return all.filter((w) => {
      if (!repoByKey.has(w.repoKey)) return false
      if (sourceFilter !== 'all' && w.source !== sourceFilter) return false
      if (statusFilter === 'actionable') {
        return w.status === 'drifted' || w.status === 'overdue' || w.status === 'error'
      }
      if (statusFilter === 'ok') return w.status === 'ok'
      if (statusFilter === 'unconfigured') return w.status === 'unconfigured'
      return true
    })
  }, [snapshot?.watchers, repoByKey, sourceFilter, statusFilter])

  const filteredTasks = useMemo(() => {
    return (snapshot?.tasks ?? []).filter((t) => repoByKey.has(t.repoKey))
  }, [snapshot?.tasks, repoByKey])

  const scopedWatchers = useMemo(
    () => (snapshot?.watchers ?? []).filter((w) => repoByKey.has(w.repoKey)),
    [snapshot?.watchers, repoByKey],
  )

  const counts = useMemo(() => {
    let manifest = 0
    let copier = 0
    let agents = 0
    let drifted = 0
    for (const w of scopedWatchers) {
      if (w.source === 'manifest') manifest++
      else if (w.source === 'copier') copier++
      else agents++
      if (w.status === 'drifted' || w.status === 'overdue') drifted++
    }
    return { manifest, copier, agents, drifted }
  }, [scopedWatchers])

  const runTaskMutation = useMutation({
    mutationFn: (vars: { repoKey: string; taskId: string }) => runRepoTask({ data: vars }),
    onMutate: (vars) => {
      const k = `${vars.repoKey}::${vars.taskId}`
      setRunningTasks((prev) => new Set(prev).add(k))
      setTaskErrors((prev) => {
        if (!(k in prev)) return prev
        const next = { ...prev }
        delete next[k]
        return next
      })
    },
    onSuccess: (record, vars) => {
      const k = `${vars.repoKey}::${vars.taskId}`
      setTaskOutputs((prev) => ({ ...prev, [k]: record }))
      setExpandedTaskKey(k)
      queryClient.invalidateQueries({ queryKey: ['watchers-snapshot'] })
    },
    onError: (err, vars) => {
      const k = `${vars.repoKey}::${vars.taskId}`
      setTaskErrors((prev) => ({
        ...prev,
        [k]: err instanceof Error ? err.message : String(err),
      }))
    },
    onSettled: (_data, _err, vars) => {
      const k = `${vars.repoKey}::${vars.taskId}`
      setRunningTasks((prev) => {
        if (!prev.has(k)) return prev
        const next = new Set(prev)
        next.delete(k)
        return next
      })
    },
  })

  const handleForceCheck = async () => {
    setIsChecking(true)
    setCheckError(null)
    try {
      const fresh = await getWatchersSnapshot({ data: { force: true } })
      queryClient.setQueryData(['watchers-snapshot'], fresh)
    } catch (err) {
      setCheckError(err instanceof Error ? err.message : String(err))
    } finally {
      setIsChecking(false)
    }
  }

  const copyBrief = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopiedId(id)
      setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 1800)
    } catch {
      // ignore clipboard errors
    }
  }

  return (
    <div className="space-y-4">
      {/* Sub-header / controls */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-white/8 bg-[#111622] px-4 py-3">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">Source</span>
          {(
            [
              ['all', `All (${scopedWatchers.length})`],
              ['manifest', `.repodeck.toml (${counts.manifest})`],
              ['copier', `Copier (${counts.copier})`],
              ['agents-md', `AGENTS.md (${counts.agents})`],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setSourceFilter(id)}
              className={cn(
                'rounded-md border px-2 py-0.5 text-[11px] font-medium transition',
                sourceFilter === id
                  ? 'border-sky-500/40 bg-sky-500/20 text-sky-200'
                  : 'border-white/8 bg-[#0b0e14] text-slate-400 hover:text-slate-200',
              )}
            >
              {label}
            </button>
          ))}

          <div className="mx-1 h-4 w-px bg-white/10" />

          <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">Status</span>
          {(
            [
              ['all', 'All'],
              ['actionable', `Drifted / Overdue (${counts.drifted})`],
              ['ok', 'Current'],
              ['unconfigured', 'AGENTS.md Inventory'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setStatusFilter(id)}
              className={cn(
                'rounded-md border px-2 py-0.5 text-[11px] font-medium transition',
                statusFilter === id
                  ? 'border-amber-500/40 bg-amber-500/20 text-amber-200'
                  : 'border-white/8 bg-[#0b0e14] text-slate-400 hover:text-slate-200',
              )}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2 text-[11px]">
          {snapshot?.copierLatestTag && (
            <span className="rounded bg-white/6 px-2 py-1 font-mono text-slate-400">
              copier-phil65: <strong className="text-sky-300">{snapshot.copierLatestTag}</strong>
            </span>
          )}
          <button
            type="button"
            onClick={handleForceCheck}
            disabled={isChecking || isLoading}
            className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/35 bg-sky-500/15 px-2.5 py-1 text-xs font-medium text-sky-200 hover:bg-sky-500/25 disabled:opacity-50"
          >
            <RefreshCw className={cn('h-3.5 w-3.5', (isChecking || isLoading) && 'animate-spin')} />
            Check upstreams
          </button>
        </div>
      </div>

      {checkError && (
        <div className="rounded-xl border border-rose-500/35 bg-rose-500/10 px-4 py-2 text-xs text-rose-200">
          Upstream check failed: {checkError}
        </div>
      )}

      {/* Manifest validation errors */}
      {(snapshot?.manifestErrors.length ?? 0) > 0 && (
        <div className="space-y-1 rounded-xl border border-rose-500/35 bg-rose-500/10 p-3 text-xs text-rose-200">
          <div className="font-semibold">Manifest validation errors:</div>
          {snapshot!.manifestErrors.map((err) => (
            <div key={err.filePath} className="font-mono text-[11px]">
              {err.repoKey}: {err.message}
            </div>
          ))}
        </div>
      )}

      {/* Declared Tasks (if any in filtered repos) */}
      {filteredTasks.length > 0 && (
        <section className="space-y-2">
          <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-sky-300">
            <Terminal className="h-3.5 w-3.5" />
            Declared Tasks ({filteredTasks.length})
          </h3>
          <div className="divide-y divide-white/6 overflow-hidden rounded-xl border border-white/8 bg-[#111622]">
            {filteredTasks.map((task) => {
              const key = `${task.repoKey}::${task.id}`
              const localRun = taskOutputs[key]
              const storedRun = task.lastRun
              const latestRun =
                localRun && storedRun
                  ? Date.parse(storedRun.ranAt) > Date.parse(localRun.ranAt)
                    ? storedRun
                    : localRun
                  : (localRun ?? storedRun)
              const isExpanded = expandedTaskKey === key
              const isRunning = runningTasks.has(key)
              const taskError = taskErrors[key]

              return (
                <div key={key} className="px-4 py-3">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={() => onSelectRepo(task.repoKey)}
                          className="font-mono text-xs font-semibold text-sky-300 hover:underline"
                        >
                          {task.repoKey}
                        </button>
                        <span className="text-xs font-medium text-slate-100">{task.name}</span>
                        <span className="rounded bg-white/8 px-1.5 py-0.5 font-mono text-[10px] uppercase text-slate-300">
                          {task.kind}
                        </span>
                        {task.watch && (
                          <span className="rounded border border-sky-500/25 bg-sky-500/10 px-1.5 py-0.5 text-[10px] text-sky-300">
                            watch: {task.watch}
                          </span>
                        )}
                        {task.isOverdue && (
                          <span className="rounded bg-orange-500/20 px-1.5 py-0.5 text-[10px] font-medium text-orange-300">
                            overdue ({task.cadence})
                          </span>
                        )}
                      </div>
                      {task.cmd && <p className="mt-1 truncate font-mono text-[11px] text-slate-500">$ {task.cmd}</p>}
                      {taskError && <p className="mt-1 text-[11px] text-rose-300">{taskError}</p>}
                    </div>

                    <div className="flex items-center gap-2">
                      {latestRun && (
                        <button
                          type="button"
                          onClick={() => setExpandedTaskKey(isExpanded ? null : key)}
                          className={cn(
                            'rounded-md px-2 py-0.5 font-mono text-[10px] font-medium',
                            latestRun.ok ? 'bg-emerald-500/15 text-emerald-300' : 'bg-rose-500/15 text-rose-300',
                          )}
                        >
                          {latestRun.ok ? 'passed' : `exit ${latestRun.exitCode}`} ·{' '}
                          {formatRelativeTime(latestRun.ranAt)}
                        </button>
                      )}

                      {(() => {
                        const agentRun = latestRunByTask.get(`${task.repoKey}::${task.id}`)
                        if (!agentRun) return null
                        return (
                          <button
                            type="button"
                            onClick={() => onOpenRun(agentRun.id)}
                            title={`Open ${agentRun.runnerKind.toUpperCase()} run on ${agentRun.t3EnvironmentLabel ?? agentRun.runnerLabel}`}
                            className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-white/5 px-1.5 py-0.5 transition hover:border-violet-500/40"
                          >
                            <RunStatusBadge status={agentRun.status} />
                            <span className="font-mono text-[10px] text-slate-400">
                              {formatRelativeTime(agentRun.updatedAt)}
                            </span>
                          </button>
                        )
                      })()}

                      <button
                        type="button"
                        onClick={() => {
                          const taskRepo = repoByKey.get(task.repoKey)
                          const linkedWatcher = task.watch
                            ? (snapshot?.watchers ?? []).find(
                                (w) => w.repoKey === task.repoKey && w.name.toLowerCase() === task.watch!.toLowerCase(),
                              )
                            : undefined
                          onDispatch(
                            buildTaskDispatchDraft(
                              task,
                              taskRepo?.fullName ?? null,
                              isServerMirror ? null : (taskRepo?.local?.localPath ?? null),
                              taskRepo?.url ?? null,
                              linkedWatcher?.id ?? null,
                            ),
                          )
                        }}
                        title="Dispatch this task to an ACP or T3 Network agent"
                        className="inline-flex items-center gap-1 rounded-lg border border-violet-500/35 bg-violet-500/15 px-2.5 py-1 text-[11px] font-medium text-violet-200 hover:bg-violet-500/25"
                      >
                        <Bot className="h-3 w-3" />
                        Dispatch
                      </button>

                      {task.prompt && (
                        <button
                          type="button"
                          onClick={() => copyBrief(key, task.prompt!)}
                          className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-white/5 px-2 py-1 text-[11px] text-slate-300 hover:border-white/20 hover:text-white"
                        >
                          {copiedId === key ? (
                            <Check className="h-3 w-3 text-emerald-400" />
                          ) : (
                            <Copy className="h-3 w-3" />
                          )}
                          Copy prompt
                        </button>
                      )}

                      {!isServerMirror && task.cmd && (
                        <button
                          type="button"
                          disabled={isRunning}
                          onClick={() => runTaskMutation.mutate({ repoKey: task.repoKey, taskId: task.id })}
                          className="inline-flex items-center gap-1 rounded-lg border border-sky-500/35 bg-sky-500/15 px-2.5 py-1 text-[11px] font-medium text-sky-200 hover:bg-sky-500/25 disabled:opacity-50"
                        >
                          {isRunning ? <RefreshCw className="h-3 w-3 animate-spin" /> : <Play className="h-3 w-3" />}
                          Run
                        </button>
                      )}
                    </div>
                  </div>

                  {isExpanded && latestRun && (
                    <pre className="mt-2.5 max-h-60 overflow-auto rounded-lg border border-white/8 bg-[#0b0e14] p-3 font-mono text-[11px] text-slate-300">
                      {latestRun.output || '(no output)'}
                    </pre>
                  )}
                </div>
              )
            })}
          </div>
        </section>
      )}

      {/* Watchers & Specs Matrix */}
      <section className="space-y-2">
        <div className="flex items-center justify-between">
          <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-slate-300">
            <Radar className="h-3.5 w-3.5 text-sky-400" />
            Specs, Templates & Upstream Watchers ({filteredWatchers.length})
          </h3>
          {counts.manifest === 0 && (
            <span className="flex items-center gap-1 text-[11px] text-slate-500">
              <FileCode2 className="h-3.5 w-3.5" />
              Add <code className="text-slate-300">.repodeck.toml</code> to any repo for live drift checks (see{' '}
              <code className="text-slate-300">repodeck/examples/</code>)
            </span>
          )}
        </div>

        {isLoading && !snapshot ? (
          <div className="rounded-xl border border-white/8 bg-[#111622] py-14 text-center text-xs text-slate-400">
            Scanning workspace manifests, Copier templates, and AGENTS.md specs...
          </div>
        ) : filteredWatchers.length === 0 ? (
          <div className="rounded-xl border border-white/8 bg-[#111622] py-14 text-center text-xs text-slate-500">
            No watchers or specs match the active filters.
          </div>
        ) : (
          <div className="divide-y divide-white/6 overflow-hidden rounded-xl border border-white/8 bg-[#111622]">
            {filteredWatchers.map((w) => {
              const repo = repoByKey.get(w.repoKey)
              const linkedTasks =
                w.linkedTaskIds.length > 0
                  ? (snapshot?.tasks ?? []).filter((t) => t.repoKey === w.repoKey && w.linkedTaskIds.includes(t.id))
                  : []
              const linkedTask = linkedTasks.find((t) => t.kind === 'sync') ?? linkedTasks[0] ?? null
              const verifyCmds = linkedTasks.filter((t) => Boolean(t.cmd)).map((t) => t.cmd!)
              return (
                <div
                  key={w.id}
                  className="flex flex-wrap items-start justify-between gap-3 px-4 py-3 hover:bg-white/[0.025]"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <WatchStatusPill status={w.status} />
                      <button
                        type="button"
                        onClick={() => onSelectRepo(w.repoKey)}
                        className="font-mono text-xs font-semibold text-sky-300 hover:underline"
                      >
                        {w.repoKey}
                      </button>
                      <span className="text-xs font-medium text-slate-100">{w.name}</span>
                      <span className="rounded bg-white/6 px-1.5 py-0.5 font-mono text-[10px] text-slate-400">
                        {w.type}
                      </span>
                      {repo && <TechBadge tech={repo.tech} compact />}
                    </div>

                    <div className="flex flex-wrap items-center gap-2 text-[11px]">
                      {w.pinned && (
                        <span className="max-w-[360px] truncate rounded bg-white/5 px-1.5 py-0.5 font-mono text-slate-300">
                          pin: {w.pinned}
                        </span>
                      )}
                      {w.latest && w.latest !== w.pinned && (
                        <span className="rounded bg-amber-500/15 px-1.5 py-0.5 font-mono font-medium text-amber-300">
                          → {w.latest}
                        </span>
                      )}
                      <span className="truncate text-slate-400">{w.summary}</span>
                    </div>

                    {w.details && w.details.length > 0 && (
                      <div className="flex flex-wrap gap-1 pt-0.5">
                        {w.details.slice(0, 5).map((d) => (
                          <span
                            key={d}
                            className="rounded bg-[#0b0e14] px-1.5 py-0.5 font-mono text-[10px] text-slate-400"
                          >
                            {d}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    {(() => {
                      const agentRun = latestRunByWatcher.get(`${w.repoKey}::${w.id.toLowerCase()}`)
                      if (!agentRun) return null
                      return (
                        <button
                          type="button"
                          onClick={() => onOpenRun(agentRun.id)}
                          title={`Open ${agentRun.runnerKind.toUpperCase()} run (${agentRun.t3EnvironmentLabel ?? agentRun.runnerLabel})`}
                          className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-white/5 px-1.5 py-0.5 transition hover:border-violet-500/40"
                        >
                          <RunStatusBadge status={agentRun.status} />
                          <span className="font-mono text-[10px] text-slate-400">
                            {formatRelativeTime(agentRun.updatedAt)}
                          </span>
                        </button>
                      )
                    })()}
                    {(w.status === 'drifted' || w.status === 'overdue' || w.source === 'manifest') && (
                      <>
                        <button
                          type="button"
                          onClick={() =>
                            onDispatch(
                              buildWatcherDispatchDraft(
                                w,
                                linkedTask,
                                isServerMirror ? null : (repo?.local?.localPath ?? null),
                                repo?.url ?? null,
                                { verifyCmds },
                              ),
                            )
                          }
                          title="Dispatch sync task to ACP or T3 Network"
                          className="inline-flex items-center gap-1 rounded-lg border border-violet-500/35 bg-violet-500/15 px-2 py-1 text-[11px] font-medium text-violet-200 hover:bg-violet-500/25"
                        >
                          <Bot className="h-3 w-3" />
                          Dispatch
                        </button>
                        <button
                          type="button"
                          onClick={() => copyBrief(w.id, buildAgentSyncBrief(w, linkedTask, verifyCmds))}
                          title="Copy agent sync brief to clipboard"
                          className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-white/5 px-2 py-1 text-[11px] text-slate-300 hover:border-white/20 hover:text-white"
                        >
                          {copiedId === w.id ? (
                            <Check className="h-3 w-3 text-emerald-400" />
                          ) : (
                            <Copy className="h-3 w-3" />
                          )}
                          Brief
                        </button>
                      </>
                    )}
                    {w.diffUrl && (
                      <a
                        href={w.diffUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 rounded-lg border border-amber-500/35 bg-amber-500/15 px-2 py-1 text-[11px] font-medium text-amber-200 hover:bg-amber-500/25"
                      >
                        Diff
                        <ExternalLink className="h-3 w-3" />
                      </a>
                    )}
                    {w.upstreamUrl && (
                      <a
                        href={w.upstreamUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="rounded-lg border border-white/10 p-1.5 text-slate-400 hover:border-white/20 hover:text-white"
                        title="Open upstream reference"
                      >
                        <ExternalLink className="h-3.5 w-3.5" />
                      </a>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </section>
    </div>
  )
}
