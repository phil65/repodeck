import type { AgentRunRecord } from './runner-types'
import type { ActivityItem, LocalWorktreeInfo, MissingRuns, RepoDetail, RepoRecord } from './types'

/**
 * Pure logic of the Activity tab's timeline: item times, lanes, quiet folding, window filtering,
 * zoom and pan. Times are epoch milliseconds.
 */

export const MINUTE_MS = 60_000
export const HOUR_MS = 60 * MINUTE_MS
export const DAY_MS = 24 * HOUR_MS
/** The timeline covers this much history */
export const RANGE_MS = 7 * DAY_MS
export const MIN_SPAN_MS = 10 * MINUTE_MS
/** Lane of local sessions outside every repo */
export const OTHER_LANE = '(other)'

export interface TimeWindow {
  start: number
  end: number
}

export interface TimelineEntry {
  item: ActivityItem
  laneKey: string
  start: number
  /** Equals `start` for single events; `now` for running items */
  end: number
  isSpan: boolean
  running: boolean
}

function parse(iso: string | null | undefined): number | null {
  if (!iso) return null
  const t = Date.parse(iso)
  return Number.isNaN(t) ? null : t
}

export function laneKeyOf(item: ActivityItem): string {
  if (item.repoKey) return item.repoKey
  if (item.source === 'local') return OTHER_LANE
  return `ext:${item.repoFullName}`
}

export function isRunning(item: ActivityItem): boolean {
  return item.status === 'running' || item.status === 'queued'
}

/** Start/end of an item: a bar when it has a start, else a dot at `timestamp`. */
export function entryOf(item: ActivityItem, now: number): TimelineEntry | null {
  const ts = parse(item.timestamp)
  const start = parse(item.startTimestamp)
  const laneKey = laneKeyOf(item)
  const running = isRunning(item)
  if (start !== null) {
    const endRaw = running ? now : (parse(item.endTimestamp) ?? ts ?? start)
    return { item, laneKey, start, end: Math.max(start, endRaw), isSpan: true, running }
  }
  if (ts === null) return null
  return { item, laneKey, start: ts, end: ts, isSpan: false, running }
}

export function toEntries(items: ActivityItem[], now: number): TimelineEntry[] {
  const out: TimelineEntry[] = []
  for (const it of items) {
    const e = entryOf(it, now)
    if (e) out.push(e)
  }
  return out
}

export function overlaps(entry: { start: number; end: number }, win: TimeWindow): boolean {
  return entry.end >= win.start && entry.start <= win.end
}

/** The items the timeline shows in `win` (the list below it shows the same ones). */
export function filterItemsInWindow(items: ActivityItem[], win: TimeWindow, now: number): ActivityItem[] {
  return items.filter((it) => {
    const e = entryOf(it, now)
    return e !== null && overlaps(e, win)
  })
}

// ---------------------------------------------------------------------------------------------
// Lanes

export type SubLaneKind = 'branch' | 'worktree' | 'pr' | 'folder'

export interface SubLane {
  key: string
  label: string
  kind: SubLaneKind
  /** For worktree sub-lanes: the worktree's branch */
  branch?: string | null
  entries: TimelineEntry[]
}

export interface Lane {
  key: string
  repoKey: string | null
  label: string
  entries: TimelineEntry[]
  lastActivity: number
  subLanes: SubLane[] | null
}

