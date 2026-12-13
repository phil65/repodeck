import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  ArrowRight,
  ArrowUpCircle,
  Bot,
  CheckCircle2,
  CircleDot,
  ExternalLink,
  Eye,
  EyeOff,
  FolderGit2,
  GitBranch,
  GitCommitHorizontal,
  GitPullRequest,
  Loader2,
  Network,
  Package,
  Play,
  Radar,
  RefreshCw,
  Tag,
  X,
  XCircle,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { getRepoDetail, triggerWorkflowRerun } from '../functions/dashboard'
import { triggerDepUpdate, triggerSolverDryRun } from '../functions/deps'
import {
  buildRepoDispatchDraft,
  buildWatcherDispatchDraft,
  type AgentRunRecord,
  type DispatchDraft,
} from '../lib/runner-types'
import { formatRelativeTime, formatShortDate } from '../lib/utils'
import { AgentSetupSection } from './AgentSetupSection'
import { useSetReposHidden } from './HiddenReposModal'
import { SeverityBadge } from './DepsView'
import { PublishedMcpSection } from './PublishedMcp'
import { RunStatusBadge } from './RunDrawer'
import {
  CiStatusBadge,
  StackBadge,
  TechBadge,
  WorkflowConclusionBadge,
} from './StatusBadges'
import { WatchStatusPill } from './WatchersView'
import type { WatchCheckResult } from '../lib/manifest-schema'
import type { RepoRecord } from '../lib/types'
import type {
  DepEcosystem,
  DepGroup,
  DepUpdateMode,
  DepUpdateResult,
  DryRunResult,
  RepoDepsSummary,
} from '../server/deps'

interface RepoDrawerProps {
  repo: RepoRecord | null
  watchers?: WatchCheckResult[]
  runs?: AgentRunRecord[]
  depsSummary?: RepoDepsSummary | null
  isServerMirror?: boolean
  onClose: () => void
  onSelectRepo: (repoKey: string) => void
  onFocusTree: (repoKey: string) => void
  onDispatch: (draft: DispatchDraft) => void
  onOpenRun: (runId: string) => void
  onOpenInGit?: (repoKey: string) => void
}

