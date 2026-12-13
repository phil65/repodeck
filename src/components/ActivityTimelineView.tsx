import { useQueryClient } from '@tanstack/react-query'
import {
  Activity,
  AlertTriangle,
  Bot,
  ChevronDown,
  ChevronRight,
  CircleDot,
  Clock,
  ExternalLink,
  GitBranch,
  GitCommitHorizontal,
  GitPullRequest,
  Globe,
  Loader2,
  MessageSquare,
  Play,
  RefreshCw,
  Star,
  Tag,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import { getActivitySnapshot } from '../functions/dashboard'
import { cn, formatRelativeTime } from '../lib/utils'
import { TechBadge } from './StatusBadges'
import type {
  ActivityEventKind,
  ActivityItem,
  ActivitySnapshot,
  RepoRecord,
} from '../lib/types'

interface ActivityTimelineViewProps {
  repos: RepoRecord[]
  allRepos: RepoRecord[]
  snapshot: ActivitySnapshot | undefined
  isLoading: boolean
  showBots: boolean
  onToggleBots: () => void
  onSelectRepo: (repoKey: string) => void
  onOpenRun: (runId: string) => void
}

const KIND_META: Record<
  ActivityEventKind,
  { label: string; icon: React.ReactNode; chipTone: string }
> = {
  commit: {
    label: 'Commits',
    icon: <GitCommitHorizontal className="h-3.5 w-3.5" />,
    chipTone: 'border-sky-500/40 bg-sky-500/15 text-sky-200',
  },
  release: {
    label: 'Releases',
    icon: <Tag className="h-3.5 w-3.5" />,
    chipTone: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-200',
  },
  pr: {
    label: 'PRs',
    icon: <GitPullRequest className="h-3.5 w-3.5" />,
    chipTone: 'border-violet-500/40 bg-violet-500/15 text-violet-200',
  },
  issue: {
    label: 'Issues',
    icon: <CircleDot className="h-3.5 w-3.5" />,
    chipTone: 'border-amber-500/40 bg-amber-500/15 text-amber-200',
  },
  comment: {
    label: 'Reviews & Comments',
    icon: <MessageSquare className="h-3.5 w-3.5" />,
    chipTone: 'border-cyan-500/40 bg-cyan-500/15 text-cyan-200',
  },
  ci: {
    label: 'CI Runs',
    icon: <Activity className="h-3.5 w-3.5" />,
    chipTone: 'border-rose-500/40 bg-rose-500/15 text-rose-200',
  },
  agent_run: {
    label: 'Agent Runs',
    icon: <Bot className="h-3.5 w-3.5" />,
    chipTone: 'border-fuchsia-500/40 bg-fuchsia-500/15 text-fuchsia-200',
  },
  branch: {
    label: 'Branches & Tags',
    icon: <GitBranch className="h-3.5 w-3.5" />,
    chipTone: 'border-slate-500/40 bg-slate-500/15 text-slate-200',
  },
  social: {
    label: 'Stars & Forks',
    icon: <Star className="h-3.5 w-3.5" />,
    chipTone: 'border-yellow-500/40 bg-yellow-500/15 text-yellow-200',
  },
}

const ALL_KINDS: ActivityEventKind[] = [
  'commit',
  'release',
  'pr',
  'issue',
  'comment',
  'ci',
  'agent_run',
  'branch',
  'social',
]

function toneBadgeClass(tone: ActivityItem['tone']): string {
  switch (tone) {
    case 'success':
      return 'bg-emerald-500/15 text-emerald-300 border-emerald-500/25'
    case 'danger':
      return 'bg-rose-500/18 text-rose-300 border-rose-500/30'
    case 'warning':
      return 'bg-amber-500/18 text-amber-300 border-amber-500/30'
    case 'violet':
      return 'bg-violet-500/18 text-violet-300 border-violet-500/30'
    case 'info':
      return 'bg-sky-500/15 text-sky-300 border-sky-500/25'
    default:
      return 'bg-white/6 text-slate-300 border-white/10'
  }
}

function iconBoxClass(kind: ActivityEventKind, tone: ActivityItem['tone']): string {
  if (kind === 'ci') {
    return tone === 'danger'
      ? 'bg-rose-500/18 text-rose-300 ring-rose-500/30'
      : tone === 'success'
        ? 'bg-emerald-500/15 text-emerald-300 ring-emerald-500/30'
        : 'bg-amber-500/15 text-amber-300 ring-amber-500/30'
  }
  switch (kind) {
    case 'commit':
      return 'bg-sky-500/15 text-sky-300 ring-sky-500/25'
    case 'release':
      return 'bg-emerald-500/15 text-emerald-300 ring-emerald-500/25'
    case 'pr':
      return 'bg-violet-500/18 text-violet-300 ring-violet-500/30'
    case 'issue':
      return 'bg-amber-500/15 text-amber-300 ring-amber-500/25'
    case 'comment':
      return 'bg-cyan-500/15 text-cyan-300 ring-cyan-500/25'
    case 'agent_run':
      return 'bg-fuchsia-500/18 text-fuchsia-300 ring-fuchsia-500/30'
    case 'branch':
      return 'bg-slate-500/15 text-slate-300 ring-slate-500/25'
    case 'social':
      return 'bg-yellow-500/15 text-yellow-300 ring-yellow-500/25'
  }
}

type DayBucket = 'Today' | 'Yesterday' | 'This Week' | 'Earlier'

function getDayBucket(iso: string, now: Date): DayBucket {
  const dt = new Date(iso)
  if (Number.isNaN(dt.getTime())) return 'Earlier'

  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const startOfYesterday = startOfToday - 24 * 60 * 60 * 1000
  const startOfWeek = startOfToday - 7 * 24 * 60 * 60 * 1000
  const t = dt.getTime()

  if (t >= startOfToday) return 'Today'
  if (t >= startOfYesterday) return 'Yesterday'
  if (t >= startOfWeek) return 'This Week'
  return 'Earlier'
}

export function ActivityTimelineView({
  repos,
  allRepos,
  snapshot,
  isLoading,
  showBots,
  onToggleBots,
  onSelectRepo,
  onOpenRun,
}: ActivityTimelineViewProps) {
  const queryClient = useQueryClient()
  const [selectedKind, setSelectedKind] = useState<ActivityEventKind | 'all'>('all')
  const [includeExternal, setIncludeExternal] = useState(false)
  const [isRefreshing, setIsRefreshing] = useState(false)
  const [expandedPushes, setExpandedPushes] = useState<Record<string, boolean>>({})
  const [visibleLimit, setVisibleLimit] = useState(80)

  const filteredRepoKeySet = useMemo(() => new Set(repos.map((r) => r.key)), [repos])
  const allRepoByKey = useMemo(() => new Map(allRepos.map((r) => [r.key, r])), [allRepos])

  const allEvents = snapshot?.events ?? []

  // Events that match the active repo filters (or external events if toggled)
  const scopedEvents = useMemo(() => {
    return allEvents.filter((ev) => {
      // Bot filter applies to PRs/issues/commits/comments/branches, never CI runs
      if (!showBots && ev.isBot && ev.kind !== 'ci') return false
      if (ev.repoKey && filteredRepoKeySet.has(ev.repoKey)) return true
      return includeExternal && !ev.repoKey
    })
  }, [allEvents, filteredRepoKeySet, includeExternal, showBots])

  const externalCount = useMemo(
    () =>
      allEvents.filter((ev) => !ev.repoKey && (showBots || !ev.isBot || ev.kind === 'ci')).length,
    [allEvents, showBots],
  )

  const botCount = useMemo(
    () =>
      allEvents.filter(
        (ev) =>
          ev.isBot &&
          ev.kind !== 'ci' &&
          ((ev.repoKey && filteredRepoKeySet.has(ev.repoKey)) || (includeExternal && !ev.repoKey)),
      ).length,
    [allEvents, filteredRepoKeySet, includeExternal],
  )

  const kindCounts = useMemo(() => {
    const map = new Map<ActivityEventKind, number>()
    for (const ev of scopedEvents) {
      map.set(ev.kind, (map.get(ev.kind) ?? 0) + 1)
    }
    return map
  }, [scopedEvents])

  const visibleEvents = useMemo(() => {
    const list =
      selectedKind === 'all'
        ? scopedEvents
        : scopedEvents.filter((ev) => ev.kind === selectedKind)
    return list
  }, [scopedEvents, selectedKind])

  const grouped = useMemo(() => {
    const now = new Date()
    const order: DayBucket[] = ['Today', 'Yesterday', 'This Week', 'Earlier']
    const map = new Map<DayBucket, ActivityItem[]>()
    for (const b of order) map.set(b, [])
    for (const ev of visibleEvents.slice(0, visibleLimit)) {
      const bucket = getDayBucket(ev.timestamp, now)
      map.get(bucket)!.push(ev)
    }
    return order
      .map((label) => ({ label, items: map.get(label)! }))
      .filter((g) => g.items.length > 0)
  }, [visibleEvents, visibleLimit])

  const handleRefresh = async () => {
    setIsRefreshing(true)
    try {
      const fresh = await getActivitySnapshot({ data: { force: true } })
      queryClient.setQueryData(['activity-snapshot'], fresh)
    } finally {
      setIsRefreshing(false)
    }
  }

  return (
    <div className="space-y-3">
      {/* Top summary & filter chips */}
      <div className="space-y-2.5 rounded-xl border border-white/8 bg-[#111622] p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="flex items-center gap-1.5 font-semibold text-white">
              <Clock className="h-3.5 w-3.5 text-sky-400" />
              Recent Activity
            </span>
            <span className="font-mono text-[11px] text-slate-400">
              {visibleEvents.length} event{visibleEvents.length === 1 ? '' : 's'}
            </span>
            {snapshot && (
              <span className="text-[11px] text-slate-500">
                · {snapshot.githubEventsCount} from GitHub Events ·{' '}
                {snapshot.fromCache ? 'cached' : 'live'} {formatRelativeTime(snapshot.generatedAt)}
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {externalCount > 0 && (
              <button
                type="button"
                onClick={() => setIncludeExternal((v) => !v)}
                className={cn(
                  'inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition',
                  includeExternal
                    ? 'border-sky-500/40 bg-sky-500/15 text-sky-200'
                    : 'border-white/10 bg-[#0b0e14] text-slate-400 hover:text-slate-200',
                )}
                title="Include events on upstream / external repos outside your filtered repos"
              >
                <Globe className="h-3.5 w-3.5" />
                External repos ({externalCount})
              </button>
            )}
            <button
              type="button"
              onClick={onToggleBots}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition',
                showBots
                  ? 'border-sky-500/40 bg-sky-500/15 text-sky-200'
                  : 'border-white/10 bg-[#0b0e14] text-slate-400 hover:text-slate-200',
              )}
            >
              <Bot className="h-3.5 w-3.5" />
              {showBots ? 'Showing bots' : `Bots (${botCount})`}
            </button>
            <button
              type="button"
              onClick={handleRefresh}
              disabled={isRefreshing || isLoading}
              className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/35 bg-sky-500/15 px-2.5 py-1 text-xs font-medium text-sky-200 transition hover:bg-sky-500/25 disabled:opacity-50"
            >
              <RefreshCw className={cn('h-3.5 w-3.5', (isRefreshing || isLoading) && 'animate-spin')} />
              Refresh
            </button>
          </div>
        </div>

        {/* Kind filter chips */}
        <div className="flex flex-wrap items-center gap-1.5 border-t border-white/6 pt-2.5">
          <button
            type="button"
            onClick={() => {
              setSelectedKind('all')
              setVisibleLimit(80)
            }}
            className={cn(
              'inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11px] font-medium transition',
              selectedKind === 'all'
                ? 'border-sky-500/40 bg-sky-500/20 text-sky-200'
                : 'border-white/8 bg-[#0b0e14] text-slate-400 hover:text-slate-200',
            )}
          >
            All
            <span className="font-mono text-[10px] opacity-75">{scopedEvents.length}</span>
          </button>

          {ALL_KINDS.map((kind) => {
            const count = kindCounts.get(kind) ?? 0
            if (count === 0 && selectedKind !== kind) return null
            const meta = KIND_META[kind]
            const active = selectedKind === kind
            return (
              <button
                key={kind}
                type="button"
                onClick={() => {
                  setSelectedKind(active ? 'all' : kind)
                  setVisibleLimit(80)
                }}
                className={cn(
                  'inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11px] font-medium transition',
                  active
                    ? meta.chipTone
                    : 'border-white/8 bg-[#0b0e14] text-slate-300 hover:border-white/15 hover:text-white',
                )}
              >
                {meta.icon}
                {meta.label}
                <span className="font-mono text-[10px] opacity-75">{count}</span>
              </button>
            )
          })}
        </div>
      </div>

      {snapshot?.githubError && (
        <div className="flex items-center gap-2 rounded-xl border border-amber-500/35 bg-amber-500/10 px-4 py-2 text-xs text-amber-200">
          <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" />
          <span>
            GitHub Events feed warning (showing snapshot & cached events): {snapshot.githubError}
          </span>
        </div>
      )}

      {isLoading && !snapshot ? (
        <div className="flex items-center justify-center gap-2 rounded-xl border border-white/8 bg-[#111622] py-16 text-xs text-slate-400">
          <Loader2 className="h-4 w-4 animate-spin text-sky-400" />
          Loading unified activity feed...
        </div>
      ) : grouped.length === 0 ? (
        <div className="rounded-xl border border-white/8 bg-[#111622] py-16 text-center text-xs text-slate-500">
          No recent activity matches the active filters.
        </div>
      ) : (
        <div className="space-y-4">
          {grouped.map((group) => (
            <section key={group.label} className="space-y-2">
              <div className="flex items-center gap-2 px-1">
                <h3 className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                  {group.label}
                </h3>
                <span className="rounded-full bg-white/6 px-1.5 py-0.2 font-mono text-[10px] text-slate-500">
                  {group.items.length}
                </span>
                <div className="h-px flex-1 bg-white/6" />
              </div>

              <div className="divide-y divide-white/6 overflow-hidden rounded-xl border border-white/8 bg-[#111622]">
                {group.items.map((item) => {
                  const matchedRepo = item.repoKey ? allRepoByKey.get(item.repoKey) : undefined
                  const commits = item.commits ?? []
                  const isExpanded = Boolean(expandedPushes[item.id])
                  const visibleCommits = isExpanded ? commits : commits.slice(0, 3)

                  return (
                    <div
                      key={item.id}
                      className="flex items-start gap-3 px-4 py-3 hover:bg-white/[0.025]"
                    >
                      {/* Icon */}
                      <div
                        className={cn(
                          'mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg ring-1',
                          iconBoxClass(item.kind, item.tone),
                        )}
                      >
                        {KIND_META[item.kind].icon}
                      </div>

                      {/* Content */}
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5 text-xs">
                          {matchedRepo ? (
                            <button
                              type="button"
                              onClick={() => onSelectRepo(matchedRepo.key)}
                              className="font-mono font-semibold text-sky-300 hover:underline"
                            >
                              {matchedRepo.key}
                            </button>
                          ) : (
                            <a
                              href={`https://github.com/${item.repoFullName}`}
                              target="_blank"
                              rel="noreferrer"
                              className="font-mono font-medium text-slate-300 hover:text-sky-300 hover:underline"
                            >
                              {item.repoFullName}
                            </a>
                          )}

                          <span
                            className={cn(
                              'rounded border px-1.5 py-0.2 font-mono text-[10px] font-medium',
                              toneBadgeClass(item.tone),
                            )}
                          >
                            {item.action}
                          </span>

                          {item.ref && (
                            <span className="max-w-[180px] truncate rounded bg-white/5 px-1.5 py-0.2 font-mono text-[10px] text-slate-400">
                              {item.ref}
                            </span>
                          )}

                          {matchedRepo && <TechBadge tech={matchedRepo.tech} compact />}
                        </div>

                        <div className="mt-1 flex items-baseline gap-2">
                          {item.url ? (
                            <a
                              href={item.url}
                              target="_blank"
                              rel="noreferrer"
                              className="truncate text-sm font-medium text-slate-100 hover:text-sky-300"
                            >
                              {item.title}
                            </a>
                          ) : (
                            <span className="truncate text-sm font-medium text-slate-100">
                              {item.title}
                            </span>
                          )}
                        </div>

                        {item.subtitle && (
                          <p className="mt-0.5 line-clamp-2 text-[11px] text-slate-400">
                            {item.subtitle}
                          </p>
                        )}

                        {/* Commit list for pushes with >1 commit */}
                        {commits.length > 1 && (
                          <div className="mt-1.5 space-y-0.5 rounded-lg border border-white/6 bg-[#0b0e14]/70 px-2.5 py-1.5">
                            {visibleCommits.map((c) => (
                              <a
                                key={c.sha}
                                href={c.url}
                                target="_blank"
                                rel="noreferrer"
                                className="flex items-baseline gap-2 text-[11px] hover:text-sky-300"
                              >
                                <span className="shrink-0 font-mono text-[10px] text-sky-400/80">
                                  {c.sha}
                                </span>
                                <span className="truncate text-slate-300">{c.message}</span>
                              </a>
                            ))}
                            {commits.length > 3 && (
                              <button
                                type="button"
                                onClick={() =>
                                  setExpandedPushes((prev) => ({
                                    ...prev,
                                    [item.id]: !prev[item.id],
                                  }))
                                }
                                className="mt-0.5 inline-flex items-center gap-1 font-mono text-[10px] text-slate-400 hover:text-sky-300"
                              >
                                {isExpanded ? (
                                  <>
                                    <ChevronDown className="h-3 w-3" />
                                    Show fewer
                                  </>
                                ) : (
                                  <>
                                    <ChevronRight className="h-3 w-3" />
                                    Show {commits.length - 3} more commit
                                    {commits.length - 3 === 1 ? '' : 's'}
                                  </>
                                )}
                              </button>
                            )}
                          </div>
                        )}

                        <div className="mt-1 flex flex-wrap items-center gap-2 text-[10px] text-slate-500">
                          <span>by {item.actor}</span>
                          {item.source === 'github_events' && (
                            <>
                              <span>·</span>
                              <span>github events</span>
                            </>
                          )}
                        </div>
                      </div>

                      {/* Right actions & timestamp */}
                      <div className="flex shrink-0 flex-col items-end gap-1.5">
                        <span
                          className="whitespace-nowrap font-mono text-[11px] text-slate-400"
                          title={new Date(item.timestamp).toLocaleString()}
                        >
                          {formatRelativeTime(item.timestamp)}
                        </span>

                        <div className="flex items-center gap-1">
                          {item.runId && (
                            <button
                              type="button"
                              onClick={() => onOpenRun(item.runId!)}
                              className="inline-flex items-center gap-1 rounded border border-violet-500/35 bg-violet-500/15 px-2 py-0.5 text-[10px] font-medium text-violet-200 hover:bg-violet-500/25"
                            >
                              <Play className="h-2.5 w-2.5" />
                              Open Run
                            </button>
                          )}
                          {item.url && (
                            <a
                              href={item.url}
                              target="_blank"
                              rel="noreferrer"
                              className="rounded p-1 text-slate-500 hover:bg-white/10 hover:text-sky-300"
                              title="Open on forge"
                            >
                              <ExternalLink className="h-3.5 w-3.5" />
                            </a>
                          )}
                        </div>
                      </div>
                    </div>
                  )
                })}
              </div>
            </section>
          ))}

          {visibleEvents.length > visibleLimit && (
            <div className="flex justify-center pt-1">
              <button
                type="button"
                onClick={() => setVisibleLimit((n) => n + 80)}
                className="rounded-lg border border-white/10 bg-[#111622] px-4 py-2 text-xs font-medium text-slate-300 hover:border-white/20 hover:bg-white/5 hover:text-white"
              >
                Load more ({visibleEvents.length - visibleLimit} remaining)
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
