import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  ArrowUpCircle,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleDot,
  Clock,
  ExternalLink,
  Eye,
  EyeOff,
  FolderGit2,
  GitBranch,
  GitCommitHorizontal,
  GitPullRequest,
  List,
  Loader2,
  Network,
  Package,
  Play,
  Radar,
  RefreshCw,
  SkipForward,
  Tag,
  X,
  XCircle,
} from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { getActivitySnapshot, getLocalActivity, getRepoDetail, triggerWorkflowRerun } from '../functions/dashboard'
import { triggerDepUpdate, triggerSolverDryRun } from '../functions/deps'
import {
  buildRepoDispatchDraft,
  buildWatcherDispatchDraft,
  type AgentRunRecord,
  type DispatchDraft,
} from '../lib/runner-types'
import {
  RANGE_MS,
  buildSubLanes,
  filterItemsInWindow,
  followWindow,
  formatDuration,
  mergeRepoActivityItems,
  missingRunsText,
  overlaps,
  padFor,
  runningNow,
  toEntries,
} from '../lib/timeline'
import { hasForgeData, repoDetailQuery } from '../lib/forge-data'
import { resolveRerunErrorFeedback, resolveRerunFeedback } from '../lib/git-workbench'
import { DEP_TOOLS, canRaiseLimit } from '../lib/dep-tools'
import { cn, formatRelativeTime, formatShortDate } from '../lib/utils'
import type { RerunFeedback } from '../lib/git-workbench'
import { ALL_KINDS, ActivityItemPopover, ActivityRow, KIND_META } from './ActivityRow'
import { TIMELINE_PRESETS, TimelineLanes, TimelineOverview, kindLabel, markColor } from './ActivityTimeline'
import { AgentSetupSection } from './AgentSetupSection'
import { SeverityBadge } from './DepsView'
import { useSetReposHidden } from './HiddenReposModal'
import { PublishedMcpSection } from './PublishedMcp'
import { RunStatusBadge } from './RunDrawer'
import {
  CiStatusBadge,
  NoForgeDataBadge,
  StackBadge,
  TechBadge,
  UpstreamGoneBadge,
  WorkflowConclusionBadge,
} from './StatusBadges'
import { WatchStatusPill } from './WatchersView'
import type { WatchCheckResult } from '../lib/manifest-schema'
import type { TimeWindow } from '../lib/timeline'
import type { ActivityEventKind, ActivityItem, ActivitySnapshot, RepoDetail, RepoRecord } from '../lib/types'
import type {
  DepEcosystem,
  DepGroup,
  DepUpdateMode,
  DepUpdateResult,
  DryRunResult,
  RepoDepsSummary,
} from '../server/deps'

interface RepoViewProps {
  repo: RepoRecord
  backLabel: string
  prevRepoKey?: string | null
  nextRepoKey?: string | null
  positionLabel?: string | null
  watchers?: WatchCheckResult[]
  runs?: AgentRunRecord[]
  depsSummary?: RepoDepsSummary | null
  activitySnapshot?: ActivitySnapshot
  isActivityLoading?: boolean
  isServerMirror?: boolean
  mirrorKnown?: boolean
  /** Disable Escape-to-close while a modal or RunDrawer is open on top */
  disableEscape?: boolean
  onClose: () => void
  onSelectRepo: (repoKey: string) => void
  onFocusTree: (repoKey: string) => void
  onDispatch: (draft: DispatchDraft) => void
  onOpenRun: (runId: string) => void
  onOpenInGit?: (repoKey: string) => void
}

function forgeLabel(forge: RepoRecord['forge']): string {
  switch (forge) {
    case 'github':
      return 'GitHub'
    case 'gitlab':
      return 'GitLab'
    case 'gitea':
      return 'Gitea'
    case 'gitly':
      return 'Gitly'
    case 'gitcafe':
      return 'GitCafe'
  }
}

// ---------------------------------------------------------------------------------------------
// Embedded single-repo Activity Timeline (reuses TimelineOverview, TimelineLanes & ActivityRow)

