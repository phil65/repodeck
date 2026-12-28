/** Plain JSON-serializable mirror of ACP v2 `QuotaMeter` (without `_meta: Record<string, unknown>`). */
export interface QuotaMeter {
  meterId: string
  label?: string | null
  usedPercent?: number | null
  used?: number | null
  limit?: number | null
  remaining?: number | null
  unit?: string | null
  window?: string | null
  resetsAt?: string | null
  status?: string | null
}

/** Plain JSON-serializable mirror of ACP v2 `QuotaPool`. */
export interface QuotaPool {
  poolId: string
  label?: string | null
  description?: string | null
  state?: string | null
  /** The pool's usage page, as the agent names it: http(s) only, opened by a click */
  url?: string | null
  meters: QuotaMeter[]
}

export interface QuotaStatusResponse {
  pools: QuotaPool[]
}

export type RunnerQuotaProbeStatus = 'ok' | 'unsupported' | 'error' | 'never_checked'

export type QuotaSourceKind = 'acp' | 't3'

export interface RunnerQuotaSnapshot {
  runnerId: string
  runnerLabel: string
  transport: 'http-sse' | 'websocket' | 'stdio' | 't3'
  status: RunnerQuotaProbeStatus
  /** Agent name/version from ACP initialize response, when available. */
  agentName?: string | null
  agentVersion?: string | null
  pools: QuotaPool[]
  checkedAt: string | null
  error?: string | null
}

export interface QuotaHistoryPoint {
  timestamp: string
  runnerId: string
  shortUsedPct: number | null
  longUsedPct: number | null
  longResetsAt: string | null
}

export type QuotaPolicyMode = 'pacing' | 'end-of-window'

export interface QuotaPolicyConfig {
  /** Strictly either-or quota source so overlapping Claude/Codex accounts are never duplicated. */
  quotaSource: QuotaSourceKind
  /** Always false in Phase 1 (dry-run preview & manual dispatch only). */
  autoDispatch: boolean
  mode: QuotaPolicyMode
  /** Target utilization % for the 7-day window before reset (default 85). */
  targetWeeklyPct: number
  /** Safety ceiling % for the 5-hour window to keep headroom for interactive work (default 65). */
  shortWindowCeilingPct: number
  /** Hours before 7-day reset to consider end-of-window sweep (default 24). */
  endWindowHours: number
  /** Minimum surplus % before recommending queued work (default 12). */
  minSurplusPct: number
  /** Max items recommended in one batch (default 3). */
  maxRecommendedBatch: number
  /** Minutes between optional passive background quota polls (default 15). */
  pollIntervalMinutes: number
}

export const DEFAULT_QUOTA_POLICY: QuotaPolicyConfig = {
  quotaSource: 'acp',
  autoDispatch: false,
  mode: 'pacing',
  targetWeeklyPct: 85,
  shortWindowCeilingPct: 65,
  endWindowHours: 24,
  minSurplusPct: 12,
  maxRecommendedBatch: 3,
  pollIntervalMinutes: 15,
}

export interface WindowAssessment {
  poolId: string
  poolLabel: string
  meterId: string
  label: string
  usedPercent: number
  windowHours: number | null
  resetsAt: string | null
  hoursToReset: number | null
  elapsedPct: number | null
  status: string | null
}

export type QuotaVerdictState =
  | 'no_data'
  | 'exhausted'
  | 'blocked_short_window'
  | 'blocked_weekly_cap'
  | 'surplus_ready'
  | 'on_pace'
  | 'ahead_of_pace'

export interface QuotaVerdict {
  runnerId: string
  runnerLabel: string
  state: QuotaVerdictState
  shortWindow: WindowAssessment | null
  longWindow: WindowAssessment | null
  /** Expected long-window utilization % on a linear curve toward targetWeeklyPct. */
  expectedLongPct: number | null
  /** Estimated unused surplus % available to burn safely. */
  surplusPct: number
  /** Remaining headroom % in the short window before hitting shortWindowCeilingPct. */
  shortHeadroomPct: number | null
  /** Approximate number of short windows remaining before the long window resets. */
  remainingShortWindows: number | null
  recommendedRuns: number
  summary: string
}

export interface QuotaOverviewResponse {
  snapshots: RunnerQuotaSnapshot[]
  verdicts: QuotaVerdict[]
  history: QuotaHistoryPoint[]
  policy: QuotaPolicyConfig
  checkedAt: string
}

export type WorkQueueSource = 'manual' | 'watcher' | 'deps' | 'manifest-task'
export type WorkQueuePriority = 'high' | 'normal' | 'low'
export type WorkQueueStatus = 'queued' | 'dispatched' | 'done' | 'skipped'

export interface WorkQueueItem {
  id: string
  source: WorkQueueSource
  repoKey: string
  repoFullName?: string | null
  localPath?: string | null
  title: string
  prompt: string
  priority: WorkQueuePriority
  status: WorkQueueStatus
  preferredRunnerId?: string | null
  watcherId?: string | null
  taskId?: string | null
  /** Optional key used to avoid enqueueing the same drifted watcher/repo twice. */
  dedupeKey?: string | null
  lastRunId?: string | null
  createdAt: string
  updatedAt: string
}

export interface SuggestedQueueCandidate {
  dedupeKey: string
  source: 'watcher' | 'deps'
  repoKey: string
  repoFullName: string
  localPath?: string | null
  title: string
  subtitle: string
  prompt: string
  priority: WorkQueuePriority
  watcherId?: string | null
  alreadyQueued: boolean
}

export interface WorkQueueResponse {
  items: WorkQueueItem[]
  suggestions: SuggestedQueueCandidate[]
}