/** Where an item goes when its repo lane is expanded. */
export function subLaneOf(
  item: ActivityItem,
  defaultBranch: string | null,
): { key: string; label: string; kind: SubLaneKind } {
  const base = defaultBranch ?? 'main'
  if (item.worktree) {
    return item.repoKey
      ? { key: `wt:${item.worktree}`, label: item.worktree, kind: 'worktree' }
      : { key: `dir:${item.worktree}`, label: item.worktree, kind: 'folder' }
  }
  const isTag = item.kind === 'release' || (item.kind === 'branch' && /tag/.test(item.action))
  if (item.ref && !isTag) return { key: `br:${item.ref}`, label: item.ref, kind: 'branch' }
  if (item.kind === 'pr') {
    const m = item.action.match(/#(\d+)/)
    if (m) return { key: `pr:${m[1]}`, label: `PR #${m[1]}`, kind: 'pr' }
  }
  return { key: `br:${base}`, label: base, kind: 'branch' }
}

export function buildSubLanes(
  entries: TimelineEntry[],
  defaultBranch: string | null,
  worktrees: LocalWorktreeInfo[] = [],
): SubLane[] {
  const map = new Map<string, SubLane>()
  const base = `br:${defaultBranch ?? 'main'}`
  const worktreeBranch = new Map<string, string | null>()
  for (const w of worktrees) {
    worktreeBranch.set(`wt:${w.name}`, w.branch)
    worktreeBranch.set(`wt:${w.path}`, w.branch)
  }
  // Only sub-lanes with something in the window: a repo can have dozens of idle worktrees
  for (const e of entries) {
    const s = subLaneOf(e.item, defaultBranch)
    let lane = map.get(s.key)
    if (!lane) {
      lane = { ...s, entries: [] }
      if (s.kind === 'worktree') lane.branch = worktreeBranch.get(s.key) ?? e.item.ref ?? null
      map.set(s.key, lane)
    }
    lane.entries.push(e)
  }
  const first = (l: SubLane) =>
    l.entries.length ? Math.min(...l.entries.map((e) => e.start)) : Number.POSITIVE_INFINITY
  // Like a git graph: the default branch first, the others in the order they appeared
  return [...map.values()].sort((a, b) => {
    if (a.key === base) return -1
    if (b.key === base) return 1
    return first(a) - first(b) || a.label.localeCompare(b.label)
  })
}

export interface LaneOptions {
  /** Repos in scope: those without entries in the window fold into the quiet row */
  repoKeys: string[]
  expanded?: ReadonlySet<string>
  defaultBranchOf?: (repoKey: string) => string | null
  worktreesOf?: (repoKey: string) => LocalWorktreeInfo[]
  labelOf?: (laneKey: string) => string
}

/**
 * One lane per repo with entries in `win`, the most recently active first; the in-scope repos
 * without any are returned as `quiet`.
 */
export function buildLanes(
  entries: TimelineEntry[],
  win: TimeWindow,
  opts: LaneOptions,
): { lanes: Lane[]; quiet: string[] } {
  const byLane = new Map<string, TimelineEntry[]>()
  for (const e of entries) {
    if (!overlaps(e, win)) continue
    const list = byLane.get(e.laneKey) ?? []
    list.push(e)
    byLane.set(e.laneKey, list)
  }
  const lanes: Lane[] = []
  for (const [key, list] of byLane) {
    const repoKey = key === OTHER_LANE || key.startsWith('ext:') ? null : key
    const expanded = opts.expanded?.has(key) ?? false
    lanes.push({
      key,
      repoKey,
      label: opts.labelOf?.(key) ?? defaultLaneLabel(key),
      entries: list,
      lastActivity: Math.max(...list.map((e) => Math.min(e.end, win.end))),
      subLanes: expanded
        ? buildSubLanes(
            list,
            repoKey ? (opts.defaultBranchOf?.(repoKey) ?? null) : null,
            repoKey ? (opts.worktreesOf?.(repoKey) ?? []) : [],
          )
        : null,
    })
  }
  lanes.sort((a, b) => b.lastActivity - a.lastActivity || a.label.localeCompare(b.label))
  const quiet = opts.repoKeys.filter((k) => !byLane.has(k)).sort()
  return { lanes, quiet }
}

function defaultLaneLabel(key: string): string {
  if (key === OTHER_LANE) return 'other'
  const k = key.startsWith('ext:') ? key.slice(4) : key
  return k.split('/').pop() ?? k
}

/**
 * Rows for overlapping bars in one lane (greedy, at most `maxRows`; the rest share the last row).
 * Returns the row per item id and the number of rows used.
 */
export function packRows(entries: TimelineEntry[], maxRows = 3): { rows: Map<string, number>; count: number } {
  const spans = entries.filter((e) => e.isSpan).sort((a, b) => a.start - b.start)
  const rowEnds: number[] = []
  const rows = new Map<string, number>()
  for (const e of spans) {
    let row = rowEnds.findIndex((end) => end < e.start)
    if (row === -1) {
      if (rowEnds.length < maxRows) {
        row = rowEnds.length
        rowEnds.push(e.end)
      } else {
        row = maxRows - 1
        rowEnds[row] = Math.max(rowEnds[row]!, e.end)
      }
    } else {
      rowEnds[row] = e.end
    }
    rows.set(e.item.id, row)
  }
  return { rows, count: Math.max(1, rowEnds.length) }
}

// ---------------------------------------------------------------------------------------------
// Overview, zoom and pan

/** Counts per bin over `range` (a span counts in every bin it touches). */
export function densityBins(entries: TimelineEntry[], range: TimeWindow, binCount: number): number[] {
  const bins = new Array<number>(binCount).fill(0)
  const width = (range.end - range.start) / binCount
  if (width <= 0) return bins
  for (const e of entries) {
    if (!overlaps(e, range)) continue
    const a = Math.max(0, Math.floor((e.start - range.start) / width))
    const b = Math.min(binCount - 1, Math.floor((Math.min(e.end, range.end) - range.start) / width))
    for (let i = a; i <= b; i++) bins[i]! += 1
  }
  return bins
}

/** Keeps `win` inside `bounds`, at least `minSpan` wide and at most as wide as `bounds`. */
export function clampWindow(win: TimeWindow, bounds: TimeWindow, minSpan = MIN_SPAN_MS): TimeWindow {
  const maxSpan = bounds.end - bounds.start
  const span = Math.min(Math.max(win.end - win.start, minSpan), maxSpan)
  let start = win.start
  if (win.end - win.start !== span) {
    const mid = (win.start + win.end) / 2
    start = mid - span / 2
  }
  start = Math.min(Math.max(start, bounds.start), bounds.end - span)
  return { start, end: start + span }
}

/** Zooms by `factor` (< 1 zooms in) keeping the time at `anchor` in place. */
export function zoomWindow(
  win: TimeWindow,
  anchor: number,
  factor: number,
  bounds: TimeWindow,
  minSpan = MIN_SPAN_MS,
): TimeWindow {
  const span = win.end - win.start
  const maxSpan = bounds.end - bounds.start
  const nextSpan = Math.min(Math.max(span * factor, minSpan), maxSpan)
  const frac = span > 0 ? (anchor - win.start) / span : 1
  const start = anchor - frac * nextSpan
  return clampWindow({ start, end: start + nextSpan }, bounds, minSpan)
}

export function panWindow(win: TimeWindow, deltaMs: number, bounds: TimeWindow): TimeWindow {
  return clampWindow({ start: win.start + deltaMs, end: win.end + deltaMs }, bounds, 0)
}

const TICK_STEPS = [
  MINUTE_MS,
  5 * MINUTE_MS,
  15 * MINUTE_MS,
  30 * MINUTE_MS,
  HOUR_MS,
  3 * HOUR_MS,
  6 * HOUR_MS,
  12 * HOUR_MS,
  DAY_MS,
]

/** The smallest tick step that gives at most `maxTicks` ticks across `span`. */
export function tickStep(span: number, maxTicks: number): number {
  for (const step of TICK_STEPS) {
    if (span / step <= maxTicks) return step
  }
  return DAY_MS
}

/**
 * Tick times in `win` on local wall-clock times (every 6 h: 00, 06, 12, 18), counted per day so
 * that a DST change doesn't shift them. All steps divide a day.
 */
export function ticks(win: TimeWindow, maxTicks: number): number[] {
  const step = tickStep(win.end - win.start, maxTicks)
  if (step >= DAY_MS) return localMidnights(win)
  const stepMin = step / MINUTE_MS
  const out: number[] = []
  const day = new Date(win.start)
  day.setHours(0, 0, 0, 0)
  // Start a day early: the window may begin in the last hour of a day
  day.setDate(day.getDate() - 1)
  for (let guard = 0; guard < 20 && day.getTime() <= win.end; guard++) {
    for (let m = 0; m < 24 * 60; m += stepMin) {
      const d = new Date(day)
      d.setHours(0, m, 0, 0)
      const t = d.getTime()
      // Keep each wall-clock time once (a DST change can map two of them to one instant)
      if (t >= win.start && t <= win.end && out[out.length - 1] !== t) out.push(t)
    }
    day.setDate(day.getDate() + 1)
  }
  return out
}

/** Local midnights in `range`, by calendar day (a DST day has 23 or 25 hours). */
export function localMidnights(range: TimeWindow): number[] {
  const d = new Date(range.start)
  d.setHours(0, 0, 0, 0)
  if (d.getTime() < range.start) d.setDate(d.getDate() + 1)
  const out: number[] = []
  for (let guard = 0; guard < 400 && d.getTime() <= range.end; guard++) {
    out.push(d.getTime())
    d.setDate(d.getDate() + 1)
  }
  return out
}

/**
 * Height of the timeline panel: what the user dragged to, but never so tall that the list below
 * gets less than `minList` px, and never under `min`.
 */
export function clampPanelHeight(height: number, available: number, min = 150, minList = 70): number {
  return Math.max(min, Math.min(height, available - minList))
}

/** `45s`, `14m`, `2h 5m`, `3d 4h` */
export function formatDuration(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000))
  if (sec < 60) return `${sec}s`
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min}m`
  const h = Math.floor(min / 60)
  if (h < 24) return min % 60 ? `${h}h ${min % 60}m` : `${h}h`
  const d = Math.floor(h / 24)
  return h % 24 ? `${d}d ${h % 24}h` : `${d}d`
}

/** Items that run now, the longest running first. */
export function runningNow(items: ActivityItem[]): ActivityItem[] {
  return items
    .filter(isRunning)
    .sort((a, b) => (a.startTimestamp ?? a.timestamp).localeCompare(b.startTimestamp ?? b.timestamp))
}

/** Room right of "now" while following, so running bars' ends stay visible */
export function padFor(span: number): number {
  return Math.max(30_000, span * 0.025)
}

/** Window anchored to `now` (plus right padding) spanning `span` ms. */
export function followWindow(span: number, now: number): TimeWindow {
  const end = now + padFor(span)
  return { start: end - span, end }
}

const ACTIVE_CI_STATUSES = new Set([
  'in_progress',
  'running',
  'queued',
  'waiting',
  'requested',
  'pending',
  'created',
  'preparing',
  'waiting_for_resource',
  'scheduled',
  'blocked',
])
const QUEUED_CI_STATUSES = new Set([
  'queued',
  'waiting',
  'requested',
  'pending',
  'created',
  'preparing',
  'waiting_for_resource',
  'scheduled',
  'blocked',
])

/**
 * Builds the activity stream for a single repo by filtering workspace/local activity items to
 * `repo` and supplementing with repo-specific `detail` (workflow runs, unreleased commits,
 * releases), `runs` (agent runs), and open PRs/issues when not already represented.
 */
export function mergeRepoActivityItems(
  repo: RepoRecord,
  activityItems: ActivityItem[],
  detail?: RepoDetail | null,
  runs: AgentRunRecord[] = [],
): ActivityItem[] {
  const fullLower = repo.fullName.toLowerCase()
  const out: ActivityItem[] = []

  const seenIds = new Set<string>()
  const seenUrls = new Set<string>()
  const seenCommitShas = new Set<string>()
  const seenReleaseTags = new Set<string>()
  const seenRunIds = new Set<string>()

  const track = (it: ActivityItem) => {
    seenIds.add(it.id)
    if (it.url) seenUrls.add(it.url)
    if (it.runId) seenRunIds.add(it.runId)
    if (it.kind === 'release' && it.ref) seenReleaseTags.add(it.ref)
    if (it.commits) {
      for (const c of it.commits) seenCommitShas.add(c.sha.slice(0, 7).toLowerCase())
    }
  }

  for (const it of activityItems) {
    if (it.repoKey !== repo.key && it.repoFullName.toLowerCase() !== fullLower) continue
    if (seenIds.has(it.id)) continue
    track(it)
    out.push(it)
  }

  // Supplement with Agent runs for this repo
  for (const run of runs) {
    if (run.repoKey !== repo.key) continue
    if (seenRunIds.has(run.id) || seenIds.has(`run:${run.id}`)) continue
    const active = run.status === 'starting' || run.status === 'running' || run.status === 'waiting'
    const tone: ActivityItem['tone'] =
      run.status === 'completed'
        ? 'success'
        : run.status === 'failed'
          ? 'danger'
          : run.status === 'waiting'
            ? 'warning'
            : 'violet'
    const item: ActivityItem = {
      id: `run:${run.id}`,
      kind: 'agent_run',
      timestamp: run.updatedAt || run.createdAt,
      repoKey: repo.key,
      repoFullName: run.repoFullName || repo.fullName,
      accountId: repo.accountId,
      actor: run.t3EnvironmentLabel ? `${run.runnerLabel} (${run.t3EnvironmentLabel})` : run.runnerLabel,
      isBot: false,
      action: `${run.runnerKind.toUpperCase()} run · ${run.status}`,
      title: run.title,
      subtitle: run.lastMessagePreview || run.error || null,
      url: repo.url,
      tone,
      runId: run.id,
      startTimestamp: run.createdAt,
      endTimestamp: active ? null : run.updatedAt || run.createdAt,
      status: active ? 'running' : 'done',
      source: 'agent_runs',
    }
    track(item)
    out.push(item)
  }

  if (detail) {
    // Supplement workflow runs (e.g. for repos outside activity's top-30 poll)
    for (const run of detail.workflowRuns) {
      const ghRunId = `ghrun:${run.id}`
      if (seenIds.has(ghRunId) || (run.url && seenUrls.has(run.url))) continue
      const status = run.status.toLowerCase()
      const conclusion = run.conclusion?.toLowerCase() ?? null
      const active = !conclusion && ACTIVE_CI_STATUSES.has(status)
      const tone: ActivityItem['tone'] =
        conclusion === 'failure' || conclusion === 'timed_out' || conclusion === 'startup_failure'
          ? 'danger'
          : conclusion === 'success'
            ? 'success'
            : active
              ? 'warning'
              : 'neutral'
      const item: ActivityItem = {
        id: ghRunId,
        kind: 'ci',
        timestamp: run.updatedAt || run.createdAt,
        repoKey: repo.key,
        repoFullName: repo.fullName,
        accountId: repo.accountId,
        actor: repo.owner,
        isBot: false,
        action: conclusion ? `workflow ${conclusion}` : `workflow ${status}`,
        title: `${run.name} #${run.runNumber}`,
        subtitle: run.displayTitle && run.displayTitle !== run.name ? run.displayTitle : null,
        url: run.url,
        ref: run.headBranch || repo.defaultBranch,
        tone,
        startTimestamp: run.createdAt || null,
        endTimestamp: active ? null : run.updatedAt || run.createdAt,
        status: active ? (QUEUED_CI_STATUSES.has(status) ? 'queued' : 'running') : 'done',
        source: 'github_runs',
      }
      track(item)
      out.push(item)
    }

    // Supplement unreleased commits
    for (const c of detail.unreleasedCommits) {
      const short = c.shortOid.slice(0, 7).toLowerCase()
      if (seenCommitShas.has(short) || (c.url && seenUrls.has(c.url))) continue
      const item: ActivityItem = {
        id: `detail:commit:${repo.key}:${short}`,
        kind: 'commit',
        timestamp: c.committedDate,
        repoKey: repo.key,
        repoFullName: repo.fullName,
        accountId: repo.accountId,
        actor: c.author || repo.owner,
        isBot: false,
        action: 'committed',
        title: c.headline,
        url: c.url,
        ref: repo.defaultBranch,
        tone: 'info',
        commits: [{ sha: c.shortOid, message: c.headline, url: c.url }],
        source: 'snapshot',
      }
      track(item)
      out.push(item)
    }

    // Supplement recent releases
    for (const rel of detail.recentReleases) {
      if (seenReleaseTags.has(rel.tagName) || (rel.url && seenUrls.has(rel.url))) continue
      const item: ActivityItem = {
        id: `detail:rel:${repo.key}:${rel.tagName}`,
        kind: 'release',
        timestamp: rel.publishedAt,
        repoKey: repo.key,
        repoFullName: repo.fullName,
        accountId: repo.accountId,
        actor: repo.owner,
        isBot: false,
        action: 'published release',
        title: rel.name && rel.name !== rel.tagName ? `${rel.tagName} — ${rel.name}` : rel.tagName,
        subtitle: rel.isPrerelease ? 'prerelease' : null,
        url: rel.url,
        ref: rel.tagName,
        tone: 'success',
        source: 'snapshot',
      }
      track(item)
      out.push(item)
    }
  }

  // Supplement open PRs & issues if activity snapshot hasn't loaded them yet
  for (const pr of repo.openPrs) {
    if (seenUrls.has(pr.url)) continue
    const item: ActivityItem = {
      id: `snap:pr:${repo.fullName}#${pr.number}`,
      kind: 'pr',
      timestamp: pr.updatedAt,
      repoKey: repo.key,
      repoFullName: repo.fullName,
      accountId: repo.accountId,
      actor: pr.author,
      isBot: pr.isBot,
      action: pr.isDraft ? `draft PR #${pr.number}` : `open PR #${pr.number}`,
      title: pr.title,
      url: pr.url,
      tone: 'info',
      source: 'snapshot',
    }
    track(item)
    out.push(item)
  }

  for (const iss of repo.openIssues) {
    if (seenUrls.has(iss.url)) continue
    const item: ActivityItem = {
      id: `snap:iss:${repo.fullName}#${iss.number}`,
      kind: 'issue',
      timestamp: iss.updatedAt,
      repoKey: repo.key,
      repoFullName: repo.fullName,
      accountId: repo.accountId,
      actor: iss.author,
      isBot: false,
      action: `open issue #${iss.number}`,
      title: iss.title,
      url: iss.url,
      tone: 'warning',
      source: 'snapshot',
    }
    track(item)
    out.push(item)
  }

  out.sort((a, b) => b.timestamp.localeCompare(a.timestamp))
  return out
}

/** From when on each repo's CI runs are loaded; `now` for a repo without any. */
export function runsLoadedSince(missing: readonly MissingRuns[], now: number): Map<string, number> {
  return new Map(missing.map((m) => [m.repoKey, parse(m.before) ?? now]))
}

/** Says which CI runs the timeline doesn't have, or null when it has all. */
export function missingRunsText(
  missing: readonly MissingRuns[],
  labelOf: (repoKey: string) => string = (key) => key,
  formatTime: (iso: string) => string = (iso) =>
    new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }),
): string | null {
  if (missing.length === 0) return null
  const parts = missing.map((m) =>
    m.before ? `${labelOf(m.repoKey)} before ${formatTime(m.before)}` : `${labelOf(m.repoKey)} (none)`,
  )
  const shown = parts.slice(0, 5).join(', ')
  return `CI runs not loaded: ${shown}${parts.length > 5 ? ` and ${parts.length - 5} more repos` : ''}`
}
