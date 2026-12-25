import { useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertTriangle, Bot, Clock, Globe, GripHorizontal, Loader2, RefreshCw, SkipForward } from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { getActivitySnapshot, getLocalActivity } from '../functions/dashboard'
import {
  DAY_MS,
  OTHER_LANE,
  RANGE_MS,
  buildLanes,
  clampPanelHeight,
  filterItemsInWindow,
  followWindow,
  formatDuration,
  missingRunsText,
  padFor,
  runningNow,
  runsLoadedSince,
  toEntries,
} from '../lib/timeline'
import { cn, formatRelativeTime } from '../lib/utils'
import { ALL_KINDS, ActivityItemPopover, ActivityRow, KIND_META } from './ActivityRow'
import {
  TIMELINE_PRESETS,
  TimelineLanes,
  TimelineOverview,
  kindLabel,
  markColor,
  scrollChildIntoView,
} from './ActivityTimeline'
import type { TimeWindow } from '../lib/timeline'
import type { ActivityEventKind, ActivityItem, ActivitySnapshot, LocalWorktreeInfo, RepoRecord } from '../lib/types'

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

const DEFAULT_SPAN = DAY_MS
const HEIGHT_KEY = 'repodeck.activity.timelineHeight'
const COLLAPSED_KEY = 'repodeck.activity.listCollapsed'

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
  // Measured after every render on purpose; the 1px check ends the loop
  // oxlint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    const root = rootRef.current?.getBoundingClientRect()
    const panel = panelRef.current?.getBoundingClientRect()
    if (!root || !panel) return
    const room = Math.round(root.bottom - panel.top - 20)
    if (panelRoom === null || Math.abs(room - panelRoom) > 1) setPanelRoom(room)
  })
  const panelHeight = tlHeight === null ? null : panelRoom === null ? tlHeight : clampPanelHeight(tlHeight, panelRoom)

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
      allEvents.filter((ev) => !ev.repoKey && ev.source !== 'local' && (showBots || !ev.isBot || ev.kind === 'ci'))
        .length,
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
  const missingRuns = useMemo(
    () => (snapshot?.missingRuns ?? []).filter((m) => filteredRepoKeySet.has(m.repoKey)),
    [snapshot?.missingRuns, filteredRepoKeySet],
  )
  const runsSince = useMemo(() => runsLoadedSince(missingRuns, now), [missingRuns, now])

  const labelOf = (key: string) => {
    if (key === OTHER_LANE) return 'other'
    if (key.startsWith('ext:')) return key.slice(4)
    return allRepoByKey.get(key)?.name ?? key.split('/').pop() ?? key
  }
  const missingRunsNote = missingRunsText(missingRuns, labelOf)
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

  const onHoverFromTimeline = (item: ActivityItem | null) => setHovered(item ? { id: item.id, from: 'timeline' } : null)
  const onHoverFromList = (item: ActivityItem | null) => setHovered(item ? { id: item.id, from: 'list' } : null)

  const span = win.end - win.start

  return (
    <div ref={rootRef} className="flex flex-col gap-2" style={{ height: `calc(100vh - ${rootTop}px)`, minHeight: 520 }}>
      {/* Running now */}
      <div className="flex min-h-7 shrink-0 items-center gap-1.5 overflow-x-auto">
        <span className="flex shrink-0 items-center gap-1.5 pr-1 text-[11px] font-semibold text-slate-300">
          <span
            className={cn('h-2 w-2 rounded-full', running.length ? 'animate-pulse bg-amber-400' : 'bg-slate-600')}
          />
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
      {missingRunsNote && (
        <div className="flex shrink-0 items-center gap-2 rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-1 text-[11px] text-amber-200">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-400" />
          <span className="truncate" title={missingRunsNote}>
            {missingRunsNote}
          </span>
        </div>
      )}
      {localQuery.error && mirrorKnown && !isServerMirror && (
        <div className="flex shrink-0 items-center gap-2 rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-1 text-[11px] text-amber-200">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-400" />
          <span className="truncate">
            Local activity failed: {String((localQuery.error as Error).message ?? localQuery.error)}
          </span>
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
          <span className="ml-2 hidden truncate font-mono text-[10px] text-slate-500 sm:inline">
            {new Date(win.start).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })} –{' '}
            {following
              ? 'now'
              : new Date(win.end).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}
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
            runsSince={runsSince}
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
                    <h3 className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">{group.label}</h3>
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
        <ActivityItemPopover
          popover={popover}
          matchedRepo={popover.item.repoKey ? allRepoByKey.get(popover.item.repoKey) : undefined}
          onClose={() => setPopover(null)}
          onSelectRepo={onSelectRepo}
          onOpenRun={onOpenRun}
        />
      )}
    </div>
  )
}
