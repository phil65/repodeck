import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Activity,
  AlertTriangle,
  Bot,
  ChevronDown,
  ChevronRight,
  CircleDot,
  Clock,
  ExternalLink,
  FlaskConical,
  FolderGit2,
  GitBranch,
  GitCommitHorizontal,
  GitPullRequest,
  Globe,
  GripHorizontal,
  Loader2,
  MessageSquare,
  Play,
  RefreshCw,
  SkipForward,
  Sparkles,
  Star,
  Tag,
  X,
} from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { getActivitySnapshot, getLocalActivity } from '../functions/dashboard'
import {
  DAY_MS,
  HOUR_MS,
  OTHER_LANE,
  RANGE_MS,
  buildLanes,
  clampPanelHeight,
  filterItemsInWindow,
  formatDuration,
  runningNow,
  toEntries,
} from '../lib/timeline'
import { cn, formatRelativeTime } from '../lib/utils'
import { TimelineLanes, TimelineOverview, kindLabel, markColor, scrollChildIntoView } from './ActivityTimeline'
import { TechBadge } from './StatusBadges'
import type { TimeWindow } from '../lib/timeline'
import type {
  ActivityEventKind,
  ActivityItem,
  ActivitySnapshot,
  LocalWorktreeInfo,
  RepoRecord,
} from '../lib/types'

