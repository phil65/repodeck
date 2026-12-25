import { ChevronDown, ChevronRight, FolderGit2, Folder, GitBranch, GitPullRequest } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  DAY_MS,
  HOUR_MS,
  RANGE_MS,
  densityBins,
  formatDuration,
  localMidnights,
  packRows,
  panWindow,
  ticks,
  tickStep,
  zoomWindow,
} from '../lib/timeline'
import { cn, formatRelativeTime } from '../lib/utils'
import type { Lane, SubLane, TimeWindow, TimelineEntry } from '../lib/timeline'
import type { ActivityItem } from '../lib/types'

export const LANE_H = 20
const SUB_LANE_H = 16

export const TIMELINE_PRESETS: Array<{ label: string; span: number }> = [
  { label: '1h', span: HOUR_MS },
  { label: '6h', span: 6 * HOUR_MS },
  { label: '24h', span: DAY_MS },
  { label: '3d', span: 3 * DAY_MS },
  { label: '7d', span: RANGE_MS },
]

/** Fill of a bar or dot by kind and tone. */
export function markColor(item: ActivityItem): string {
  if (item.tone === 'danger') return 'bg-rose-500'
  switch (item.kind) {
    case 'ci':
      return item.tone === 'success' ? 'bg-emerald-500/80' : item.tone === 'warning' ? 'bg-amber-400' : 'bg-slate-500'
    case 'session':
      return 'bg-orange-400/75'
    case 'agent_run':
      return 'bg-fuchsia-500/75'
    case 'eval':
      return item.tone === 'success' ? 'bg-teal-400/80' : 'bg-teal-400/60'
    case 'commit':
      return 'bg-sky-400'
    case 'release':
      return 'bg-emerald-400'
    case 'pr':
      return 'bg-violet-400'
    case 'issue':
      return 'bg-amber-400'
    case 'comment':
      return 'bg-cyan-400'
    case 'branch':
      return 'bg-slate-400'
    case 'social':
      return 'bg-yellow-400'
    case 'worktree':
      return 'bg-slate-300'
  }
}