function RepoActivityTimeline({
  repo,
  detail,
  runs,
  activitySnapshot,
  isActivityLoading,
  isServerMirror,
  mirrorKnown,
  onOpenRun,
}: {
  repo: RepoRecord
  detail: RepoDetail | undefined
  runs: AgentRunRecord[]
  activitySnapshot: ActivitySnapshot | undefined
  isActivityLoading: boolean
  isServerMirror: boolean
  mirrorKnown: boolean
  onOpenRun: (runId: string) => void
}) {
  const queryClient = useQueryClient()
  const [selectedKind, setSelectedKind] = useState<ActivityEventKind | 'all'>('all')
  const [showList, setShowList] = useState(false)
  const [isRefreshing, setIsRefreshing] = useState(false)

  // Time state (default 7d so a single repo's recent history is immediately visible)
  const [now, setNow] = useState(() => Date.now())
  const [following, setFollowing] = useState(true)
  const [win, setWin] = useState<TimeWindow>(() => followWindow(RANGE_MS, Date.now()))

  // Reset per-repo selection/filter when navigating between repos
  useEffect(() => {
    setSelectedKind('all')
    setPopover(null)
    setSelectedId(null)
    setHoveredId(null)
  }, [repo.key])

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 5_000)
    return () => clearInterval(id)
  }, [])

  useEffect(() => {
    if (following) setWin((w) => followWindow(w.end - w.start, now))
  }, [now, following])

  const bounds = useMemo<TimeWindow>(
    () => ({ start: now - RANGE_MS, end: now + padFor(win.end - win.start) }),
    [now, win],
  )
  const changeWindow = (next: TimeWindow) => {
    const follow = next.end >= now
    setFollowing(follow)
    setWin(follow ? followWindow(next.end - next.start, now) : next)
  }

  const [hoveredId, setHoveredId] = useState<string | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [focus, setFocus] = useState<{ id: string; seq: number } | null>(null)
  const seq = useRef(0)
  const [popover, setPopover] = useState<{ item: ActivityItem; x: number; y: number } | null>(null)

  const containerRef = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(1100)
  useLayoutEffect(() => {
    const el = containerRef.current
    if (!el) return
    const measure = () => setWidth(el.clientWidth)
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    measure()
    return () => ro.disconnect()
  }, [])
  const labelWidth = width < 640 ? 110 : width < 1000 ? 148 : 184

  const localQuery = useQuery({
    queryKey: ['activity-local'],
    queryFn: () => getLocalActivity(),
    enabled: mirrorKnown && !isServerMirror,
    refetchInterval: following ? 20_000 : 60_000,
    staleTime: 10_000,
  })
  const local = mirrorKnown && !isServerMirror ? localQuery.data : undefined

  const repoEvents = useMemo(() => {
    const combined = [...(activitySnapshot?.events ?? []), ...(local?.items ?? [])]
    return mergeRepoActivityItems(repo, combined, detail, runs)
  }, [repo, activitySnapshot?.events, local?.items, detail, runs])

  const missingRunsNote = missingRunsText((activitySnapshot?.missingRuns ?? []).filter((m) => m.repoKey === repo.key))

  const repoWorktrees = useMemo(
    () => (local?.worktrees ?? []).filter((w) => w.repoKey === repo.key),
    [local?.worktrees, repo.key],
  )

  const kindCounts = useMemo(() => {
    const map = new Map<ActivityEventKind, number>()
    for (const ev of repoEvents) {
      map.set(ev.kind, (map.get(ev.kind) ?? 0) + 1)
    }
    return map
  }, [repoEvents])

  const visibleEvents = useMemo(
    () => (selectedKind === 'all' ? repoEvents : repoEvents.filter((ev) => ev.kind === selectedKind)),
    [repoEvents, selectedKind],
  )

  const entries = useMemo(() => toEntries(visibleEvents, now), [visibleEvents, now])
  const windowEntries = useMemo(() => entries.filter((e) => overlaps(e, win)), [entries, win])
  const subLanes = useMemo(
    () => buildSubLanes(windowEntries, repo.defaultBranch, repoWorktrees),
    [windowEntries, repo.defaultBranch, repoWorktrees],
  )
  const windowEvents = useMemo(() => filterItemsInWindow(visibleEvents, win, now), [visibleEvents, win, now])
  const running = useMemo(() => runningNow(repoEvents), [repoEvents])

  const highlightIds = useMemo(() => {
    const s = new Set<string>()
    if (hoveredId) s.add(hoveredId)
    if (selectedId) s.add(selectedId)
    return s
  }, [hoveredId, selectedId])

  const focusItem = (item: ActivityItem) => {
    const start = item.startTimestamp ? Date.parse(item.startTimestamp) : Date.parse(item.timestamp)
    const span = win.end - win.start
    const needed = Math.min(RANGE_MS, Math.max(span, (now - start) * 1.2))
    if (selectedKind !== 'all' && selectedKind !== item.kind) setSelectedKind('all')
    setFollowing(true)
    setWin(followWindow(needed, now))
    setSelectedId(item.id)
    setFocus({ id: item.id, seq: ++seq.current })
  }

  const handleRefresh = async () => {
    setIsRefreshing(true)
    try {
      const fresh = await getActivitySnapshot({ data: { force: true } })
      queryClient.setQueryData(['activity-snapshot'], fresh)
      if (mirrorKnown && !isServerMirror) await localQuery.refetch()
    } finally {
      setIsRefreshing(false)
    }
  }

  const span = win.end - win.start
  // Size lanes area snugly to the number of active branch/worktree lanes (bounded so it never dominates)
  const lanesHeight = Math.min(240, Math.max(66, 22 + Math.max(1, subLanes.length) * 22 + 8))

  return (
    <section ref={containerRef} className="overflow-hidden rounded-xl border border-white/8 bg-[#111622]">
      {/* Top toolbar */}
      <div className="flex flex-wrap items-center gap-1.5 border-b border-white/8 px-3 py-2 text-[11px]">
        <span className="flex items-center gap-1.5 text-xs font-semibold text-white">
          <Clock className="h-3.5 w-3.5 text-sky-400" />
          Activity Timeline
        </span>
        <span className="font-mono text-[10px] text-slate-400">
          {windowEvents.length}/{visibleEvents.length}
        </span>

        {running.length > 0 && (
          <div className="ml-1 flex flex-wrap items-center gap-1">
            {running.map((item) => {
              const start = Date.parse(item.startTimestamp ?? item.timestamp)
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => focusItem(item)}
                  className="inline-flex items-center gap-1 rounded-full border border-amber-500/35 bg-amber-500/10 px-2 py-0.5 text-[10px] text-amber-200 hover:bg-amber-500/20"
                  title={item.title}
                >
                  <span className={cn('h-1.5 w-1.5 animate-pulse rounded-full', markColor(item))} />
                  <span className="max-w-[140px] truncate">{kindLabel(item)}</span>
                  <span className="font-mono text-[9px] text-amber-300/80">{formatDuration(now - start)}</span>
                </button>
              )
            })}
          </div>
        )}

        <div className="mx-1 hidden h-3.5 w-px bg-white/8 sm:block" />

        {/* Kind filter chips */}
        <div className="flex flex-wrap items-center gap-1">
          {kindCounts.size > 1 && (
            <button
              type="button"
              onClick={() => setSelectedKind('all')}
              className={cn(
                'rounded-md border px-1.5 py-0.5 text-[10px] font-medium transition',
                selectedKind === 'all'
                  ? 'border-sky-500/40 bg-sky-500/20 text-sky-200'
                  : 'border-white/8 bg-[#0b0e14] text-slate-400 hover:text-slate-200',
              )}
            >
              All <span className="font-mono opacity-75">{repoEvents.length}</span>
            </button>
          )}
          {ALL_KINDS.map((kind) => {
            const count = kindCounts.get(kind) ?? 0
            if (count === 0 && selectedKind !== kind) return null
            const meta = KIND_META[kind]
            const active = selectedKind === kind
            return (
              <button
                key={kind}
                type="button"
                onClick={() => setSelectedKind(active ? 'all' : kind)}
                className={cn(
                  'inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-medium transition',
                  active
                    ? meta.chipTone
                    : 'border-white/8 bg-[#0b0e14] text-slate-300 hover:border-white/15 hover:text-white',
                )}
              >
                {meta.icon}
                <span className="hidden sm:inline">{meta.label}</span>
                <span className="font-mono opacity-75">{count}</span>
              </button>
            )
          })}
        </div>

        {/* Presets & controls */}
        <div className="ml-auto flex items-center gap-1">
          {TIMELINE_PRESETS.map((p) => (
            <button
              key={p.label}
              type="button"
              onClick={() => {
                setFollowing(true)
                setWin(followWindow(p.span, now))
              }}
              className={cn(
                'rounded px-1.5 py-0.5 font-mono text-[10px] transition',
                following && Math.abs(span - p.span) < 1000
                  ? 'bg-sky-500/20 text-sky-200'
                  : 'text-slate-400 hover:bg-white/5 hover:text-slate-200',
              )}
            >
              {p.label}
            </button>
          ))}

          {following ? (
            <span className="ml-1 inline-flex items-center gap-1 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-300">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400" />
              live
            </span>
          ) : (
            <button
              type="button"
              onClick={() => {
                setFollowing(true)
                setWin(followWindow(span, now))
              }}
              className="ml-1 inline-flex items-center gap-1 rounded border border-emerald-500/35 bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-200 hover:bg-emerald-500/25"
            >
              <SkipForward className="h-3 w-3" />
              Now
            </button>
          )}

          <button
            type="button"
            onClick={() => setShowList((v) => !v)}
            className={cn(
              'ml-1 inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-medium transition',
              showList
                ? 'border-sky-500/40 bg-sky-500/20 text-sky-200'
                : 'border-white/10 bg-[#0b0e14] text-slate-400 hover:text-slate-200',
            )}
            title="Toggle chronological event list for the selected window"
          >
            <List className="h-3 w-3" />
            Feed ({windowEvents.length})
          </button>

          <button
            type="button"
            onClick={handleRefresh}
            disabled={isRefreshing || isActivityLoading}
            className="rounded border border-white/10 p-1 text-slate-400 hover:border-white/20 hover:text-white disabled:opacity-50"
            title="Refresh activity feed"
          >
            <RefreshCw className={cn('h-3 w-3', (isRefreshing || isActivityLoading) && 'animate-spin')} />
          </button>
        </div>
      </div>

      {missingRunsNote && (
        <p className="flex items-center gap-1.5 px-3.5 pb-1.5 text-[11px] text-amber-200">
          <AlertTriangle className="h-3 w-3 shrink-0 text-amber-400" />
          {missingRunsNote}
        </p>
      )}

      {/* 7-day density overview + brush */}
      <TimelineOverview
        entries={entries}
        win={win}
        bounds={bounds}
        now={now}
        labelWidth={labelWidth}
        onWindowChange={changeWindow}
      />

      {/* Per-branch / worktree / PR swimlanes */}
      <div className="flex flex-col" style={{ height: lanesHeight }}>
        {isActivityLoading && repoEvents.length === 0 ? (
          <div className="flex flex-1 items-center justify-center gap-2 text-xs text-slate-400">
            <Loader2 className="h-3.5 w-3.5 animate-spin text-sky-400" />
            Loading activity...
          </div>
        ) : (
          <TimelineLanes
            subLanes={subLanes}
            headerLabel={
              subLanes.length > 0
                ? `${subLanes.length} ${subLanes.length === 1 ? 'branch / lane' : 'branches / lanes'}`
                : 'branches / lanes'
            }
            win={win}
            bounds={bounds}
            now={now}
            following={following}
            labelWidth={labelWidth}
            highlightIds={highlightIds}
            focus={focus}
            onWindowChange={changeWindow}
            onHoverItem={(item) => setHoveredId(item?.id ?? null)}
            onSelect={(item, at) => {
              setSelectedId(item.id)
              setPopover({ item, x: at.x, y: at.y })
            }}
            onClearSelection={() => {
              setSelectedId(null)
              setPopover(null)
            }}
          />
        )}
      </div>

      {/* Optional chronological feed of events in the brushed window */}
      {showList && (
        <div className="max-h-72 overflow-y-auto border-t border-white/8 bg-[#0d111a]">
          {windowEvents.length === 0 ? (
            <div className="px-3 py-4 text-center text-[11px] text-slate-500">No events in this time window.</div>
          ) : (
            <div className="divide-y divide-white/6">
              {windowEvents.slice(0, 50).map((item) => (
                <ActivityRow
                  key={item.id}
                  item={item}
                  hideRepo
                  highlighted={highlightIds.has(item.id)}
                  onHover={(it) => setHoveredId(it?.id ?? null)}
                  onOpenRun={onOpenRun}
                />
              ))}
            </div>
          )}
        </div>
      )}

      {popover && (
        <ActivityItemPopover popover={popover} hideRepo onClose={() => setPopover(null)} onOpenRun={onOpenRun} />
      )}
    </section>
  )
}