interface ActivityTimelineViewProps {
  repos: RepoRecord[]
  allRepos: RepoRecord[]
  snapshot: ActivitySnapshot | undefined
  isLoading: boolean
  isServerMirror: boolean
  /** False until the dashboard snapshot says whether this is a mirror */
  mirrorKnown: boolean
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
  session: {
    label: 'Claude Sessions',
    icon: <Sparkles className="h-3.5 w-3.5" />,
    chipTone: 'border-orange-500/40 bg-orange-500/15 text-orange-200',
  },
  eval: {
    label: 'Evals',
    icon: <FlaskConical className="h-3.5 w-3.5" />,
    chipTone: 'border-teal-500/40 bg-teal-500/15 text-teal-200',
  },
  worktree: {
    label: 'Worktrees',
    icon: <FolderGit2 className="h-3.5 w-3.5" />,
    chipTone: 'border-slate-500/40 bg-slate-500/15 text-slate-200',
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
  'session',
  'eval',
  'worktree',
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
    case 'session':
      return 'bg-orange-500/15 text-orange-300 ring-orange-500/25'
    case 'eval':
      return tone === 'danger'
        ? 'bg-rose-500/18 text-rose-300 ring-rose-500/30'
        : 'bg-teal-500/15 text-teal-300 ring-teal-500/25'
    case 'worktree':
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

// ---------------------------------------------------------------------------------------------
// One list row; also the details popover of a timeline mark

function ActivityRow({
  item,
  matchedRepo,
  highlighted,
  onHover,
  onSelectRepo,
  onOpenRun,
}: {
  item: ActivityItem
  matchedRepo: RepoRecord | undefined
  highlighted?: boolean
  onHover?: (item: ActivityItem | null) => void
  onSelectRepo: (repoKey: string) => void
  onOpenRun: (runId: string) => void
}) {
  const [isExpanded, setExpanded] = useState(false)
  const commits = item.commits ?? []
  const visibleCommits = isExpanded ? commits : commits.slice(0, 3)
  const start = item.startTimestamp ? Date.parse(item.startTimestamp) : null
  const end = item.endTimestamp ? Date.parse(item.endTimestamp) : null
  const running = item.status === 'running' || item.status === 'queued'

  return (
    <div
      data-row-id={item.id}
      onPointerEnter={() => onHover?.(item)}
      onPointerLeave={() => onHover?.(null)}
      className={cn(
        'flex items-start gap-3 px-3 py-2 transition-colors hover:bg-white/[0.025]',
        highlighted && 'bg-sky-500/[0.08] shadow-[inset_2px_0_0_rgba(56,189,248,0.8)]',
      )}
    >
      <div
        className={cn(
          'mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-lg ring-1',
          iconBoxClass(item.kind, item.tone),
        )}
      >
        {KIND_META[item.kind].icon}
      </div>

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
          ) : item.source === 'local' ? (
            <span className="font-mono font-medium text-slate-300">{item.repoFullName}</span>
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
          {item.worktree && item.repoKey && (
            <span className="inline-flex max-w-[200px] items-center gap-1 truncate rounded bg-emerald-500/10 px-1.5 py-0.2 font-mono text-[10px] text-emerald-300/80">
              <FolderGit2 className="h-2.5 w-2.5" />
              {item.worktree}
            </span>
          )}

          {matchedRepo && <TechBadge tech={matchedRepo.tech} compact />}
        </div>

        <div className="mt-0.5 flex items-baseline gap-2">
          {item.url ? (
            <a
              href={item.url}
              target="_blank"
              rel="noreferrer"
              className="truncate text-[13px] font-medium text-slate-100 hover:text-sky-300"
            >
              {item.title}
            </a>
          ) : (
            <span className="truncate text-[13px] font-medium text-slate-100">{item.title}</span>
          )}
        </div>

        {item.subtitle && (
          <p className="mt-0.5 line-clamp-2 text-[11px] text-slate-400">{item.subtitle}</p>
        )}

        {commits.length > 1 && (
          <div className="mt-1 space-y-0.5 rounded-lg border border-white/6 bg-[#0b0e14]/70 px-2.5 py-1">
            {visibleCommits.map((c) => (
              <a
                key={c.sha}
                href={c.url}
                target="_blank"
                rel="noreferrer"
                className="flex items-baseline gap-2 text-[11px] hover:text-sky-300"
              >
                <span className="shrink-0 font-mono text-[10px] text-sky-400/80">{c.sha}</span>
                <span className="truncate text-slate-300">{c.message}</span>
              </a>
            ))}
            {commits.length > 3 && (
              <button
                type="button"
                onClick={() => setExpanded((v) => !v)}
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

        <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[10px] text-slate-500">
          <span>by {item.actor}</span>
          {start !== null && !Number.isNaN(start) && (
            <>
              <span>·</span>
              <span className={cn(running && 'text-amber-300')}>
                {running ? 'running ' : ''}
                {formatDuration((running ? Date.now() : (end ?? start)) - start)}
              </span>
            </>
          )}
          {item.source === 'github_events' && (
            <>
              <span>·</span>
              <span>github events</span>
            </>
          )}
        </div>
      </div>

      <div className="flex shrink-0 flex-col items-end gap-1">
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
}

// ---------------------------------------------------------------------------------------------

const PRESETS: Array<{ label: string; span: number }> = [
  { label: '1h', span: HOUR_MS },
  { label: '6h', span: 6 * HOUR_MS },
  { label: '24h', span: DAY_MS },
  { label: '3d', span: 3 * DAY_MS },
  { label: '7d', span: RANGE_MS },
]
const DEFAULT_SPAN = DAY_MS
const HEIGHT_KEY = 'repodeck.activity.timelineHeight'
const COLLAPSED_KEY = 'repodeck.activity.listCollapsed'

/** Room right of "now" while following, so running bars' ends stay visible */
function padFor(span: number): number {
  return Math.max(30_000, span * 0.025)
}

function followWindow(span: number, now: number): TimeWindow {
  const end = now + padFor(span)
  return { start: end - span, end }
}

export function ActivityTimelineView({
  repos,
  allRepos,
  snapshot,
  isLoading,
  isServerMirror,
  mirrorKnown,
  showBots,
  onToggleBots,
  onSelectRepo,
  onOpenRun,
}: ActivityTimelineViewProps) {
  const queryClient = useQueryClient()
  const [selectedKind, setSelectedKind] = useState<ActivityEventKind | 'all'>('all')
  const [includeExternal, setIncludeExternal] = useState(false)
  const [isRefreshing, setIsRefreshing] = useState(false)
  const [visibleLimit, setVisibleLimit] = useState(80)

  // Time
  const [now, setNow] = useState(() => Date.now())
  const [following, setFollowing] = useState(true)
  const [win, setWin] = useState<TimeWindow>(() => followWindow(DEFAULT_SPAN, Date.now()))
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

  // Linking state
  const [hovered, setHovered] = useState<{ id: string; from: 'timeline' | 'list' } | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  /** Scroll requests: `seq` makes a repeated request for the same item count again */
  const [focus, setFocus] = useState<{ id: string; seq: number } | null>(null)
  const [reveal, setReveal] = useState<{ id: string; seq: number } | null>(null)
  const seq = useRef(0)
  const [popover, setPopover] = useState<{ item: ActivityItem; x: number; y: number } | null>(null)
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())

  // Layout
  const rootRef = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const [rootTop, setRootTop] = useState(64)
  const [rootWidth, setRootWidth] = useState(1200)
  const [tlHeight, setTlHeight] = useState<number | null>(null)
  const [listCollapsed, setListCollapsed] = useState(false)
  useLayoutEffect(() => {
    const saved = Number(localStorage.getItem(HEIGHT_KEY))
    if (saved > 0) setTlHeight(saved)
    setListCollapsed(localStorage.getItem(COLLAPSED_KEY) === '1')
    const el = rootRef.current
    if (!el) return
    // The sticky header wraps on narrow screens: the view fills the rest of the viewport
    const measure = () => {
      setRootWidth(el.clientWidth)
      setRootTop((document.querySelector('header')?.getBoundingClientRect().height ?? 52) + 12)
    }
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    measure()
    return () => ro.disconnect()
  }, [])
  const labelWidth = rootWidth < 720 ? 104 : rootWidth < 1100 ? 140 : 176

  // Room for timeline + list below the panel's top (minus the handle): a saved height from a
  // taller window must not crush the list
  const [panelRoom, setPanelRoom] = useState<number | null>(null)
  useLayoutEffect(() => {
    const root = rootRef.current?.getBoundingClientRect()
    const panel = panelRef.current?.getBoundingClientRect()
    if (!root || !panel) return
    const room = Math.round(root.bottom - panel.top - 20)
    if (panelRoom === null || Math.abs(room - panelRoom) > 1) setPanelRoom(room)
  })
  const panelHeight =
    tlHeight === null ? null : panelRoom === null ? tlHeight : clampPanelHeight(tlHeight, panelRoom)

  // Local sources (sessions, worktrees, evals): local instance only
  const localQuery = useQuery({
    queryKey: ['activity-local'],
    queryFn: () => getLocalActivity(),
    enabled: mirrorKnown && !isServerMirror,
    refetchInterval: following ? 20_000 : 60_000,
    staleTime: 10_000,
  })
  const local = mirrorKnown && !isServerMirror ? localQuery.data : undefined

  const filteredRepoKeySet = useMemo(() => new Set(repos.map((r) => r.key)), [repos])
  const allRepoByKey = useMemo(() => new Map(allRepos.map((r) => [r.key, r])), [allRepos])

  const allEvents = useMemo(() => {
    const list = [...(snapshot?.events ?? []), ...(local?.items ?? [])]
    list.sort((a, b) => b.timestamp.localeCompare(a.timestamp))
    return list
  }, [snapshot?.events, local?.items])

  const scopedEvents = useMemo(() => {
    return allEvents.filter((ev) => {
      // Bot filter applies to PRs/issues/commits/comments/branches, never CI runs
      if (!showBots && ev.isBot && ev.kind !== 'ci') return false
      if (ev.repoKey && filteredRepoKeySet.has(ev.repoKey)) return true
      // Local sessions outside every repo: the "other" lane
      if (!ev.repoKey && ev.source === 'local') return true
      return includeExternal && !ev.repoKey
    })
  }, [allEvents, filteredRepoKeySet, includeExternal, showBots])

  const externalCount = useMemo(
    () =>
      allEvents.filter(
        (ev) => !ev.repoKey && ev.source !== 'local' && (showBots || !ev.isBot || ev.kind === 'ci'),
      ).length,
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

  const visibleEvents = useMemo(
    () => (selectedKind === 'all' ? scopedEvents : scopedEvents.filter((ev) => ev.kind === selectedKind)),
    [scopedEvents, selectedKind],
  )

  // Timeline data
  const entries = useMemo(() => toEntries(visibleEvents, now), [visibleEvents, now])
  const worktreesByRepo = useMemo(() => {
    const map = new Map<string, LocalWorktreeInfo[]>()
    for (const w of local?.worktrees ?? []) {
      const list = map.get(w.repoKey) ?? []
      list.push(w)
      map.set(w.repoKey, list)
    }
    return map
  }, [local?.worktrees])
  const labelOf = (key: string) => {
    if (key === OTHER_LANE) return 'other'
    if (key.startsWith('ext:')) return key.slice(4)
    return allRepoByKey.get(key)?.name ?? key.split('/').pop() ?? key
  }
  const { lanes, quiet } = useMemo(
    () =>
      buildLanes(entries, win, {
        repoKeys: repos.filter((r) => !r.isArchived).map((r) => r.key),
        expanded,
        defaultBranchOf: (k) => allRepoByKey.get(k)?.defaultBranch ?? null,
        worktreesOf: (k) => worktreesByRepo.get(k) ?? [],
        labelOf,
      }),
    // labelOf only reads allRepoByKey
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [entries, win, repos, expanded, allRepoByKey, worktreesByRepo],
  )
  const running = useMemo(() => runningNow(scopedEvents), [scopedEvents])

  // The list shows what the timeline's window shows
  const windowEvents = useMemo(() => filterItemsInWindow(visibleEvents, win, now), [visibleEvents, win, now])

  const grouped = useMemo(() => {
    const today = new Date(now)
    const order: DayBucket[] = ['Today', 'Yesterday', 'This Week', 'Earlier']
    const map = new Map<DayBucket, ActivityItem[]>()
    for (const b of order) map.set(b, [])
    for (const ev of windowEvents.slice(0, visibleLimit)) {
      map.get(getDayBucket(ev.timestamp, today))!.push(ev)
    }
    return order.map((label) => ({ label, items: map.get(label)! })).filter((g) => g.items.length > 0)
  }, [windowEvents, visibleLimit, now])

  const highlightIds = useMemo(() => {
    const s = new Set<string>()
    if (hovered) s.add(hovered.id)
    if (selectedId) s.add(selectedId)
    return s
  }, [hovered, selectedId])

  // Timeline hover → scroll the list row into view
  useEffect(() => {
    if (hovered?.from !== 'timeline' || listCollapsed) return
    const row = listRef.current?.querySelector(`[data-row-id="${CSS.escape(hovered.id)}"]`)
    scrollChildIntoView(listRef.current, row ?? null)
  }, [hovered, listCollapsed])

  const revealInList = (id: string) => setReveal({ id, seq: ++seq.current })

  // Runs after the commit that applied the new window / filter: the row exists by then, or the
  // list grows to it first and this runs again
  useEffect(() => {
    if (!reveal || listCollapsed) return
    const idx = windowEvents.findIndex((e) => e.id === reveal.id)
    if (idx === -1) return
    if (idx >= visibleLimit) {
      setVisibleLimit(idx + 20)
      return
    }
    const row = listRef.current?.querySelector(`[data-row-id="${CSS.escape(reveal.id)}"]`)
    if (!row) return
    scrollChildIntoView(listRef.current, row, 60)
    setReveal(null)
  }, [reveal, windowEvents, visibleLimit, listCollapsed])

  const focusItem = (item: ActivityItem) => {
    const start = item.startTimestamp ? Date.parse(item.startTimestamp) : Date.parse(item.timestamp)
    const span = win.end - win.start
    const needed = Math.min(RANGE_MS, Math.max(span, (now - start) * 1.2))
    // A kind filter that hides the item would leave nothing to show
    if (selectedKind !== 'all' && selectedKind !== item.kind) setSelectedKind('all')
    setFollowing(true)
    setWin(followWindow(needed, now))
    setSelectedId(item.id)
    setFocus({ id: item.id, seq: ++seq.current })
    revealInList(item.id)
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

  // Popover: Esc / outside click closes
  useEffect(() => {
    if (!popover) return
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setPopover(null)
    const onDown = (e: MouseEvent) => {
      if (!(e.target as Element).closest?.('[data-activity-popover]')) setPopover(null)
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('mousedown', onDown)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('mousedown', onDown)
    }
  }, [popover])

  // Resize handle
  const startResize = (e: React.PointerEvent) => {
    e.preventDefault()
    const panel = panelRef.current
    const root = rootRef.current
    if (!panel || !root) return
    const startY = e.clientY
    const startH = panel.getBoundingClientRect().height
    // Same room as `panelRoom`
    const maxH = root.getBoundingClientRect().bottom - panel.getBoundingClientRect().top - 20
    const target = e.currentTarget as HTMLElement
    target.setPointerCapture(e.pointerId)
    const move = (ev: PointerEvent) => {
      const h = startH + ev.clientY - startY
      if (h > maxH - 70) {
        setListCollapsed(true)
      } else {
        setListCollapsed(false)
        setTlHeight(Math.max(150, Math.round(h)))
      }
    }
    const up = () => {
      target.removeEventListener('pointermove', move)
      target.removeEventListener('pointerup', up)
      target.removeEventListener('pointercancel', up)
      setTlHeight((h) => {
        if (h) localStorage.setItem(HEIGHT_KEY, String(h))
        return h
      })
      setListCollapsed((c) => {
        localStorage.setItem(COLLAPSED_KEY, c ? '1' : '0')
        return c
      })
    }
    target.addEventListener('pointermove', move)
    target.addEventListener('pointerup', up)
    target.addEventListener('pointercancel', up)
  }

  const onHoverFromTimeline = (item: ActivityItem | null) =>
    setHovered(item ? { id: item.id, from: 'timeline' } : null)
  const onHoverFromList = (item: ActivityItem | null) =>
    setHovered(item ? { id: item.id, from: 'list' } : null)

  const span = win.end - win.start

  return (
    <div
      ref={rootRef}
      className="flex flex-col gap-2"
      style={{ height: `calc(100vh - ${rootTop}px)`, minHeight: 520 }}
    >
      {/* Running now */}
      <div className="flex min-h-7 shrink-0 items-center gap-1.5 overflow-x-auto">
        <span className="flex shrink-0 items-center gap-1.5 pr-1 text-[11px] font-semibold text-slate-300">
          <span className={cn('h-2 w-2 rounded-full', running.length ? 'animate-pulse bg-amber-400' : 'bg-slate-600')} />
          Running now
        </span>
        {running.length === 0 && <span className="text-[11px] text-slate-500">nothing</span>}
        {running.map((item) => {
          const start = Date.parse(item.startTimestamp ?? item.timestamp)
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => focusItem(item)}
              onPointerEnter={() => onHoverFromList(item)}
              onPointerLeave={() => onHoverFromList(null)}
              className={cn(
                'inline-flex shrink-0 items-center gap-1.5 rounded-full border border-white/10 bg-[#111622] px-2 py-0.5 text-[11px] text-slate-200 hover:border-sky-500/40 hover:bg-sky-500/10',
                selectedId === item.id && 'border-sky-500/50 bg-sky-500/15',
              )}
              title={item.title}
            >
              <span className={cn('h-1.5 w-1.5 animate-pulse rounded-full', markColor(item))} />
              <span className="font-mono text-slate-300">{labelOf(item.repoKey ?? OTHER_LANE)}</span>
              <span className="text-slate-500">·</span>
              <span className="max-w-[180px] truncate">{kindLabel(item)}</span>
              <span className="font-mono text-[10px] text-slate-400">
                {item.status === 'queued' ? 'queued ' : ''}
                {formatDuration(now - start)}
              </span>
            </button>
          )
        })}
      </div>

      {/* Summary & filter chips */}
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 rounded-xl border border-white/8 bg-[#111622] px-2.5 py-1.5">
        <span className="flex items-center gap-1.5 text-xs font-semibold text-white">
          <Clock className="h-3.5 w-3.5 text-sky-400" />
          Activity
        </span>
        <span className="font-mono text-[11px] text-slate-400">
          {windowEvents.length}/{visibleEvents.length}
        </span>
        {snapshot && (
          <span className="hidden text-[11px] text-slate-500 lg:inline">
            · {snapshot.githubEventsCount} GitHub events · {snapshot.fromCache ? 'cached' : 'live'}{' '}
            {formatRelativeTime(snapshot.generatedAt)}
            {local ? ` · ${local.sessionsScanned} session files` : ''}
          </span>
        )}
        <div className="mx-1 h-4 w-px bg-white/8" />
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
                'inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium transition',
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
        <div className="ml-auto flex items-center gap-1.5">
          {externalCount > 0 && (
            <button
              type="button"
              onClick={() => setIncludeExternal((v) => !v)}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-lg border px-2 py-0.5 text-[11px] font-medium transition',
                includeExternal
                  ? 'border-sky-500/40 bg-sky-500/15 text-sky-200'
                  : 'border-white/10 bg-[#0b0e14] text-slate-400 hover:text-slate-200',
              )}
              title="Include events on upstream / external repos outside your filtered repos"
            >
              <Globe className="h-3.5 w-3.5" />
              External ({externalCount})
            </button>
          )}
          <button
            type="button"
            onClick={onToggleBots}
            className={cn(
              'inline-flex items-center gap-1.5 rounded-lg border px-2 py-0.5 text-[11px] font-medium transition',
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
            className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/35 bg-sky-500/15 px-2 py-0.5 text-[11px] font-medium text-sky-200 transition hover:bg-sky-500/25 disabled:opacity-50"
          >
            <RefreshCw className={cn('h-3.5 w-3.5', (isRefreshing || isLoading) && 'animate-spin')} />
            Refresh
          </button>
        </div>
      </div>

      {snapshot?.githubError && (
        <div className="flex shrink-0 items-center gap-2 rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-1 text-[11px] text-amber-200">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-400" />
          <span className="truncate">GitHub feed warning (showing cached data): {snapshot.githubError}</span>
        </div>
      )}
      {localQuery.error && mirrorKnown && !isServerMirror && (
        <div className="flex shrink-0 items-center gap-2 rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-1 text-[11px] text-amber-200">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-400" />
          <span className="truncate">Local activity failed: {String((localQuery.error as Error).message ?? localQuery.error)}</span>
        </div>
      )}

      {/* Timeline */}
      <div
        ref={panelRef}
        className={cn(
          'flex min-h-[150px] flex-col overflow-hidden rounded-xl border border-white/8 bg-[#111622]',
          listCollapsed ? 'flex-1' : 'shrink-0',
        )}
        style={listCollapsed ? undefined : { height: panelHeight ?? '42%' }}
      >
        <div className="flex h-7 shrink-0 items-center gap-1 border-b border-white/8 px-2 text-[11px]">
          {PRESETS.map((p) => (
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
          <span className="ml-2 hidden truncate font-mono text-[10px] text-slate-500 sm:inline">
            {new Date(win.start).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })} –{' '}
            {following ? 'now' : new Date(win.end).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}
          </span>
          <span className="ml-auto hidden text-[10px] text-slate-600 md:inline">
            Ctrl+wheel zoom · drag or Shift+wheel pan · click a repo for branches
          </span>
          {following ? (
            <span className="ml-2 inline-flex items-center gap-1 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-300">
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
              className="ml-2 inline-flex items-center gap-1 rounded border border-emerald-500/35 bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-200 hover:bg-emerald-500/25"
            >
              <SkipForward className="h-3 w-3" />
              Back to now
            </button>
          )}
        </div>
        <TimelineOverview
          entries={entries}
          win={win}
          bounds={bounds}
          now={now}
          labelWidth={labelWidth}
          onWindowChange={changeWindow}
        />
        {isLoading && !snapshot ? (
          <div className="flex flex-1 items-center justify-center gap-2 text-xs text-slate-400">
            <Loader2 className="h-4 w-4 animate-spin text-sky-400" />
            Loading activity...
          </div>
        ) : (
          <TimelineLanes
            lanes={lanes}
            quiet={quiet}
            win={win}
            bounds={bounds}
            now={now}
            following={following}
            labelWidth={labelWidth}
            expanded={expanded}
            highlightIds={highlightIds}
            focus={focus}
            labelOf={labelOf}
            onToggleLane={(key) =>
              setExpanded((prev) => {
                const next = new Set(prev)
                if (next.has(key)) next.delete(key)
                else next.add(key)
                return next
              })
            }
            onWindowChange={changeWindow}
            onHoverItem={onHoverFromTimeline}
            onSelect={(item, at) => {
              setSelectedId(item.id)
              setPopover({ item, x: at.x, y: at.y })
              revealInList(item.id)
            }}
            onClearSelection={() => {
              setSelectedId(null)
              setPopover(null)
            }}
          />
        )}
      </div>

      {/* Resize handle: drag fully down for the timeline alone */}
      <div
        role="separator"
        aria-orientation="horizontal"
        onPointerDown={startResize}
        onDoubleClick={() => {
          setListCollapsed((c) => {
            localStorage.setItem(COLLAPSED_KEY, c ? '0' : '1')
            return !c
          })
        }}
        className="group flex h-3 shrink-0 cursor-row-resize items-center justify-center gap-2 text-[10px] text-slate-600 hover:text-slate-300"
        title="Drag to resize; drag fully down (or double-click) for the timeline alone"
      >
        <div className="h-px flex-1 bg-white/6 group-hover:bg-sky-500/40" />
        <GripHorizontal className="h-3 w-3" />
        {listCollapsed && <span>list hidden · {windowEvents.length} items in window</span>}
        <div className="h-px flex-1 bg-white/6 group-hover:bg-sky-500/40" />
      </div>

      {/* List of what the window shows */}
      {!listCollapsed && (
        <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto overscroll-contain pr-1">
          {isLoading && !snapshot ? null : grouped.length === 0 ? (
            <div className="rounded-xl border border-white/8 bg-[#111622] py-10 text-center text-xs text-slate-500">
              Nothing in this time window matches the active filters.
            </div>
          ) : (
            <div className="space-y-3">
              {grouped.map((group) => (
                <section key={group.label} className="space-y-1.5">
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
                    {group.items.map((item) => (
                      <ActivityRow
                        key={item.id}
                        item={item}
                        matchedRepo={item.repoKey ? allRepoByKey.get(item.repoKey) : undefined}
                        highlighted={highlightIds.has(item.id)}
                        onHover={onHoverFromList}
                        onSelectRepo={onSelectRepo}
                        onOpenRun={onOpenRun}
                      />
                    ))}
                  </div>
                </section>
              ))}

              {windowEvents.length > visibleLimit && (
                <div className="flex justify-center pt-1 pb-2">
                  <button
                    type="button"
                    onClick={() => setVisibleLimit((n) => n + 80)}
                    className="rounded-lg border border-white/10 bg-[#111622] px-4 py-1.5 text-xs font-medium text-slate-300 hover:border-white/20 hover:bg-white/5 hover:text-white"
                  >
                    Load more ({windowEvents.length - visibleLimit} remaining)
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Details of a clicked mark: the list's row */}
      {popover && (
        <div
          data-activity-popover
          className="fixed z-50 w-[min(520px,calc(100vw-24px))] overflow-hidden rounded-xl border border-white/12 bg-[#111622] shadow-2xl"
          style={{
            left: Math.max(12, Math.min(popover.x - 40, (typeof window !== 'undefined' ? window.innerWidth : 1600) - 532)),
            top: Math.min(popover.y + 14, (typeof window !== 'undefined' ? window.innerHeight : 900) - 180),
          }}
        >
          <div className="flex items-center justify-between border-b border-white/8 px-3 py-1 text-[10px] text-slate-500">
            <span>{KIND_META[popover.item.kind].label}</span>
            <button
              type="button"
              onClick={() => setPopover(null)}
              className="rounded p-0.5 hover:bg-white/10 hover:text-slate-200"
              aria-label="Close"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
          <ActivityRow
            item={popover.item}
            matchedRepo={popover.item.repoKey ? allRepoByKey.get(popover.item.repoKey) : undefined}
            onSelectRepo={onSelectRepo}
            onOpenRun={(id) => {
              setPopover(null)
              onOpenRun(id)
            }}
          />
        </div>
      )}
    </div>
  )
}