export function kindLabel(item: ActivityItem): string {
  switch (item.kind) {
    case 'ci': {
      const name = item.title.replace(/\s+#\S+$/, '')
      return /^ci\b/i.test(name) ? name : `CI ${name}`
    }
    case 'session':
      return 'Claude session'
    case 'agent_run':
      return `Agent ${item.actor}`
    case 'eval':
      return 'Eval'
    default:
      return item.action
  }
}

function fmtClock(t: number): string {
  return new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

function fmtDayClock(t: number, now: number): string {
  const d = new Date(t)
  const sameDay = new Date(now).toDateString() === d.toDateString()
  return sameDay ? fmtClock(t) : `${d.toLocaleDateString([], { weekday: 'short', day: 'numeric' })} ${fmtClock(t)}`
}

function tickLabel(t: number, step: number): string {
  const d = new Date(t)
  const midnight = d.getHours() === 0 && d.getMinutes() === 0
  if (step >= DAY_MS || midnight) return d.toLocaleDateString([], { weekday: 'short', day: 'numeric' })
  return fmtClock(t)
}

/** Scrolls only `container` (not the page) so that `el` is visible. */
export function scrollChildIntoView(container: HTMLElement | null, el: Element | null, margin = 24) {
  if (!container || !el) return
  const c = container.getBoundingClientRect()
  const r = el.getBoundingClientRect()
  if (r.top < c.top + margin) container.scrollTop -= c.top + margin - r.top
  else if (r.bottom > c.bottom - margin) container.scrollTop += r.bottom - (c.bottom - margin)
}

// ---------------------------------------------------------------------------------------------
// Tooltip

function Tooltip({
  item,
  entry,
  x,
  y,
  now,
}: {
  item: ActivityItem
  entry: TimelineEntry
  x: number
  y: number
  now: number
}) {
  const left = Math.min(x + 14, (typeof window !== 'undefined' ? window.innerWidth : 1600) - 330)
  return (
    <div
      className="pointer-events-none fixed z-50 w-[310px] rounded-lg border border-white/12 bg-[#0b0e14]/95 px-2.5 py-1.5 text-[11px] shadow-xl backdrop-blur"
      style={{ left, top: y + 14 }}
    >
      <div className="flex items-center gap-1.5">
        <span className={cn('h-2 w-2 shrink-0 rounded-full', markColor(item))} />
        <span className="truncate font-mono text-slate-300">{item.repoKey ?? item.repoFullName}</span>
        <span className="ml-auto shrink-0 text-slate-500">{kindLabel(item)}</span>
      </div>
      <div className="mt-0.5 line-clamp-2 font-medium text-slate-100">{item.title}</div>
      <div className="mt-0.5 font-mono text-[10px] text-slate-400">
        {entry.isSpan ? (
          <>
            {fmtDayClock(entry.start, now)} → {entry.running ? 'now' : fmtDayClock(entry.end, now)} ·{' '}
            {entry.running ? 'running ' : ''}
            {formatDuration(entry.end - entry.start)}
          </>
        ) : (
          <>
            {fmtDayClock(entry.start, now)} · {formatRelativeTime(item.timestamp)}
          </>
        )}
        {item.ref ? ` · ${item.ref}` : ''}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------------------------
// Marks

interface MarkProps {
  entry: TimelineEntry
  win: TimeWindow
  row: number
  rowCount: number
  laneH: number
  highlighted: boolean
  onHover: (entry: TimelineEntry | null, e?: React.PointerEvent) => void
  onSelect: (item: ActivityItem, e: React.MouseEvent) => void
}

function Mark({ entry, win, row, rowCount, laneH, highlighted, onHover, onSelect }: MarkProps) {
  const span = win.end - win.start
  const x = ((entry.start - win.start) / span) * 100
  const item = entry.item
  const common = {
    'data-entry-id': item.id,
    onPointerEnter: (e: React.PointerEvent) => onHover(entry, e),
    onPointerLeave: () => onHover(null),
    onClick: (e: React.MouseEvent) => {
      e.stopPropagation()
      onSelect(item, e)
    },
  }
  if (entry.isSpan) {
    const w = ((entry.end - entry.start) / span) * 100
    const gap = 1
    const barH =
      rowCount === 1 ? Math.round(laneH * 0.5) : Math.max(3, Math.floor((laneH - 6 - gap * (rowCount - 1)) / rowCount))
    const total = rowCount * barH + (rowCount - 1) * gap
    const top = (laneH - total) / 2 + row * (barH + gap)
    return (
      <div
        {...common}
        className={cn(
          'absolute cursor-pointer rounded-[3px] transition-[filter]',
          markColor(item),
          entry.running && 'animate-pulse',
          highlighted ? 'z-20 ring-2 ring-white brightness-125' : 'hover:brightness-125',
        )}
        style={{ left: `${x}%`, width: `${w}%`, minWidth: 3, top, height: barH }}
      />
    )
  }
  const size = item.kind === 'comment' || item.kind === 'social' ? 5 : 7
  const shape =
    item.kind === 'release' || (item.kind === 'branch' && /tag/.test(item.action))
      ? 'rotate-45 rounded-[1px]'
      : item.kind === 'branch'
        ? 'rounded-[1px]'
        : 'rounded-full'
  if (item.kind === 'worktree') {
    return (
      <div
        {...common}
        className={cn(
          'absolute z-10 w-[2px] -translate-x-1/2 cursor-pointer rounded-sm',
          markColor(item),
          highlighted && 'ring-2 ring-white',
        )}
        style={{ left: `${x}%`, top: 3, height: laneH - 6 }}
      />
    )
  }
  return (
    <div
      {...common}
      className={cn(
        'absolute z-10 -translate-x-1/2 -translate-y-1/2 cursor-pointer ring-1 ring-[#111622]',
        markColor(item),
        shape,
        highlighted ? 'z-20 ring-2 ring-white' : 'hover:ring-white/60',
      )}
      style={{ left: `${x}%`, top: laneH / 2, width: size, height: size }}
    />
  )
}

function MarkRow({
  entries,
  win,
  laneH,
  highlightIds,
  onHover,
  onSelect,
  line,
}: {
  entries: TimelineEntry[]
  win: TimeWindow
  laneH: number
  highlightIds: Set<string>
  onHover: MarkProps['onHover']
  onSelect: MarkProps['onSelect']
  /** Draw a faint line from the first to the last entry (sub-lanes: a branch's life) */
  line?: boolean
}) {
  const { rows, count } = useMemo(() => packRows(entries), [entries])
  const span = win.end - win.start
  let lineEl: React.ReactNode = null
  if (line && entries.length > 0) {
    const a = Math.min(...entries.map((e) => e.start))
    const b = Math.max(...entries.map((e) => e.end))
    lineEl = (
      <div
        className="absolute h-px bg-white/15"
        style={{ left: `${((a - win.start) / span) * 100}%`, width: `${((b - a) / span) * 100}%`, top: laneH / 2 }}
      />
    )
  }
  // Bars first, dots on top
  const ordered = [...entries].sort((x, y) => Number(y.isSpan) - Number(x.isSpan))
  return (
    <div className="relative h-full flex-1 overflow-hidden">
      {lineEl}
      {ordered.map((e) => (
        <Mark
          key={e.item.id}
          entry={e}
          win={win}
          row={rows.get(e.item.id) ?? 0}
          rowCount={count}
          laneH={laneH}
          highlighted={highlightIds.has(e.item.id)}
          onHover={onHover}
          onSelect={onSelect}
        />
      ))}
    </div>
  )
}

function SubLaneIcon({ sub }: { sub: SubLane }) {
  const cls = 'h-2.5 w-2.5 shrink-0'
  if (sub.kind === 'worktree') return <FolderGit2 className={cn(cls, 'text-emerald-400/80')} />
  if (sub.kind === 'pr') return <GitPullRequest className={cn(cls, 'text-violet-400/80')} />
  if (sub.kind === 'folder') return <Folder className={cn(cls, 'text-slate-500')} />
  return <GitBranch className={cn(cls, 'text-sky-400/70')} />
}

// ---------------------------------------------------------------------------------------------
// Lanes

/** Hatches the part of a lane whose CI runs are not loaded: an empty stretch there means nothing. */
function NotLoaded({ until, win, labelWidth }: { until: number | undefined; win: TimeWindow; labelWidth: number }) {
  if (until === undefined || until <= win.start) return null
  const width = Math.min(1, (until - win.start) / (win.end - win.start)) * 100
  return (
    <div className="absolute inset-y-0 right-0" style={{ left: labelWidth }}>
      <div
        title="CI runs of this time are not loaded"
        className="h-full bg-[repeating-linear-gradient(135deg,rgba(251,191,36,0.10)_0_4px,transparent_4px_9px)]"
        style={{ width: `${width}%` }}
      />
    </div>
  )
}

export interface TimelineLanesProps {
  lanes?: Lane[]
  /** Single-repo mode: render branches / worktrees / PRs directly as top-level swimlanes. */
  subLanes?: SubLane[]
  quiet?: string[]
  headerLabel?: string
  win: TimeWindow
  bounds: TimeWindow
  now: number
  following: boolean
  labelWidth: number
  expanded?: ReadonlySet<string>
  highlightIds: Set<string>
  /** Scroll this item's mark into view; a new `seq` asks again */
  focus: { id: string; seq: number } | null
  labelOf?: (repoKey: string) => string
  /** From when on a repo's CI runs are loaded, for repos where older ones are missing */
  runsSince?: ReadonlyMap<string, number>
  onToggleLane?: (key: string) => void
  onWindowChange: (win: TimeWindow) => void
  onHoverItem: (item: ActivityItem | null) => void
  onSelect: (item: ActivityItem, at: { x: number; y: number }) => void
  onClearSelection: () => void
}

const EMPTY_SET: ReadonlySet<string> = new Set()

export function TimelineLanes(props: TimelineLanesProps) {
  const {
    lanes = [],
    subLanes,
    quiet = [],
    headerLabel,
    win,
    bounds,
    now,
    following,
    labelWidth,
    expanded = EMPTY_SET,
    highlightIds,
    focus,
    labelOf = (k) => k,
    runsSince,
    onToggleLane,
    onWindowChange,
    onHoverItem,
    onSelect,
    onClearSelection,
  } = props
  const scrollRef = useRef<HTMLDivElement>(null)
  const axisPlotRef = useRef<HTMLDivElement>(null)
  const [tip, setTip] = useState<{ entry: TimelineEntry; x: number; y: number } | null>(null)
  const [showQuiet, setShowQuiet] = useState(false)
  const drag = useRef<{ x0: number; win0: TimeWindow; moved: boolean; id: number } | null>(null)
  const justDragged = useRef(false)
  const [dragging, setDragging] = useState(false)

  // Latest values for the native wheel listener
  const live = useRef({ win, bounds, now, following, onWindowChange })
  live.current = { win, bounds, now, following, onWindowChange }

  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      const plot = axisPlotRef.current?.getBoundingClientRect()
      if (!plot || plot.width <= 0) return
      const { win: w, bounds: b, now: n, following: f, onWindowChange: change } = live.current
      const span = w.end - w.start
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault()
        const frac = Math.min(1, Math.max(0, (e.clientX - plot.left) / plot.width))
        const anchor = f ? n : w.start + frac * span
        change(zoomWindow(w, anchor, Math.exp(e.deltaY * 0.0015), b))
      } else if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        e.preventDefault()
        const d = e.shiftKey && e.deltaX === 0 ? e.deltaY : e.deltaX
        change(panWindow(w, (d / plot.width) * span, b))
      }
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  // Bring a focused item's lane into view, once per focus request (after the commit that renders it)
  const scrolledFocus = useRef<number | null>(null)
  useEffect(() => {
    if (!focus || scrolledFocus.current === focus.seq) return
    const el = scrollRef.current?.querySelector(`[data-entry-id="${CSS.escape(focus.id)}"]`)
    if (!el) return
    scrolledFocus.current = focus.seq
    scrollChildIntoView(scrollRef.current, el)
  }, [focus, lanes, subLanes])

  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return
    const plot = axisPlotRef.current?.getBoundingClientRect()
    if (!plot || e.clientX < plot.left) return
    // A new gesture: whatever the last one left behind no longer applies
    justDragged.current = false
    drag.current = { x0: e.clientX, win0: win, moved: false, id: e.pointerId }
  }
  const onPointerMove = (e: React.PointerEvent) => {
    const d = drag.current
    if (!d) return
    const plot = axisPlotRef.current?.getBoundingClientRect()
    if (!plot) return
    const dx = e.clientX - d.x0
    if (!d.moved) {
      if (Math.abs(dx) < 4) return
      d.moved = true
      setDragging(true)
      setTip(null)
      onHoverItem(null)
      ;(e.currentTarget as HTMLElement).setPointerCapture(d.id)
    }
    const span = d.win0.end - d.win0.start
    onWindowChange(panWindow(d.win0, (-dx / plot.width) * span, bounds))
  }
  const onPointerUp = (e: React.PointerEvent) => {
    const d = drag.current
    drag.current = null
    if (d?.moved) {
      setDragging(false)
      ;(e.currentTarget as HTMLElement).releasePointerCapture?.(d.id)
      // Swallow only the click this release produces (it fires before the timeout); a release
      // outside the container or a pointercancel produces none
      justDragged.current = e.type === 'pointerup'
      setTimeout(() => {
        justDragged.current = false
      }, 0)
    }
  }
  const onBackgroundClick = () => {
    if (justDragged.current) {
      justDragged.current = false
      return
    }
    onClearSelection()
  }

  const onHover = (entry: TimelineEntry | null, e?: React.PointerEvent) => {
    if (drag.current?.moved) return
    if (!entry || !e) {
      setTip(null)
      onHoverItem(null)
      return
    }
    setTip({ entry, x: e.clientX, y: e.clientY })
    if (tip?.entry.item.id !== entry.item.id) onHoverItem(entry.item)
  }
  const select = (item: ActivityItem, e: React.MouseEvent) => {
    if (justDragged.current) {
      justDragged.current = false
      return
    }
    onSelect(item, { x: e.clientX, y: e.clientY })
  }

  const span = win.end - win.start
  const plotWidth = axisPlotRef.current?.clientWidth ?? 800
  const maxTicks = Math.max(2, Math.floor(plotWidth / 90))
  const tickTimes = ticks(win, maxTicks)
  const step = tickStep(span, maxTicks)
  const nowX = ((now - win.start) / span) * 100
  const dayLines = useMemo(() => (step >= DAY_MS ? [] : localMidnights(win)), [win, step])

  return (
    <div
      ref={scrollRef}
      className={cn(
        'relative min-h-0 flex-1 overflow-y-auto overscroll-contain select-none',
        dragging ? 'cursor-grabbing' : 'cursor-grab',
      )}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onClick={onBackgroundClick}
    >
      <div className="relative min-h-full">
        {/* Grid lines and the now line, under the lanes */}
        <div className="pointer-events-none absolute inset-y-0 right-0" style={{ left: labelWidth }}>
          {tickTimes.map((t) => (
            <div
              key={t}
              className="absolute inset-y-0 w-px bg-white/[0.05]"
              style={{ left: `${((t - win.start) / span) * 100}%` }}
            />
          ))}
          {dayLines.map((t) => (
            <div
              key={`d${t}`}
              className="absolute inset-y-0 w-px bg-white/[0.12]"
              style={{ left: `${((t - win.start) / span) * 100}%` }}
            />
          ))}
          {nowX >= 0 && nowX <= 100 && (
            <div
              className="absolute inset-y-0 z-30 w-px bg-emerald-400/80 shadow-[0_0_6px_rgba(52,211,153,0.6)]"
              style={{ left: `${nowX}%` }}
            />
          )}
        </div>

        {/* Axis */}
        <div className="sticky top-0 z-40 flex h-5 border-b border-white/8 bg-[#111622]/95 backdrop-blur">
          <div className="shrink-0 truncate px-2 text-[10px] leading-5 text-slate-500" style={{ width: labelWidth }}>
            {headerLabel ??
              (subLanes ? `${subLanes.length} ${subLanes.length === 1 ? 'lane' : 'lanes'}` : `${lanes.length} active`)}
          </div>
          <div ref={axisPlotRef} className="relative flex-1 overflow-hidden">
            {tickTimes.map((t) => (
              <span
                key={t}
                className="absolute top-0 -translate-x-1/2 whitespace-nowrap font-mono text-[10px] leading-5 text-slate-500"
                style={{ left: `${((t - win.start) / span) * 100}%` }}
              >
                {tickLabel(t, step)}
              </span>
            ))}
            {nowX >= 0 && nowX <= 100 && (
              <span
                className={cn(
                  'absolute top-0 -translate-x-full rounded-l bg-emerald-500/20 pr-1 pl-1 font-mono text-[10px] leading-5 text-emerald-300',
                  following && 'font-semibold',
                )}
                style={{ left: `${nowX}%` }}
              >
                now
              </span>
            )}
          </div>
        </div>

        {(subLanes ? subLanes.length === 0 : lanes.length === 0) && (
          <div className="px-3 py-6 text-center text-[11px] text-slate-500">No activity in this window.</div>
        )}

        {subLanes
          ? subLanes.map((sub) => (
              <div
                key={sub.key}
                className="relative flex border-b border-white/[0.04] hover:bg-white/[0.02]"
                style={{ height: LANE_H + 2 }}
              >
                <div
                  className="flex shrink-0 items-center gap-1.5 truncate border-r border-white/6 bg-[#111622] px-2 font-mono text-[11px] text-slate-300"
                  style={{ width: labelWidth }}
                  title={sub.kind === 'worktree' && sub.branch ? `${sub.label} (${sub.branch})` : sub.label}
                >
                  <SubLaneIcon sub={sub} />
                  <span className="truncate">{sub.label}</span>
                  {sub.kind === 'worktree' && sub.branch && sub.branch !== sub.label && (
                    <span className="truncate text-[9px] text-slate-600">{sub.branch}</span>
                  )}
                  <span className="ml-auto shrink-0 text-[9px] text-slate-600">{sub.entries.length}</span>
                </div>
                <MarkRow
                  entries={sub.entries}
                  win={win}
                  laneH={LANE_H + 2}
                  highlightIds={highlightIds}
                  onHover={onHover}
                  onSelect={select}
                  line
                />
              </div>
            ))
          : lanes.map((lane) => {
              const isOpen = expanded.has(lane.key)
              return (
                <div key={lane.key}>
                  <div
                    className="relative flex border-b border-white/[0.04] hover:bg-white/[0.02]"
                    style={{ height: LANE_H }}
                  >
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation()
                        onToggleLane?.(lane.key)
                      }}
                      onPointerDown={(e) => e.stopPropagation()}
                      className="flex shrink-0 cursor-pointer items-center gap-1 truncate border-r border-white/6 bg-[#111622] px-1.5 text-left font-mono text-[11px] text-slate-300 hover:text-sky-300"
                      style={{ width: labelWidth }}
                      title={`${lane.repoKey ?? lane.label}: ${lane.entries.length} item${lane.entries.length === 1 ? '' : 's'} in window. Click for branches / worktrees`}
                    >
                      {isOpen ? (
                        <ChevronDown className="h-3 w-3 shrink-0 text-slate-500" />
                      ) : (
                        <ChevronRight className="h-3 w-3 shrink-0 text-slate-600" />
                      )}
                      <span className="truncate">{lane.label}</span>
                      <span className="ml-auto shrink-0 text-[9px] text-slate-600">{lane.entries.length}</span>
                    </button>
                    <NotLoaded until={runsSince?.get(lane.key)} win={win} labelWidth={labelWidth} />
                    <MarkRow
                      entries={lane.entries}
                      win={win}
                      laneH={LANE_H}
                      highlightIds={highlightIds}
                      onHover={onHover}
                      onSelect={select}
                    />
                  </div>
                  {isOpen &&
                    (lane.subLanes ?? []).map((sub, i, all) => (
                      <div
                        key={sub.key}
                        className="relative flex border-b border-white/[0.03] bg-white/[0.012]"
                        style={{ height: SUB_LANE_H }}
                      >
                        <div
                          className="flex shrink-0 items-center gap-1 truncate border-r border-white/6 bg-[#0f1420] pl-3 pr-1.5 font-mono text-[10px] text-slate-400"
                          style={{ width: labelWidth }}
                          title={sub.kind === 'worktree' && sub.branch ? `${sub.label} (${sub.branch})` : sub.label}
                        >
                          <span className="shrink-0 text-slate-600">{i === all.length - 1 ? '└' : '├'}</span>
                          <SubLaneIcon sub={sub} />
                          <span className="truncate">{sub.label}</span>
                          {sub.kind === 'worktree' && sub.branch && sub.branch !== sub.label && (
                            <span className="truncate text-[9px] text-slate-600">{sub.branch}</span>
                          )}
                        </div>
                        <MarkRow
                          entries={sub.entries}
                          win={win}
                          laneH={SUB_LANE_H}
                          highlightIds={highlightIds}
                          onHover={onHover}
                          onSelect={select}
                          line
                        />
                      </div>
                    ))}
                </div>
              )
            })}

        {quiet.length > 0 && (
          <>
            <div className="relative flex border-b border-white/[0.04]" style={{ height: LANE_H }}>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation()
                  setShowQuiet((v) => !v)
                }}
                onPointerDown={(e) => e.stopPropagation()}
                className="flex shrink-0 items-center gap-1 truncate border-r border-white/6 bg-[#111622] px-1.5 text-left text-[10px] italic text-slate-500 hover:text-slate-300"
                style={{ width: labelWidth }}
                title={quiet.map(labelOf).join(', ')}
              >
                {showQuiet ? (
                  <ChevronDown className="h-3 w-3 shrink-0" />
                ) : (
                  <ChevronRight className="h-3 w-3 shrink-0" />
                )}
                {quiet.length} quiet repo{quiet.length === 1 ? '' : 's'}
              </button>
              <div className="flex-1" />
            </div>
            {showQuiet &&
              quiet.map((k) => (
                <div key={k} className="flex border-b border-white/[0.03]" style={{ height: SUB_LANE_H }}>
                  <div
                    className="shrink-0 truncate border-r border-white/6 bg-[#0f1420] pl-5 pr-1.5 font-mono text-[10px] leading-4 text-slate-600"
                    style={{ width: labelWidth }}
                  >
                    {labelOf(k)}
                  </div>
                </div>
              ))}
          </>
        )}
      </div>
      {tip && <Tooltip item={tip.entry.item} entry={tip.entry} x={tip.x} y={tip.y} now={now} />}
    </div>
  )
}