// ---------------------------------------------------------------------------------------------
// Fullscreen Repo View

/** In place of a list that could not be read */
function DetailError({ what, error }: { what?: string; error: string }) {
  return (
    <p className="flex items-center gap-2 px-3.5 py-3 text-rose-200">
      <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-rose-400" />
      <span className="min-w-0 break-words">
        {what ? `${what} could` : 'Could'} not be loaded: {error}
      </span>
    </p>
  )
}

export function RepoView({
  repo,
  backLabel,
  prevRepoKey = null,
  nextRepoKey = null,
  positionLabel = null,
  watchers = [],
  runs = [],
  depsSummary = null,
  activitySnapshot,
  isActivityLoading = false,
  isServerMirror = false,
  mirrorKnown = true,
  disableEscape = false,
  onClose,
  onSelectRepo,
  onFocusTree,
  onDispatch,
  onOpenRun,
  onOpenInGit,
}: RepoViewProps) {
  const queryClient = useQueryClient()
  const setHidden = useSetReposHidden()
  const [dryRunResult, setDryRunResult] = useState<DryRunResult | null>(null)
  const [depUpdateResult, setDepUpdateResult] = useState<DepUpdateResult | null>(null)
  const [showAllDeps, setShowAllDeps] = useState(false)
  const [rerunStatus, setRerunStatus] = useState<Record<string, RerunFeedback>>({})

  useEffect(() => {
    setDryRunResult(null)
    setDepUpdateResult(null)
    setShowAllDeps(false)
    setRerunStatus({})
  }, [repo.key])

  const dryRunMutation = useMutation({
    mutationFn: (vars: { repoKey: string; ecosystem: DepEcosystem }) => triggerSolverDryRun({ data: vars }),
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
    if (disableEscape) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      const target = e.target as HTMLElement | null
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT')) {
        return
      }
      onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [disableEscape, onClose])

  const { queryKey: detailKey, data: detailRequest } = repoDetailQuery(repo)
  const detailQuery = useQuery({
    queryKey: detailKey,
    staleTime: 60_000,
    queryFn: () => getRepoDetail({ data: detailRequest }),
  })

  const rerunMutation = useMutation({
    mutationFn: (vars: { repoUrl: string; accountId: string; runId: number }) => triggerWorkflowRerun({ data: vars }),
    onSuccess: (res, vars) => {
      setRerunStatus((prev) => ({
        ...prev,
        [`${vars.repoUrl}:${vars.runId}`]: resolveRerunFeedback(res),
      }))
      if (res.ok) {
        setTimeout(() => {
          queryClient.invalidateQueries({ queryKey: ['repo-detail', vars.repoUrl] })
          queryClient.invalidateQueries({ queryKey: ['dashboard-snapshot'] })
        }, 2000)
      }
    },
    onError: (err, vars) => {
      setRerunStatus((prev) => ({
        ...prev,
        [`${vars.repoUrl}:${vars.runId}`]: resolveRerunErrorFeedback(err),
      }))
    },
  })

  const detail = detailQuery.data

  const hasDepsSection = Boolean(depsSummary && (depsSummary.outdated.length > 0 || depsSummary.ecosystems.length > 0))
  const hasInternalDeps =
    repo.requiredDeps.length > 0 ||
    repo.optionalDeps.length > 0 ||
    repo.usedBy.length > 0 ||
    repo.optionalUsedBy.length > 0
  const hasRightColumn =
    watchers.length > 0 || hasDepsSection || hasInternalDeps || Boolean(repo.publishedMcp) || Boolean(repo.agentSetup)

  const driftedWatchers = watchers.filter(
    (w) => w.status === 'drifted' || w.status === 'overdue' || w.status === 'error',
  ).length
  const activeAgentRuns = runs.filter(
    (r) => r.status === 'starting' || r.status === 'running' || r.status === 'waiting',
  ).length

  const visibleOutdatedDeps =
    depsSummary && !showAllDeps ? depsSummary.outdated.slice(0, 25) : (depsSummary?.outdated ?? [])

  return (
    <main className="mx-auto max-w-[1600px] space-y-4 px-4 py-4 sm:px-6">
      {/* Header & Action Bar */}
      <section className="overflow-hidden rounded-xl border border-white/8 bg-[#111622]">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/8 bg-[#0e131e] px-4 py-2.5 text-xs">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/5 px-2.5 py-1 font-medium text-slate-200 transition hover:border-white/20 hover:bg-white/10 hover:text-white"
              title="Back (Esc)"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              {backLabel}
            </button>

            {(prevRepoKey || nextRepoKey) && (
              <div className="inline-flex items-center rounded-lg border border-white/8 bg-[#111622]">
                <button
                  type="button"
                  disabled={!prevRepoKey}
                  onClick={() => prevRepoKey && onSelectRepo(prevRepoKey)}
                  className="rounded-l-lg p-1 text-slate-400 hover:bg-white/8 hover:text-white disabled:opacity-30"
                  title={prevRepoKey ? `Previous: ${prevRepoKey}` : 'First repo'}
                >
                  <ChevronLeft className="h-3.5 w-3.5" />
                </button>
                {positionLabel && (
                  <span className="border-x border-white/8 px-2 font-mono text-[10px] text-slate-400">
                    {positionLabel}
                  </span>
                )}
                <button
                  type="button"
                  disabled={!nextRepoKey}
                  onClick={() => nextRepoKey && onSelectRepo(nextRepoKey)}
                  className="rounded-r-lg p-1 text-slate-400 hover:bg-white/8 hover:text-white disabled:opacity-30"
                  title={nextRepoKey ? `Next: ${nextRepoKey}` : 'Last repo'}
                >
                  <ChevronRight className="h-3.5 w-3.5" />
                </button>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <a
              href={repo.url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/5 px-2.5 py-1 font-medium text-slate-200 hover:border-white/20 hover:bg-white/10"
            >
              <ExternalLink className="h-3.5 w-3.5" />
              {forgeLabel(repo.forge)}
            </a>
            {repo.forge === 'github' && (
              <a
                href={`${repo.url}/actions`}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/5 px-2.5 py-1 font-medium text-slate-200 hover:border-white/20 hover:bg-white/10"
              >
                Actions
              </a>
            )}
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
              className="inline-flex items-center gap-1 rounded-lg border border-white/10 px-2.5 py-1 text-[11px] text-slate-300 hover:border-white/20 hover:text-white disabled:opacity-50"
            >
              <RefreshCw className={cn('h-3 w-3', detailQuery.isFetching && 'animate-spin')} />
              Refresh
            </button>
          </div>
        </div>

        {/* Identity & Summary Strip */}
        <div className="px-4 py-3.5">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="text-lg font-bold tracking-tight text-white">{repo.key}</h1>
                <TechBadge tech={repo.tech} />
                {hasForgeData(repo) ? <CiStatusBadge state={repo.ciState} /> : <NoForgeDataBadge />}
                {repo.isArchived && (
                  <span className="rounded border border-amber-500/30 bg-amber-500/15 px-1.5 py-0.5 font-mono text-[10px] text-amber-300">
                    archived
                  </span>
                )}
                {repo.isHidden && (
                  <span className="rounded border border-white/15 bg-white/8 px-1.5 py-0.5 font-mono text-[10px] text-slate-300">
                    hidden
                  </span>
                )}
                <span className="font-mono text-xs text-slate-400">{repo.fullName}</span>
              </div>
              {repo.description && <p className="mt-1 max-w-3xl text-xs text-slate-300">{repo.description}</p>}
              {(repo.stacks.length > 0 || repo.topics.length > 0) && (
                <div className="mt-2 flex flex-wrap items-center gap-1.5">
                  {repo.stacks.map((s) => (
                    <StackBadge key={s} stack={s} />
                  ))}
                  {repo.topics.slice(0, 10).map((t) => (
                    <span key={t} className="rounded bg-white/5 px-1.5 py-0.5 text-[10px] text-slate-400">
                      #{t}
                    </span>
                  ))}
                </div>
              )}
            </div>

            {/* Compact KPI / Workspace pills */}
            <div className="flex flex-wrap items-center gap-2 text-[11px]">
              {!isServerMirror && repo.local && (
                <div
                  className="flex items-center gap-2 rounded-lg border border-white/8 bg-[#0b0e14] px-2.5 py-1.5 font-mono"
                  title={repo.local.localPath}
                >
                  <FolderGit2 className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                  <span className="text-sky-300">{repo.local.branch}</span>
                  {repo.local.statusError && (
                    <span
                      className="rounded bg-rose-500/20 px-1.5 py-0.2 text-[10px] text-rose-300"
                      title={repo.local.statusError}
                    >
                      git status failed
                    </span>
                  )}
                  {(repo.local.dirtyCount ?? 0) > 0 && (
                    <span className="rounded bg-amber-500/20 px-1.5 py-0.2 text-[10px] text-amber-300">
                      {repo.local.dirtyCount} dirty
                    </span>
                  )}
                  {repo.local.upstreamGone && <UpstreamGoneBadge ahead={repo.local.ahead} />}
                  {repo.local.ahead > 0 && (
                    <span className="rounded bg-emerald-500/15 px-1.5 py-0.2 text-[10px] text-emerald-300">
                      ↑{repo.local.ahead}
                    </span>
                  )}
                  {repo.local.behind > 0 && (
                    <span className="rounded bg-rose-500/15 px-1.5 py-0.2 text-[10px] text-rose-300">
                      ↓{repo.local.behind}
                    </span>
                  )}
                  <span className="hidden max-w-[200px] truncate text-[10px] text-slate-500 xl:inline">
                    {repo.local.localPath}
                  </span>
                </div>
              )}

              {repo.latestRelease && (
                <div className="flex items-center gap-1.5 rounded-lg border border-white/8 bg-[#0b0e14] px-2.5 py-1.5 font-mono">
                  <Tag className="h-3 w-3 text-sky-400" />
                  <span className="text-sky-300">{repo.latestRelease.tagName}</span>
                  {(detail?.unreleasedTotal ?? repo.unreleasedCommits ?? 0) > 0 && (
                    <span className="rounded bg-amber-500/15 px-1.5 py-0.2 text-[10px] text-amber-300">
                      +{detail?.unreleasedTotal ?? repo.unreleasedCommits} unreleased
                    </span>
                  )}
                </div>
              )}

              {repo.openPrCount > 0 && (
                <div className="flex items-center gap-1 rounded-lg border border-violet-500/25 bg-violet-500/10 px-2.5 py-1.5 font-mono text-violet-200">
                  <GitPullRequest className="h-3 w-3" />
                  {repo.openPrCount} PR{repo.openPrCount === 1 ? '' : 's'}
                </div>
              )}

              {repo.openIssueCount > 0 && (
                <div className="flex items-center gap-1 rounded-lg border border-cyan-500/25 bg-cyan-500/10 px-2.5 py-1.5 font-mono text-cyan-200">
                  <CircleDot className="h-3 w-3" />
                  {repo.openIssueCount} issue{repo.openIssueCount === 1 ? '' : 's'}
                </div>
              )}

              {depsSummary && depsSummary.outdatedCount > 0 && (
                <div className="flex items-center gap-1 rounded-lg border border-amber-500/25 bg-amber-500/10 px-2.5 py-1.5 font-mono text-amber-200">
                  <Package className="h-3 w-3" />
                  {depsSummary.outdatedCount} outdated
                </div>
              )}

              {watchers.length > 0 && (
                <div
                  className={cn(
                    'flex items-center gap-1 rounded-lg border px-2.5 py-1.5 font-mono',
                    driftedWatchers > 0
                      ? 'border-amber-500/30 bg-amber-500/12 text-amber-200'
                      : 'border-white/8 bg-[#0b0e14] text-slate-300',
                  )}
                >
                  <Radar className="h-3 w-3" />
                  {driftedWatchers > 0
                    ? `${driftedWatchers}/${watchers.length} watchers`
                    : `${watchers.length} watcher${watchers.length === 1 ? '' : 's'}`}
                </div>
              )}

              {runs.length > 0 && (
                <div
                  className={cn(
                    'flex items-center gap-1 rounded-lg border px-2.5 py-1.5 font-mono',
                    activeAgentRuns > 0
                      ? 'border-fuchsia-500/35 bg-fuchsia-500/15 text-fuchsia-200'
                      : 'border-white/8 bg-[#0b0e14] text-slate-300',
                  )}
                >
                  <Bot className="h-3 w-3" />
                  {activeAgentRuns > 0 ? `${activeAgentRuns} active` : `${runs.length} runs`}
                </div>
              )}
            </div>
          </div>
        </div>
      </section>

      {/* Per-Repo Activity Timeline */}
      <RepoActivityTimeline
        repo={repo}
        detail={detail}
        runs={runs}
        activitySnapshot={activitySnapshot}
        isActivityLoading={isActivityLoading}
        isServerMirror={isServerMirror}
        mirrorKnown={mirrorKnown}
        onOpenRun={onOpenRun}
      />

      {/* Main 2-Column Content Grid */}
      <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-12">
        {/* Left Column: Forge Activity, CI, PRs, Issues, Unreleased Commits, Releases, Agent Runs */}
        <div className={cn('space-y-4 text-xs', hasRightColumn ? 'lg:col-span-7' : 'lg:col-span-12')}>
          {/* Open PRs & Issues (side-by-side when both exist) */}
          {(repo.openPrs.length > 0 || repo.openIssues.length > 0) && (
            <div
              className={cn(
                'grid grid-cols-1 gap-4',
                repo.openPrs.length > 0 && repo.openIssues.length > 0 && 'xl:grid-cols-2',
              )}
            >
              {repo.openPrs.length > 0 && (
                <section className="overflow-hidden rounded-xl border border-white/8 bg-[#111622]">
                  <div className="flex items-center justify-between border-b border-white/8 px-3.5 py-2.5">
                    <h3 className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-violet-300">
                      <GitPullRequest className="h-3.5 w-3.5" />
                      Open Pull Requests ({repo.openPrCount})
                    </h3>
                  </div>
                  <div className="divide-y divide-white/6">
                    {repo.openPrs.map((pr) => (
                      <a
                        key={pr.number}
                        href={pr.url}
                        target="_blank"
                        rel="noreferrer"
                        className="flex items-center justify-between gap-2 px-3.5 py-2 hover:bg-white/[0.03]"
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

              {repo.openIssues.length > 0 && (
                <section className="overflow-hidden rounded-xl border border-white/8 bg-[#111622]">
                  <div className="flex items-center justify-between border-b border-white/8 px-3.5 py-2.5">
                    <h3 className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-cyan-300">
                      <CircleDot className="h-3.5 w-3.5" />
                      Open Issues ({repo.openIssueCount})
                    </h3>
                  </div>
                  <div className="divide-y divide-white/6">
                    {repo.openIssues.map((iss) => (
                      <a
                        key={iss.number}
                        href={iss.url}
                        target="_blank"
                        rel="noreferrer"
                        className="block px-3.5 py-2 hover:bg-white/[0.03]"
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
            </div>
          )}

          {/* Recent Agent Runs for this repo */}
          {runs.length > 0 && (
            <section className="overflow-hidden rounded-xl border border-white/8 bg-[#111622]">
              <div className="flex items-center justify-between border-b border-white/8 px-3.5 py-2.5">
                <h3 className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-fuchsia-300">
                  <Bot className="h-3.5 w-3.5" />
                  Agent Runs ({runs.length})
                </h3>
              </div>
              <div className="divide-y divide-white/6">
                {runs.slice(0, 8).map((run) => (
                  <button
                    key={run.id}
                    type="button"
                    onClick={() => onOpenRun(run.id)}
                    className="flex w-full items-center justify-between gap-2 px-3.5 py-2 text-left hover:bg-white/[0.03]"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <RunStatusBadge status={run.status} />
                        <span className="truncate font-medium text-slate-200">{run.title}</span>
                      </div>
                      <div className="mt-0.5 truncate font-mono text-[10px] text-slate-500">
                        {run.runnerLabel}
                        {run.t3EnvironmentLabel ? ` (${run.t3EnvironmentLabel})` : ''} ·{' '}
                        {formatRelativeTime(run.updatedAt || run.createdAt)}
                        {run.lastMessagePreview ? ` · ${run.lastMessagePreview}` : ''}
                      </div>
                    </div>
                    <span className="shrink-0 font-mono text-[10px] text-violet-300">Open →</span>
                  </button>
                ))}
              </div>
            </section>
          )}

          {/* Lazy-loaded Forge REST detail */}
          {detailQuery.isLoading ? (
            <div className="flex items-center justify-center gap-2 rounded-xl border border-white/8 bg-[#111622] py-10 text-slate-400">
              <Loader2 className="h-4 w-4 animate-spin text-sky-400" />
              Loading workflow runs & unreleased commits...
            </div>
          ) : detailQuery.error ? (
            <div className="flex items-center gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-rose-200">
              <AlertTriangle className="h-4 w-4 shrink-0 text-rose-400" />
              <span>
                Failed to load forge detail:{' '}
                {detailQuery.error instanceof Error ? detailQuery.error.message : String(detailQuery.error)}
              </span>
            </div>
          ) : detail ? (
            <>
              {/* Recent Workflow Runs */}
              <section className="overflow-hidden rounded-xl border border-white/8 bg-[#111622]">
                <div className="flex items-center justify-between border-b border-white/8 px-3.5 py-2.5">
                  <h3 className="text-[11px] font-semibold uppercase tracking-wider text-slate-300">
                    Recent Workflow Runs{!detail.errors.workflowRuns && ` (${detail.workflowRuns.length})`}
                  </h3>
                </div>
                {detail.errors.workflowRuns ? (
                  <DetailError error={detail.errors.workflowRuns} />
                ) : detail.workflowRuns.length === 0 ? (
                  <p className="px-3.5 py-4 text-slate-500">No recent workflow runs.</p>
                ) : (
                  <div className="divide-y divide-white/6">
                    {detail.workflowRuns.map((run) => {
                      const isFail = run.conclusion === 'failure' || run.conclusion === 'timed_out'
                      const statusMsg = rerunStatus[`${repo.url}:${run.id}`]
                      return (
                        <div
                          key={run.id}
                          className="flex items-center justify-between gap-2 px-3.5 py-2 hover:bg-white/[0.03]"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <WorkflowConclusionBadge status={run.status} conclusion={run.conclusion} />
                              <a
                                href={run.url}
                                target="_blank"
                                rel="noreferrer"
                                className="truncate font-medium text-slate-200 hover:text-sky-300"
                              >
                                {run.name}
                              </a>
                              <span className="font-mono text-[10px] text-slate-500">#{run.runNumber}</span>
                              {run.displayTitle && run.displayTitle !== run.name && (
                                <span className="hidden truncate text-[11px] text-slate-400 sm:inline">
                                  · {run.displayTitle}
                                </span>
                              )}
                            </div>
                            <div className="mt-0.5 truncate font-mono text-[10px] text-slate-500">
                              {run.headBranch} · {run.event} · {formatRelativeTime(run.updatedAt)}
                            </div>
                          </div>
                          {(statusMsg || isFail) && (
                            <div className="flex shrink-0 items-center gap-2">
                              {statusMsg && (
                                <span
                                  className={cn(
                                    'rounded px-2 py-0.5 text-[10px]',
                                    statusMsg.ok ? 'bg-sky-500/15 text-sky-300' : 'bg-rose-500/15 text-rose-300',
                                  )}
                                >
                                  {statusMsg.message}
                                </span>
                              )}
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
                                  className="inline-flex shrink-0 items-center gap-1 rounded border border-rose-500/35 bg-rose-500/15 px-2 py-0.5 text-[10px] font-medium text-rose-200 hover:bg-rose-500/25 disabled:opacity-50"
                                >
                                  <Play className="h-2.5 w-2.5" />
                                  Re-run
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )}
              </section>

              {repo.latestRelease && detail.errors.unreleased && (
                <section className="rounded-xl border border-white/8 bg-[#111622]">
                  <DetailError what={`Commits since ${repo.latestRelease.tagName}`} error={detail.errors.unreleased} />
                </section>
              )}

              {/* Unreleased commits since latest release */}
              {repo.latestRelease && detail.unreleasedCommits.length > 0 && (
                <section className="overflow-hidden rounded-xl border border-white/8 bg-[#111622]">
                  <div className="flex items-center justify-between border-b border-white/8 px-3.5 py-2.5">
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
                  <div className="divide-y divide-white/6">
                    {detail.unreleasedCommits.slice(0, 20).map((c) => (
                      <a
                        key={c.oid}
                        href={c.url}
                        target="_blank"
                        rel="noreferrer"
                        className="flex items-baseline justify-between gap-2 px-3.5 py-1.5 hover:bg-white/[0.03]"
                      >
                        <div className="min-w-0 flex-1 truncate">
                          <span className="mr-2 font-mono text-[10px] text-amber-300/80">{c.shortOid}</span>
                          <span className="text-slate-200">{c.headline}</span>
                        </div>
                        <span className="shrink-0 font-mono text-[10px] text-slate-500">
                          {c.author ? `${c.author} · ` : ''}
                          {formatRelativeTime(c.committedDate)}
                        </span>
                      </a>
                    ))}
                  </div>
                </section>
              )}

              {/* Recent Releases */}
              {detail.errors.releases && (
                <section className="rounded-xl border border-white/8 bg-[#111622]">
                  <DetailError what="Recent releases" error={detail.errors.releases} />
                </section>
              )}
              {detail.recentReleases.length > 0 && (
                <section className="overflow-hidden rounded-xl border border-white/8 bg-[#111622]">
                  <div className="flex items-center justify-between border-b border-white/8 px-3.5 py-2.5">
                    <h3 className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-sky-300">
                      <Tag className="h-3.5 w-3.5" />
                      Recent Releases ({detail.recentReleases.length})
                    </h3>
                  </div>
                  <div className="divide-y divide-white/6">
                    {detail.recentReleases.map((rel) => (
                      <a
                        key={rel.tagName}
                        href={rel.url}
                        target="_blank"
                        rel="noreferrer"
                        className="flex items-center justify-between gap-2 px-3.5 py-2 hover:bg-white/[0.03]"
                      >
                        <div className="min-w-0 truncate">
                          <span className="font-mono font-medium text-sky-300">{rel.tagName}</span>
                          {rel.name && rel.name !== rel.tagName && (
                            <span className="ml-2 text-slate-400">{rel.name}</span>
                          )}
                        </div>
                        <span className="shrink-0 font-mono text-[10px] text-slate-500">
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

        {/* Right Column: Watchers, Direct Deps, Internal Dep Graph, Published MCP, Agent Setup */}
        {hasRightColumn && (
          <div className="space-y-4 text-xs lg:col-span-5">
            {/* Specs & Upstream Watchers */}
            {watchers.length > 0 && (
              <section className="overflow-hidden rounded-xl border border-white/8 bg-[#111622]">
                <div className="flex items-center justify-between border-b border-white/8 px-3.5 py-2.5">
                  <h3 className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-sky-300">
                    <Radar className="h-3.5 w-3.5" />
                    Specs & Watchers ({watchers.length})
                  </h3>
                </div>
                <div className="divide-y divide-white/6">
                  {watchers.map((w) => (
                    <div key={w.id} className="flex items-start justify-between gap-2 px-3.5 py-2">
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
                                `${run.repoKey}::${run.watcherId}`.toLowerCase() === w.id.toLowerCase()),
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

            {/* Outdated Direct Dependencies */}
            {hasDepsSection && depsSummary && (
              <section className="overflow-hidden rounded-xl border border-white/8 bg-[#111622]">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/8 px-3.5 py-2.5">
                  <h3 className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-amber-300">
                    <Package className="h-3.5 w-3.5" />
                    Outdated Direct Deps ({depsSummary.outdatedCount}/{depsSummary.totalDirect}
                    {depsSummary.unchecked.length > 0 && `, ${depsSummary.unchecked.length} not checked`})
                  </h3>
                  {!isServerMirror && (
                    <div className="flex flex-wrap items-center gap-1">
                      {depsSummary.ecosystems.map((eco) => {
                        const tool = DEP_TOOLS[eco].tool
                        const isUpdating =
                          depUpdateMutation.isPending &&
                          depUpdateMutation.variables?.ecosystem === eco &&
                          !depUpdateMutation.variables?.packageName
                        return (
                          <div key={eco} className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              disabled={dryRunMutation.isPending || depUpdateMutation.isPending}
                              onClick={() => dryRunMutation.mutate({ repoKey: repo.key, ecosystem: eco })}
                              className="inline-flex items-center gap-1 rounded border border-white/10 bg-white/5 px-1.5 py-0.5 font-mono text-[10px] text-slate-300 hover:border-sky-500/40 hover:text-sky-200 disabled:opacity-50"
                            >
                              {dryRunMutation.isPending && dryRunMutation.variables?.ecosystem === eco ? (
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
                    className={cn(
                      'border-b border-white/8 p-3',
                      depUpdateResult.ok ? 'bg-emerald-500/[0.06]' : 'bg-rose-500/[0.08]',
                    )}
                  >
                    <div className="mb-1 flex items-center justify-between gap-2 font-mono text-[10px]">
                      <span
                        className={cn(
                          'flex items-center gap-1 font-semibold',
                          depUpdateResult.ok ? 'text-emerald-300' : 'text-rose-300',
                        )}
                      >
                        {depUpdateResult.ok ? <CheckCircle2 className="h-3 w-3" /> : <XCircle className="h-3 w-3" />}${' '}
                        {depUpdateResult.cmd} ({depUpdateResult.durationMs}ms)
                      </span>
                      <button
                        type="button"
                        onClick={() => setDepUpdateResult(null)}
                        className="text-slate-400 hover:text-white"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </div>
                    <pre className="max-h-56 overflow-auto font-mono text-[10px] text-slate-300">
                      {depUpdateResult.output || '(completed with no output)'}
                    </pre>
                  </div>
                )}

                {dryRunResult && (
                  <div className="border-b border-white/8 bg-[#0b0e14] p-3">
                    <div className="mb-1 flex items-center justify-between font-mono text-[10px] text-slate-400">
                      <span>
                        $ {dryRunResult.cmd} ({dryRunResult.durationMs}ms ·{' '}
                        {dryRunResult.ok ? 'ok' : `exit ${dryRunResult.exitCode}`})
                      </span>
                      <button
                        type="button"
                        onClick={() => setDryRunResult(null)}
                        className="text-slate-400 hover:text-white"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </div>
                    <pre className="max-h-56 overflow-auto font-mono text-[10px] text-slate-300">
                      {dryRunResult.output || '(no changes proposed by solver)'}
                    </pre>
                  </div>
                )}

                {depsSummary.outdated.length === 0 ? (
                  <p className="px-3.5 py-3 text-[11px] text-emerald-400/80">
                    {depsSummary.unchecked.length > 0
                      ? `No outdated packages among checked deps (${depsSummary.unchecked.length} unchecked).`
                      : 'All locked direct dependencies are current.'}
                  </p>
                ) : (
                  <>
                    <div className="divide-y divide-white/6">
                      {visibleOutdatedDeps.map((d) => {
                        const canBump = canRaiseLimit(d)
                        const isUpdatingThis =
                          depUpdateMutation.isPending &&
                          depUpdateMutation.variables?.packageName === d.name &&
                          depUpdateMutation.variables?.ecosystem === d.ecosystem
                        return (
                          <div
                            key={`${d.ecosystem}:${d.name}`}
                            className="flex items-center justify-between gap-2 px-3.5 py-1.5"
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
                                  className={cn(
                                    'rounded p-1 transition disabled:opacity-50',
                                    canBump
                                      ? 'text-amber-300 hover:bg-amber-500/20'
                                      : 'text-emerald-300 hover:bg-emerald-500/20',
                                  )}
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
                    {depsSummary.outdated.length > 25 && (
                      <button
                        type="button"
                        onClick={() => setShowAllDeps((v) => !v)}
                        className="flex w-full items-center justify-center gap-1 border-t border-white/6 py-1.5 font-mono text-[10px] text-slate-400 hover:bg-white/[0.03] hover:text-sky-300"
                      >
                        <ChevronDown className={cn('h-3 w-3 transition', showAllDeps && 'rotate-180')} />
                        {showAllDeps ? 'Show fewer' : `Show all ${depsSummary.outdated.length} outdated deps`}
                      </button>
                    )}
                  </>
                )}
              </section>
            )}

            {/* Internal Dependencies */}
            {hasInternalDeps && (
              <section className="space-y-2.5 rounded-xl border border-white/8 bg-[#111622] p-3.5">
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
                    {repo.optionalDeps.length > 0 && <div>Optional deps: {repo.optionalDeps.join(', ')}</div>}
                    {repo.optionalUsedBy.length > 0 && <div>Optional users: {repo.optionalUsedBy.join(', ')}</div>}
                  </div>
                )}
              </section>
            )}

            {/* Published MCP */}
            {repo.publishedMcp && (
              <div className="rounded-xl border border-white/8 bg-[#111622] p-3.5">
                <PublishedMcpSection server={repo.publishedMcp} />
              </div>
            )}

            {/* Agent Setup */}
            {repo.agentSetup && (
              <div className="rounded-xl border border-white/8 bg-[#111622] p-3.5">
                <AgentSetupSection key={repo.key} repoKey={repo.key} setup={repo.agentSetup} />
              </div>
            )}
          </div>
        )}
      </div>
    </main>
  )
}