export function RepoDrawer({
  repo,
  watchers = [],
  runs = [],
  depsSummary = null,
  isServerMirror = false,
  onClose,
  onSelectRepo,
  onFocusTree,
  onDispatch,
  onOpenRun,
  onOpenInGit,
}: RepoDrawerProps) {
  const queryClient = useQueryClient()
  const setHidden = useSetReposHidden()
  const [dryRunResult, setDryRunResult] = useState<DryRunResult | null>(null)
  const [depUpdateResult, setDepUpdateResult] = useState<DepUpdateResult | null>(null)

  useEffect(() => {
    setDryRunResult(null)
    setDepUpdateResult(null)
  }, [repo?.key])

  const dryRunMutation = useMutation({
    mutationFn: (vars: { repoKey: string; ecosystem: DepEcosystem }) =>
      triggerSolverDryRun({ data: vars }),
    onSuccess: (res) => setDryRunResult(res),
  })

  const depUpdateMutation = useMutation({
    mutationFn: (vars: {
      repoKey: string
      ecosystem: DepEcosystem
      mode?: DepUpdateMode
      packageName?: string
      targetVersion?: string
      group?: DepGroup
    }) => triggerDepUpdate({ data: vars }),
    onSuccess: ({ result, snapshot: fresh }) => {
      setDepUpdateResult(result)
      if (fresh) {
        queryClient.setQueryData(['outdated-deps-snapshot'], fresh)
      }
      queryClient.invalidateQueries({ queryKey: ['dashboard-snapshot'] })
    },
  })

  useEffect(() => {
    if (!repo) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [repo, onClose])

  const detailQuery = useQuery({
    queryKey: ['repo-detail', repo?.url, repo?.latestRelease?.tagName],
    enabled: Boolean(repo),
    staleTime: 60_000,
    queryFn: () =>
      getRepoDetail({
        data: {
          repoUrl: repo!.url,
          fullName: repo!.fullName,
          accountId: repo!.accountId,
          defaultBranch: repo!.defaultBranch,
          latestReleaseTag: repo!.latestRelease?.tagName ?? null,
        },
      }),
  })

  const rerunMutation = useMutation({
    mutationFn: (vars: { repoUrl: string; accountId: string; runId: number }) =>
      triggerWorkflowRerun({ data: vars }),
    onSuccess: () => {
      setTimeout(() => {
        queryClient.invalidateQueries({ queryKey: ['repo-detail', repo?.url] })
        queryClient.invalidateQueries({ queryKey: ['dashboard-snapshot'] })
      }, 2000)
    },
  })

  if (!repo) return null

  const detail = detailQuery.data

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/50 backdrop-blur-[2px]">
      {/* Backdrop click closes */}
      <div className="flex-1" onClick={onClose} />

      <aside className="flex h-full w-full max-w-[540px] flex-col border-l border-white/10 bg-[#0e131e] shadow-2xl">
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-white/8 px-5 py-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="truncate text-base font-bold text-white">{repo.key}</h2>
              <TechBadge tech={repo.tech} />
              <CiStatusBadge state={repo.ciState} />
            </div>
            <p className="mt-0.5 font-mono text-[11px] text-slate-400">{repo.fullName}</p>
            {repo.description && (
              <p className="mt-1.5 text-xs text-slate-300">{repo.description}</p>
            )}
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              {repo.stacks.map((s) => (
                <StackBadge key={s} stack={s} />
              ))}
              {repo.topics.slice(0, 6).map((t) => (
                <span
                  key={t}
                  className="rounded bg-white/5 px-1.5 py-0.5 text-[10px] text-slate-400"
                >
                  #{t}
                </span>
              ))}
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

        {/* Action bar */}
        <div className="flex flex-wrap items-center gap-2 border-b border-white/8 bg-[#111622] px-5 py-2.5 text-xs">
          <a
            href={repo.url}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/5 px-2.5 py-1 font-medium text-slate-200 hover:border-white/20 hover:bg-white/10"
          >
            <ExternalLink className="h-3.5 w-3.5" />
            GitHub
          </a>
          <a
            href={`${repo.url}/actions`}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/5 px-2.5 py-1 font-medium text-slate-200 hover:border-white/20 hover:bg-white/10"
          >
            Actions
          </a>
          {(repo.requiredDeps.length > 0 || repo.usedBy.length > 0) && (
            <button
              type="button"
              onClick={() => onFocusTree(repo.key)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/35 bg-sky-500/15 px-2.5 py-1 font-medium text-sky-200 hover:bg-sky-500/25"
            >
              <Network className="h-3.5 w-3.5" />
              Focus dep tree
            </button>
          )}
          {!isServerMirror && repo.local && onOpenInGit && (
            <button
              type="button"
              onClick={() => onOpenInGit(repo.key)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/35 bg-emerald-500/15 px-2.5 py-1 font-medium text-emerald-200 hover:bg-emerald-500/25"
            >
              <GitBranch className="h-3.5 w-3.5" />
              Git
            </button>
          )}
          <button
            type="button"
            onClick={() =>
              onDispatch(
                buildRepoDispatchDraft(
                  repo.key,
                  repo.fullName,
                  isServerMirror ? null : (repo.local?.localPath ?? null),
                  repo.url,
                ),
              )
            }
            className="inline-flex items-center gap-1.5 rounded-lg border border-violet-500/35 bg-violet-500/15 px-2.5 py-1 font-medium text-violet-200 hover:bg-violet-500/25"
          >
            <Bot className="h-3.5 w-3.5" />
            Dispatch Task
          </button>
          <button
            type="button"
            disabled={setHidden.isPending}
            onClick={() => setHidden.mutate({ repoKeys: [repo.key], hidden: !repo.isHidden })}
            title={
              repo.isHidden
                ? 'Show this repo in RepoDeck again'
                : 'Leave this repo out of every view (nothing changes on the forge)'
            }
            className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/5 px-2.5 py-1 font-medium text-slate-200 hover:border-white/20 hover:bg-white/10 disabled:opacity-50"
          >
            {repo.isHidden ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
            {repo.isHidden ? 'Unhide' : 'Hide'}
          </button>
          <button
            type="button"
            onClick={() => detailQuery.refetch()}
            disabled={detailQuery.isFetching}
            className="ml-auto inline-flex items-center gap-1 rounded-lg border border-white/10 px-2 py-1 text-[11px] text-slate-400 hover:text-white disabled:opacity-50"
          >
            <RefreshCw className={`h-3 w-3 ${detailQuery.isFetching ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>

        {/* Scrollable body */}
        <div className="flex-1 space-y-5 overflow-y-auto px-5 py-4 text-xs">
          {/* Local workspace status */}
          {!isServerMirror && repo.local && (
            <section className="rounded-lg border border-white/8 bg-[#111622] p-3">
              <div className="flex items-center justify-between">
                <span className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                  <FolderGit2 className="h-3.5 w-3.5 text-emerald-400" />
                  Local Workspace
                </span>
                <span className="font-mono text-[11px] text-slate-300">
                  branch: <strong className="text-sky-300">{repo.local.branch}</strong>
                </span>
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-2 font-mono text-[11px]">
                <span className="truncate text-slate-500">{repo.local.localPath}</span>
                {repo.local.dirtyCount > 0 && (
                  <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-amber-300">
                    {repo.local.dirtyCount} uncommitted
                  </span>
                )}
                {repo.local.ahead > 0 && (
                  <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-emerald-300">
                    ↑{repo.local.ahead} ahead
                  </span>
                )}
                {repo.local.behind > 0 && (
                  <span className="rounded bg-rose-500/15 px-1.5 py-0.5 text-rose-300">
                    ↓{repo.local.behind} behind
                  </span>
                )}
              </div>
            </section>
          )}

          {repo.publishedMcp && <PublishedMcpSection server={repo.publishedMcp} />}

          {repo.agentSetup && (
            <AgentSetupSection key={repo.key} repoKey={repo.key} setup={repo.agentSetup} />
          )}

          {/* Internal Dependencies */}
          {(repo.requiredDeps.length > 0 ||
            repo.optionalDeps.length > 0 ||
            repo.usedBy.length > 0 ||
            repo.optionalUsedBy.length > 0) && (
            <section className="space-y-2.5 rounded-lg border border-white/8 bg-[#111622] p-3">
              <h3 className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                Internal Dependency Graph
              </h3>
              {repo.requiredDeps.length > 0 && (
                <div>
                  <span className="text-[10px] text-slate-500">Depends on (required):</span>
                  <div className="mt-1 flex flex-wrap gap-1">
                    {repo.requiredDeps.map((dep) => (
                      <button
                        key={dep}
                        type="button"
                        onClick={() => onSelectRepo(dep)}
                        className="rounded border border-sky-500/25 bg-sky-500/10 px-1.5 py-0.5 font-mono text-[11px] text-sky-300 hover:bg-sky-500/20"
                      >
                        {dep}
                      </button>
                    ))}
                  </div>
                </div>
              )}
              {repo.usedBy.length > 0 && (
                <div>
                  <span className="text-[10px] text-slate-500">Used by (required):</span>
                  <div className="mt-1 flex flex-wrap gap-1">
                    {repo.usedBy.map((u) => (
                      <button
                        key={u}
                        type="button"
                        onClick={() => onSelectRepo(u)}
                        className="rounded border border-emerald-500/25 bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[11px] text-emerald-300 hover:bg-emerald-500/20"
                      >
                        {u}
                      </button>
                    ))}
                  </div>
                </div>
              )}
              {(repo.optionalDeps.length > 0 || repo.optionalUsedBy.length > 0) && (
                <div className="text-[10px] text-slate-500">
                  {repo.optionalDeps.length > 0 && (
                    <div>Optional deps: {repo.optionalDeps.join(', ')}</div>
                  )}
                  {repo.optionalUsedBy.length > 0 && (
                    <div>Optional users: {repo.optionalUsedBy.join(', ')}</div>
                  )}
                </div>
              )}
            </section>
          )}

          {/* Outdated Direct Dependencies */}
          {depsSummary && (depsSummary.outdated.length > 0 || depsSummary.ecosystems.length > 0) && (
            <section className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-amber-300">
                  <Package className="h-3.5 w-3.5" />
                  Outdated Direct Deps ({depsSummary.outdatedCount}/{depsSummary.totalDirect}
                  {depsSummary.unchecked.length > 0 && `, ${depsSummary.unchecked.length} not checked`})
                </h3>
                {!isServerMirror && (
                  <div className="flex flex-wrap items-center gap-1">
                    {depsSummary.ecosystems.map((eco) => {
                      const tool = eco === 'pypi' ? 'uv' : eco === 'crates' ? 'cargo' : 'bun'
                      const isUpdating =
                        depUpdateMutation.isPending &&
                        depUpdateMutation.variables?.ecosystem === eco &&
                        !depUpdateMutation.variables?.packageName
                      return (
                        <div key={eco} className="inline-flex items-center gap-1">
                          <button
                            type="button"
                            disabled={dryRunMutation.isPending || depUpdateMutation.isPending}
                            onClick={() =>
                              dryRunMutation.mutate({ repoKey: repo.key, ecosystem: eco })
                            }
                            className="inline-flex items-center gap-1 rounded border border-white/10 bg-white/5 px-1.5 py-0.5 font-mono text-[10px] text-slate-300 hover:border-sky-500/40 hover:text-sky-200 disabled:opacity-50"
                          >
                            {dryRunMutation.isPending &&
                            dryRunMutation.variables?.ecosystem === eco ? (
                              <RefreshCw className="h-2.5 w-2.5 animate-spin" />
                            ) : (
                              <Play className="h-2.5 w-2.5" />
                            )}
                            dry-run ({tool})
                          </button>
                          <button
                            type="button"
                            disabled={dryRunMutation.isPending || depUpdateMutation.isPending}
                            onClick={() =>
                              depUpdateMutation.mutate({
                                repoKey: repo.key,
                                ecosystem: eco,
                                mode: 'in-range',
                              })
                            }
                            className="inline-flex items-center gap-1 rounded border border-emerald-500/35 bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[10px] font-medium text-emerald-200 hover:bg-emerald-500/25 disabled:opacity-50"
                          >
                            {isUpdating ? (
                              <RefreshCw className="h-2.5 w-2.5 animate-spin" />
                            ) : (
                              <ArrowUpCircle className="h-2.5 w-2.5" />
                            )}
                            update ({tool})
                          </button>
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>

              {depUpdateResult && (
                <div
                  className={`rounded-lg border p-2.5 ${
                    depUpdateResult.ok
                      ? 'border-emerald-500/25 bg-emerald-500/[0.06]'
                      : 'border-rose-500/25 bg-rose-500/[0.08]'
                  }`}
                >
                  <div className="mb-1 flex items-center justify-between gap-2 font-mono text-[10px]">
                    <span
                      className={`flex items-center gap-1 font-semibold ${
                        depUpdateResult.ok ? 'text-emerald-300' : 'text-rose-300'
                      }`}
                    >
                      {depUpdateResult.ok ? (
                        <CheckCircle2 className="h-3 w-3" />
                      ) : (
                        <XCircle className="h-3 w-3" />
                      )}
                      $ {depUpdateResult.cmd} ({depUpdateResult.durationMs}ms)
                    </span>
                    <button
                      type="button"
                      onClick={() => setDepUpdateResult(null)}
                      className="text-slate-400 hover:text-white"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                  <pre className="max-h-40 overflow-auto font-mono text-[10px] text-slate-300">
                    {depUpdateResult.output || '(completed with no output)'}
                  </pre>
                </div>
              )}

              {dryRunResult && (
                <div className="rounded-lg border border-white/10 bg-[#0b0e14] p-2.5">
                  <div className="mb-1 font-mono text-[10px] text-slate-400">
                    $ {dryRunResult.cmd} ({dryRunResult.durationMs}ms · exit {dryRunResult.exitCode})
                  </div>
                  <pre className="max-h-44 overflow-auto font-mono text-[10px] text-slate-300">
                    {dryRunResult.output || '(no changes proposed by solver)'}
                  </pre>
                </div>
              )}

              {depsSummary.outdated.length === 0 ? (
                <p className="text-[11px] text-emerald-400/80">All locked direct dependencies are current.</p>
              ) : (
                <div className="divide-y divide-white/6 overflow-hidden rounded-lg border border-white/8 bg-[#111622]">
                  {depsSummary.outdated.slice(0, 20).map((d) => {
                    const canBump =
                      d.constrained && !(d.ecosystem === 'pypi' && d.group === 'optional')
                    const isUpdatingThis =
                      depUpdateMutation.isPending &&
                      depUpdateMutation.variables?.packageName === d.name &&
                      depUpdateMutation.variables?.ecosystem === d.ecosystem
                    return (
                      <div
                        key={`${d.ecosystem}:${d.name}`}
                        className="flex items-center justify-between gap-2 px-3 py-1.5"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <a
                              href={d.registryUrl}
                              target="_blank"
                              rel="noreferrer"
                              className="truncate font-mono font-medium text-slate-200 hover:text-sky-300"
                            >
                              {d.name}
                            </a>
                            <span className="font-mono text-[9px] text-slate-500">{d.group}</span>
                          </div>
                          <div className="flex items-center gap-1 font-mono text-[10px]">
                            <span className="text-slate-400">{d.locked}</span>
                            <ArrowRight className="h-2.5 w-2.5 text-slate-600" />
                            <span className="text-amber-300">{d.latest}</span>
                            <span className="ml-1 text-slate-600">({d.spec})</span>
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          <SeverityBadge
                            severity={d.severity}
                            constrained={d.constrained}
                            isOwnStack={d.isOwnStack}
                          />
                          {!isServerMirror && (!d.constrained || canBump) && (
                            <button
                              type="button"
                              disabled={depUpdateMutation.isPending}
                              onClick={() =>
                                depUpdateMutation.mutate({
                                  repoKey: repo.key,
                                  ecosystem: d.ecosystem,
                                  mode: canBump ? 'latest' : 'in-range',
                                  packageName: d.name,
                                  targetVersion: d.latest,
                                  group: d.group,
                                })
                              }
                              title={
                                canBump
                                  ? `Bump ${d.name} constraint to ${d.latest}`
                                  : `Upgrade ${d.name} in lockfile`
                              }
                              className={`rounded p-1 transition disabled:opacity-50 ${
                                canBump
                                  ? 'text-amber-300 hover:bg-amber-500/20'
                                  : 'text-emerald-300 hover:bg-emerald-500/20'
                              }`}
                            >
                              {isUpdatingThis ? (
                                <RefreshCw className="h-3 w-3 animate-spin" />
                              ) : (
                                <ArrowUpCircle className="h-3.5 w-3.5" />
                              )}
                            </button>
                          )}
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </section>
          )}

          {/* Specs & Upstream Watchers */}
          {watchers.length > 0 && (
            <section className="space-y-2">
              <h3 className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-sky-300">
                <Radar className="h-3.5 w-3.5" />
                Specs & Watchers ({watchers.length})
              </h3>
              <div className="divide-y divide-white/6 overflow-hidden rounded-lg border border-white/8 bg-[#111622]">
                {watchers.map((w) => (
                  <div key={w.id} className="flex items-start justify-between gap-2 px-3 py-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <WatchStatusPill status={w.status} />
                        <span className="font-medium text-slate-200">{w.name}</span>
                      </div>
                      <p className="mt-0.5 truncate font-mono text-[10px] text-slate-400">
                        {w.pinned ? `${w.pinned}` : ''}
                        {w.latest && w.latest !== w.pinned ? ` → ${w.latest}` : ''}
                        {!w.pinned && !w.latest ? w.summary : ''}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      {(() => {
                        const r = runs.find(
                          (run) =>
                            run.watcherId &&
                            (run.watcherId.toLowerCase() === w.id.toLowerCase() ||
                              `${run.repoKey}::${run.watcherId}`.toLowerCase() ===
                                w.id.toLowerCase()),
                        )
                        if (!r) return null
                        return (
                          <button
                            type="button"
                            onClick={() => onOpenRun(r.id)}
                            title="Open agent run"
                            className="rounded transition hover:opacity-85"
                          >
                            <RunStatusBadge status={r.status} />
                          </button>
                        )
                      })()}
                      <button
                        type="button"
                        onClick={() =>
                          onDispatch(
                            buildWatcherDispatchDraft(
                              w,
                              null,
                              isServerMirror ? null : (repo.local?.localPath ?? null),
                              repo.url,
                            ),
                          )
                        }
                        title="Dispatch sync task for this watcher"
                        className="rounded p-1 text-violet-300 hover:bg-violet-500/20"
                      >
                        <Bot className="h-3.5 w-3.5" />
                      </button>
                      {(w.diffUrl || w.upstreamUrl) && (
                        <a
                          href={w.diffUrl ?? w.upstreamUrl ?? '#'}
                          target="_blank"
                          rel="noreferrer"
                          className="rounded p-1 text-slate-400 hover:bg-white/10 hover:text-sky-300"
                        >
                          <ExternalLink className="h-3 w-3" />
                        </a>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* Open PRs */}
          {repo.openPrs.length > 0 && (
            <section className="space-y-2">
              <h3 className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-violet-300">
                <GitPullRequest className="h-3.5 w-3.5" />
                Open Pull Requests ({repo.openPrCount})
              </h3>
              <div className="divide-y divide-white/6 overflow-hidden rounded-lg border border-white/8 bg-[#111622]">
                {repo.openPrs.map((pr) => (
                  <a
                    key={pr.number}
                    href={pr.url}
                    target="_blank"
                    rel="noreferrer"
                    className="flex items-center justify-between gap-2 px-3 py-2 hover:bg-white/[0.03]"
                  >
                    <div className="min-w-0">
                      <div className="truncate font-medium text-slate-200">
                        <span className="mr-1.5 font-mono text-slate-500">#{pr.number}</span>
                        {pr.title}
                      </div>
                      <div className="text-[10px] text-slate-500">
                        {pr.author} · {formatRelativeTime(pr.updatedAt)}
                      </div>
                    </div>
                    <CiStatusBadge state={pr.ciState} compact />
                  </a>
                ))}
              </div>
            </section>
          )}

          {/* Open Issues */}
          {repo.openIssues.length > 0 && (
            <section className="space-y-2">
              <h3 className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-cyan-300">
                <CircleDot className="h-3.5 w-3.5" />
                Open Issues ({repo.openIssueCount})
              </h3>
              <div className="divide-y divide-white/6 overflow-hidden rounded-lg border border-white/8 bg-[#111622]">
                {repo.openIssues.map((iss) => (
                  <a
                    key={iss.number}
                    href={iss.url}
                    target="_blank"
                    rel="noreferrer"
                    className="block px-3 py-2 hover:bg-white/[0.03]"
                  >
                    <div className="truncate font-medium text-slate-200">
                      <span className="mr-1.5 font-mono text-slate-500">#{iss.number}</span>
                      {iss.title}
                    </div>
                    <div className="mt-0.5 text-[10px] text-slate-500">
                      {iss.author} · {formatRelativeTime(iss.updatedAt)}
                    </div>
                  </a>
                ))}
              </div>
            </section>
          )}

          {/* Lazy-loaded GitHub REST detail */}
          {detailQuery.isLoading ? (
            <div className="flex items-center justify-center gap-2 rounded-lg border border-white/8 bg-[#111622] py-8 text-slate-400">
              <Loader2 className="h-4 w-4 animate-spin text-sky-400" />
              Loading workflow runs & unreleased commits...
            </div>
          ) : detail ? (
            <>
              {/* Unreleased commits since latest release */}
              {repo.latestRelease && detail.unreleasedCommits.length > 0 && (
                <section className="space-y-2">
                  <div className="flex items-center justify-between">
                    <h3 className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-amber-300">
                      <GitCommitHorizontal className="h-3.5 w-3.5" />
                      Unreleased since {repo.latestRelease.tagName} ({detail.unreleasedTotal})
                    </h3>
                    {repo.defaultBranch && (
                      <a
                        href={`${repo.url}/compare/${encodeURIComponent(repo.latestRelease.tagName)}...${encodeURIComponent(repo.defaultBranch)}`}
                        target="_blank"
                        rel="noreferrer"
                        className="text-[11px] text-sky-400 hover:underline"
                      >
                        Full diff ↗
                      </a>
                    )}
                  </div>
                  <div className="divide-y divide-white/6 overflow-hidden rounded-lg border border-white/8 bg-[#111622]">
                    {detail.unreleasedCommits.slice(0, 15).map((c) => (
                      <a
                        key={c.oid}
                        href={c.url}
                        target="_blank"
                        rel="noreferrer"
                        className="flex items-baseline justify-between gap-2 px-3 py-1.5 hover:bg-white/[0.03]"
                      >
                        <div className="min-w-0 flex-1 truncate">
                          <span className="mr-2 font-mono text-[10px] text-amber-300/80">
                            {c.shortOid}
                          </span>
                          <span className="text-slate-200">{c.headline}</span>
                        </div>
                        <span className="shrink-0 font-mono text-[10px] text-slate-500">
                          {formatRelativeTime(c.committedDate)}
                        </span>
                      </a>
                    ))}
                  </div>
                </section>
              )}

              {/* Recent Workflow Runs */}
              <section className="space-y-2">
                <h3 className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                  Recent Workflow Runs ({detail.workflowRuns.length})
                </h3>
                {detail.workflowRuns.length === 0 ? (
                  <p className="text-slate-500">No recent workflow runs.</p>
                ) : (
                  <div className="divide-y divide-white/6 overflow-hidden rounded-lg border border-white/8 bg-[#111622]">
                    {detail.workflowRuns.map((run) => {
                      const isFail =
                        run.conclusion === 'failure' || run.conclusion === 'timed_out'
                      return (
                        <div
                          key={run.id}
                          className="flex items-center justify-between gap-2 px-3 py-2 hover:bg-white/[0.03]"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <WorkflowConclusionBadge
                                status={run.status}
                                conclusion={run.conclusion}
                              />
                              <a
                                href={run.url}
                                target="_blank"
                                rel="noreferrer"
                                className="truncate font-medium text-slate-200 hover:text-sky-300"
                              >
                                {run.name}
                              </a>
                              <span className="font-mono text-[10px] text-slate-500">
                                #{run.runNumber}
                              </span>
                            </div>
                            <div className="mt-0.5 truncate font-mono text-[10px] text-slate-500">
                              {run.headBranch} · {run.event} · {formatRelativeTime(run.updatedAt)}
                            </div>
                          </div>
                          {isFail && (
                            <button
                              type="button"
                              disabled={rerunMutation.isPending}
                              onClick={() =>
                                rerunMutation.mutate({
                                  repoUrl: repo.url,
                                  accountId: repo.accountId,
                                  runId: run.id,
                                })
                              }
                              className="inline-flex shrink-0 items-center gap-1 rounded border border-rose-500/35 bg-rose-500/15 px-1.5 py-0.5 text-[10px] font-medium text-rose-200 hover:bg-rose-500/25"
                            >
                              <Play className="h-2.5 w-2.5" />
                              Re-run
                            </button>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )}
              </section>

              {/* Recent Releases */}
              {detail.recentReleases.length > 0 && (
                <section className="space-y-2">
                  <h3 className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-sky-300">
                    <Tag className="h-3.5 w-3.5" />
                    Recent Releases
                  </h3>
                  <div className="divide-y divide-white/6 overflow-hidden rounded-lg border border-white/8 bg-[#111622]">
                    {detail.recentReleases.map((rel) => (
                      <a
                        key={rel.tagName}
                        href={rel.url}
                        target="_blank"
                        rel="noreferrer"
                        className="flex items-center justify-between px-3 py-1.5 hover:bg-white/[0.03]"
                      >
                        <span className="font-mono font-medium text-sky-300">
                          {rel.tagName}
                        </span>
                        <span className="font-mono text-[10px] text-slate-500">
                          {formatShortDate(rel.publishedAt)} ({formatRelativeTime(rel.publishedAt)})
                        </span>
                      </a>
                    ))}
                  </div>
                </section>
              )}
            </>
          ) : null}
        </div>
      </aside>
    </div>
  )
}