// ---------------------------------------------------------------------------------------------
// Overview strip with the brush

export function TimelineOverview({
  entries,
  win,
  bounds,
  now,
  labelWidth,
  onWindowChange,
}: {
  entries: TimelineEntry[]
  win: TimeWindow
  bounds: TimeWindow
  now: number
  labelWidth: number
  onWindowChange: (win: TimeWindow) => void
}) {
  const plotRef = useRef<HTMLDivElement>(null)
  const range = useMemo(() => ({ start: now - RANGE_MS, end: bounds.end }), [now, bounds.end])
  const BINS = 168
  const bins = useMemo(() => densityBins(entries, range, BINS), [entries, range])
  const failures = useMemo(
    () =>
      densityBins(
        entries.filter((e) => e.item.tone === 'danger'),
        range,
        BINS,
      ),
    [entries, range],
  )
  const max = Math.max(1, ...bins)
  const total = range.end - range.start
  const pct = (t: number) => ((t - range.start) / total) * 100
  const drag = useRef<{ mode: 'move' | 'left' | 'right'; x0: number; win0: TimeWindow } | null>(null)

  const days = useMemo(() => localMidnights(range), [range])

  const startDrag = (mode: 'move' | 'left' | 'right') => (e: React.PointerEvent) => {
    if (e.button !== 0) return
    e.stopPropagation()
    drag.current = { mode, x0: e.clientX, win0: win }
    plotRef.current?.setPointerCapture(e.pointerId)
  }
  const onBackgroundDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return
    const rect = plotRef.current?.getBoundingClientRect()
    if (!rect) return
    // Centre the window where clicked, then drag it from there
    const t = range.start + ((e.clientX - rect.left) / rect.width) * total
    const span = win.end - win.start
    const next = panWindow(win, t - (win.start + span / 2), bounds)
    onWindowChange(next)
    drag.current = { mode: 'move', x0: e.clientX, win0: next }
    plotRef.current?.setPointerCapture(e.pointerId)
  }
  const onMove = (e: React.PointerEvent) => {
    const d = drag.current
    const rect = plotRef.current?.getBoundingClientRect()
    if (!d || !rect) return
    const dt = ((e.clientX - d.x0) / rect.width) * total
    const minSpan = 10 * 60_000
    if (d.mode === 'move') onWindowChange(panWindow(d.win0, dt, bounds))
    else if (d.mode === 'left') {
      onWindowChange({
        start: Math.max(bounds.start, Math.min(d.win0.start + dt, d.win0.end - minSpan)),
        end: d.win0.end,
      })
    } else {
      onWindowChange({
        start: d.win0.start,
        end: Math.min(bounds.end, Math.max(d.win0.end + dt, d.win0.start + minSpan)),
      })
    }
  }
  const onUp = () => {
    drag.current = null
  }

  const left = Math.max(0, pct(win.start))
  const right = Math.min(100, pct(win.end))
  return (
    <div className="flex h-[30px] shrink-0 border-b border-white/8">
      <div
        className="flex shrink-0 flex-col justify-center border-r border-white/6 px-2 text-[10px] leading-tight text-slate-500"
        style={{ width: labelWidth }}
      >
        <span>last 7 days</span>
        <span className="font-mono text-[9px] text-slate-600">{formatDuration(win.end - win.start)} window</span>
      </div>
      <div
        ref={plotRef}
        className="relative flex-1 cursor-crosshair overflow-hidden select-none"
        onPointerDown={onBackgroundDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={onUp}
      >
        <svg
          className="absolute inset-0 h-full w-full"
          viewBox={`0 0 ${BINS} 30`}
          preserveAspectRatio="none"
          aria-hidden
        >
          {bins.map((v, i) =>
            v > 0 ? (
              <rect
                key={i}
                x={i}
                width={1}
                y={30 - (v / max) * 26}
                height={(v / max) * 26}
                className="fill-sky-400/45"
              />
            ) : null,
          )}
          {failures.map((v, i) =>
            v > 0 ? <rect key={`f${i}`} x={i} width={1} y={27} height={3} className="fill-rose-500/80" /> : null,
          )}
        </svg>
        {days.map((t) => (
          <div
            key={t}
            className="pointer-events-none absolute inset-y-0 border-l border-white/10"
            style={{ left: `${pct(t)}%` }}
          >
            <span className="absolute top-0 left-1 text-[9px] text-slate-500">
              {new Date(t).toLocaleDateString([], { weekday: 'short' })}
            </span>
          </div>
        ))}
        {/* Brush */}
        <div
          className="absolute inset-y-0 cursor-grab border-x border-sky-400/70 bg-sky-400/12 active:cursor-grabbing"
          style={{ left: `${left}%`, width: `${Math.max(0.3, right - left)}%` }}
          onPointerDown={startDrag('move')}
        >
          <div className="absolute inset-y-0 -left-1.5 w-3 cursor-ew-resize" onPointerDown={startDrag('left')} />
          <div className="absolute inset-y-0 -right-1.5 w-3 cursor-ew-resize" onPointerDown={startDrag('right')} />
        </div>
        <div
          className="pointer-events-none absolute inset-y-0 w-px bg-emerald-400/80"
          style={{ left: `${pct(now)}%` }}
        />
      </div>
    </div>
  )
}
