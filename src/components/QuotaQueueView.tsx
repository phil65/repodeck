import { useMutation, useQueryClient } from '@tanstack/react-query'
import {
  Bot,
  Check,
  CheckCircle2,
  ExternalLink,
  Gauge,
  ListChecks,
  Loader2,
  Package,
  Play,
  Plus,
  Radar,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import {
  enqueueWorkItemFn,
  markQueueItemStatusFn,
  refreshQuotasFn,
  removeWorkQueueItemFn,
  saveQuotaPolicyFn,
  updateWorkQueueItemFn,
} from '../functions/quota'
import {
  evaluateQuotaPolicy,
  formatDurationCompact,
} from '../lib/quota-policy'
import type {
  QuotaHistoryPoint,
  QuotaOverviewResponse,
  QuotaPolicyConfig,
  QuotaVerdict,
  QuotaVerdictState,
  RunnerQuotaSnapshot,
  SuggestedQueueCandidate,
  WorkQueueItem,
  WorkQueuePriority,
  WorkQueueResponse,
} from '../lib/quota-types'
import type { DispatchDraft } from '../lib/runner-types'
import type { RepoRecord } from '../lib/types'
import { cn, formatRelativeTime } from '../lib/utils'
import { ProviderBudgetsSection } from './ProviderBudgetsSection'

interface QuotaQueueViewProps {
  quota: QuotaOverviewResponse | undefined
  queue: WorkQueueResponse | undefined
  repos: RepoRecord[]
  isLoadingQuota: boolean
  isLoadingQueue: boolean
  onDispatch: (draft: DispatchDraft) => void
  onOpenRun: (runId: string) => void
  onOpenRunnersSettings: () => void
}

const VERDICT_META: Record<
  QuotaVerdictState,
  { label: string; badgeClass: string; borderClass: string }
> = {
  surplus_ready: {
    label: 'Surplus Ready',
    badgeClass: 'bg-emerald-500/20 text-emerald-300 ring-1 ring-emerald-500/30',
    borderClass: 'border-emerald-500/25',
  },
  on_pace: {
    label: 'On Pace',
    badgeClass: 'bg-sky-500/15 text-sky-300 ring-1 ring-sky-500/25',
    borderClass: 'border-white/8',
  },
  blocked_short_window: {
    label: '5h Cap Holding',
    badgeClass: 'bg-amber-500/20 text-amber-300 ring-1 ring-amber-500/30',
    borderClass: 'border-amber-500/25',
  },
  blocked_weekly_cap: {
    label: 'Weekly Target Hit',
    badgeClass: 'bg-indigo-500/20 text-indigo-300 ring-1 ring-indigo-500/30',
    borderClass: 'border-white/8',
  },
  exhausted: {
    label: 'Exhausted',
    badgeClass: 'bg-rose-500/20 text-rose-300 ring-1 ring-rose-500/30',
    borderClass: 'border-rose-500/30',
  },
  no_data: {
    label: 'No Quota Data',
    badgeClass: 'bg-white/8 text-slate-400',
    borderClass: 'border-white/8',
  },
}

const PRIORITY_BADGE: Record<WorkQueuePriority, string> = {
  high: 'bg-rose-500/20 text-rose-300',
  normal: 'bg-sky-500/15 text-sky-300',
  low: 'bg-white/8 text-slate-400',
}

function MeterBar({
  label,
  usedPercent,
  markerPct,
  markerTitle,
  capPct,
  capTitle,
  resetsAt,
  hoursToReset,
  accent,
}: {
  label: string
  usedPercent: number
  markerPct?: number | null
  markerTitle?: string
  capPct?: number | null
  capTitle?: string
  resetsAt?: string | null
  hoursToReset?: number | null
  accent: 'sky' | 'violet' | 'emerald' | 'amber' | 'rose'
}) {
  const clamped = Math.max(0, Math.min(100, usedPercent))
  const barColor =
    usedPercent >= 95
      ? 'bg-rose-500'
      : accent === 'violet'
        ? 'bg-violet-500'
        : accent === 'emerald'
          ? 'bg-emerald-500'
          : accent === 'amber'
            ? 'bg-amber-400'
            : accent === 'rose'
              ? 'bg-rose-500'
              : 'bg-sky-500'

  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between text-[11px]">
        <span className="font-medium text-slate-300">{label}</span>
        <div className="flex items-center gap-2 font-mono text-[11px]">
          <span className="font-semibold text-white">{usedPercent.toFixed(0)}%</span>
          {hoursToReset != null && (
            <span
              className="text-slate-400"
              title={resetsAt ? `Resets at ${new Date(resetsAt).toLocaleString()}` : undefined}
            >
              resets in {formatDurationCompact(hoursToReset)}
            </span>
          )}
        </div>
      </div>
      <div className="relative h-2 w-full overflow-hidden rounded-full bg-white/8">
        <div
          className={cn('h-full rounded-full transition-all duration-300', barColor)}
          style={{ width: `${clamped}%` }}
        />
        {capPct != null && capPct > 0 && capPct < 100 && (
          <div
            className="absolute top-0 bottom-0 w-0.5 bg-amber-300/80"
            style={{ left: `${capPct}%` }}
            title={capTitle}
          />
        )}
        {markerPct != null && markerPct > 0 && markerPct <= 100 && (
          <div
            className="absolute top-0 bottom-0 w-0.5 bg-white/80"
            style={{ left: `${markerPct}%` }}
            title={markerTitle}
          />
        )}
      </div>
    </div>
  )
}

function MiniSparkline({ points }: { points: QuotaHistoryPoint[] }) {
  if (points.length < 2) return null
  const w = 180
  const h = 34
  const pad = 2
  const toPath = (pick: (p: QuotaHistoryPoint) => number | null) => {
    const valid: Array<{ idx: number; val: number }> = []
    points.forEach((p, idx) => {
      const v = pick(p)
      if (v !== null) valid.push({ idx, val: Math.max(0, Math.min(100, v)) })
    })
    if (valid.length < 2) return null
    const span = Math.max(1, points.length - 1)
    return valid
      .map(({ idx, val }, i) => {
        const x = pad + (idx / span) * (w - pad * 2)
        const y = h - pad - (val / 100) * (h - pad * 2)
        return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`
      })
      .join(' ')
  }

  const longPath = toPath((p) => p.longUsedPct)
  const shortPath = toPath((p) => p.shortUsedPct)
  if (!longPath && !shortPath) return null

  return (
    <div className="flex items-center justify-between gap-3 rounded-lg bg-[#0b0e14]/70 px-2.5 py-1.5">
      <div className="text-[10px] text-slate-500">
        <div>Burn history</div>
        <div className="font-mono text-slate-400">{points.length} samples</div>
      </div>
      <svg width={w} height={h} className="shrink-0 overflow-visible">
        <line x1={0} y1={h / 2} x2={w} y2={h / 2} stroke="rgba(255,255,255,0.06)" strokeDasharray="2 2" />
        {shortPath && (
          <path d={shortPath} fill="none" stroke="#a78bfa" strokeWidth={1.25} strokeOpacity={0.65} />
        )}
        {longPath && <path d={longPath} fill="none" stroke="#38bdf8" strokeWidth={1.75} />}
      </svg>
    </div>
  )
}

function RunnerQuotaCard({
  snapshot,
  verdict,
  policy,
  history,
  nextQueuedItem,
  onRunNext,
}: {
  snapshot: RunnerQuotaSnapshot
  verdict: QuotaVerdict
  policy: QuotaPolicyConfig
  history: QuotaHistoryPoint[]
  nextQueuedItem: WorkQueueItem | null
  onRunNext: (item: WorkQueueItem) => void
}) {
  const meta = VERDICT_META[verdict.state]
  const extraPools = snapshot.pools.filter(
    (p) =>
      p.poolId !== verdict.shortWindow?.poolId && p.poolId !== verdict.longWindow?.poolId,
  )
  // The page of the pool the verdict is about; another pool links its own only when it differs
  const usagePage = snapshot.pools.find((p) => p.url && !extraPools.includes(p))?.url ?? null

  return (
    <div
      className={cn(
        'flex flex-col justify-between gap-3 rounded-xl border bg-[#111622] p-4',
        meta.borderClass,
      )}
    >
      <div className="space-y-3">
        {/* Card header */}
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <Bot className="h-4 w-4 shrink-0 text-violet-400" />
              <span className="truncate text-sm font-semibold text-white">
                {snapshot.runnerLabel}
              </span>
              <span className="rounded bg-white/8 px-1.5 py-0.5 font-mono text-[10px] text-slate-400">
                {snapshot.transport}
              </span>
              {usagePage && (
                <a
                  href={usagePage}
                  target="_blank"
                  rel="noopener noreferrer"
                  title="Usage page"
                  className="shrink-0 text-slate-500 hover:text-slate-200"
                >
                  <ExternalLink className="h-3 w-3" />
                </a>
              )}
            </div>
            <div className="mt-0.5 flex items-center gap-2 text-[11px] text-slate-500">
              {snapshot.agentName && (
                <span className="font-mono text-slate-400">
                  {snapshot.agentName}
                  {snapshot.agentVersion ? ` ${snapshot.agentVersion}` : ''}
                </span>
              )}
              {snapshot.checkedAt && (
                <span>checked {formatRelativeTime(snapshot.checkedAt)}</span>
              )}
            </div>
          </div>
          <span
            className={cn(
              'shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold',
              meta.badgeClass,
            )}
          >
            {meta.label}
          </span>
        </div>

        {/* Primary two-window meters */}
        {(verdict.shortWindow || verdict.longWindow) && (
          <div className="space-y-2.5">
            {verdict.shortWindow && (
              <MeterBar
                label={verdict.shortWindow.label}
                usedPercent={verdict.shortWindow.usedPercent}
                capPct={policy.shortWindowCeilingPct}
                capTitle={`5h safety cap: ${policy.shortWindowCeilingPct}%`}
                resetsAt={verdict.shortWindow.resetsAt}
                hoursToReset={verdict.shortWindow.hoursToReset}
                accent={
                  verdict.shortWindow.usedPercent >= policy.shortWindowCeilingPct
                    ? 'amber'
                    : 'violet'
                }
              />
            )}
            {verdict.longWindow && (
              <MeterBar
                label={verdict.longWindow.label}
                usedPercent={verdict.longWindow.usedPercent}
                markerPct={verdict.expectedLongPct}
                markerTitle={
                  verdict.expectedLongPct != null
                    ? `Ideal linear pace: ${verdict.expectedLongPct}%`
                    : undefined
                }
                capPct={policy.targetWeeklyPct}
                capTitle={`Weekly target: ${policy.targetWeeklyPct}%`}
                resetsAt={verdict.longWindow.resetsAt}
                hoursToReset={verdict.longWindow.hoursToReset}
                accent={verdict.state === 'surplus_ready' ? 'emerald' : 'sky'}
              />
            )}
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-slate-500">
              {verdict.expectedLongPct != null && (
                <span>
                  Ideal pace: <span className="font-mono text-slate-300">{verdict.expectedLongPct}%</span>
                </span>
              )}
              {verdict.surplusPct > 0 && (
                <span>
                  Surplus: <span className="font-mono text-emerald-300">+{verdict.surplusPct}%</span>
                </span>
              )}
              {verdict.remainingShortWindows != null && (
                <span>
                  ~<span className="font-mono text-slate-300">{verdict.remainingShortWindows}</span>{' '}
                  short windows left
                </span>
              )}
            </div>
          </div>
        )}

        {/* Secondary pools (per-model weekly, extra usage, credits) */}
        {extraPools.length > 0 && (
          <div className="space-y-1 border-t border-white/6 pt-2">
            {extraPools.map((pool) => {
              const firstMeter = pool.meters[0]
              return (
                <div
                  key={pool.poolId}
                  className="flex items-center justify-between gap-2 text-[11px]"
                >
                  <span className="truncate text-slate-400">
                    {pool.label ?? pool.poolId}
                    {pool.description ? ` · ${pool.description}` : ''}
                    {pool.url && pool.url !== usagePage && (
                      <a
                        href={pool.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        title="Usage page"
                        className="ml-1 inline-flex align-middle text-slate-500 hover:text-slate-200"
                      >
                        <ExternalLink className="h-2.5 w-2.5" />
                      </a>
                    )}
                  </span>
                  <span className="shrink-0 font-mono text-[10px] text-slate-300">
                    {firstMeter?.usedPercent != null
                      ? `${Math.round(firstMeter.usedPercent)}%`
                      : firstMeter?.remaining != null
                        ? `${firstMeter.remaining} ${firstMeter.unit ?? ''}`.trim()
                        : (pool.state ?? '—')}
                    {firstMeter?.used != null && firstMeter?.limit != null && firstMeter?.unit
                      ? ` (${firstMeter.used}/${firstMeter.limit} ${firstMeter.unit})`
                      : ''}
                  </span>
                </div>
              )
            })}
          </div>
        )}

        <MiniSparkline points={history} />
      </div>

      {/* Dry-run verdict footer */}
      <div
        className={cn(
          'rounded-lg border px-3 py-2 text-[11px]',
          verdict.state === 'surplus_ready'
            ? 'border-emerald-500/25 bg-emerald-500/10 text-emerald-200'
            : verdict.state === 'exhausted'
              ? 'border-rose-500/25 bg-rose-500/10 text-rose-200'
              : verdict.state === 'blocked_short_window'
                ? 'border-amber-500/25 bg-amber-500/10 text-amber-200'
                : 'border-white/6 bg-[#0b0e14]/70 text-slate-300',
        )}
      >
        <p className="leading-relaxed">{verdict.summary}</p>
        {verdict.state === 'surplus_ready' && nextQueuedItem && (
          <button
            type="button"
            onClick={() => onRunNext(nextQueuedItem)}
            className="mt-2 inline-flex items-center gap-1.5 rounded-md bg-emerald-500/25 px-2.5 py-1 text-[11px] font-semibold text-emerald-100 transition hover:bg-emerald-500/35"
          >
            <Play className="h-3 w-3" />
            Run next queued: {nextQueuedItem.title}
          </button>
        )}
      </div>
    </div>
  )
}

export function QuotaQueueView({
  quota,
  queue,
  repos,
  isLoadingQuota,
  isLoadingQueue,
  onDispatch,
  onOpenRun,
  onOpenRunnersSettings,
}: QuotaQueueViewProps) {
  const queryClient = useQueryClient()
  const [showPolicy, setShowPolicy] = useState(false)
  const [showAddForm, setShowAddForm] = useState(false)
  const [showHistory, setShowHistory] = useState(false)

  // Local policy draft for live dry-run preview before saving
  const [draftPolicy, setDraftPolicy] = useState<QuotaPolicyConfig | null>(null)
  const activePolicy = draftPolicy ?? quota?.policy

  useEffect(() => {
    if (quota?.policy && !draftPolicy) {
      setDraftPolicy(quota.policy)
    }
  }, [quota?.policy, draftPolicy])

  // Manual queue form state
  const [newRepoKey, setNewRepoKey] = useState('')
  const [newTitle, setNewTitle] = useState('')
  const [newPrompt, setNewPrompt] = useState('')
  const [newPriority, setNewPriority] = useState<WorkQueuePriority>('normal')

  const refreshMutation = useMutation({
    mutationFn: () => refreshQuotasFn(),
    onSuccess: (data) => {
      queryClient.setQueryData(['quota-overview'], data)
    },
  })

  const savePolicyMutation = useMutation({
    mutationFn: (patch: Partial<QuotaPolicyConfig>) => saveQuotaPolicyFn({ data: patch }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['quota-overview'] })
    },
  })

  const enqueueMutation = useMutation({
    mutationFn: (payload: Parameters<typeof enqueueWorkItemFn>[0]['data']) =>
      enqueueWorkItemFn({ data: payload }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['work-queue'] })
    },
  })

  const updateItemMutation = useMutation({
    mutationFn: (payload: {
      id: string
      patch: { priority?: WorkQueuePriority; status?: WorkQueueItem['status'] }
    }) => updateWorkQueueItemFn({ data: payload }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['work-queue'] })
    },
  })

  const markStatusMutation = useMutation({
    mutationFn: (payload: { id: string; status: WorkQueueItem['status'] }) =>
      markQueueItemStatusFn({ data: payload }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['work-queue'] })
    },
  })

  const removeItemMutation = useMutation({
    mutationFn: (id: string) => removeWorkQueueItemFn({ data: { id } }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['work-queue'] })
    },
  })

  // Live recomputed verdicts when user tweaks policy sliders
  const liveVerdicts = useMemo(() => {
    if (!quota || !activePolicy) return []
    return quota.snapshots.map((snap) => evaluateQuotaPolicy(snap, activePolicy))
  }, [quota, activePolicy])

  const historyByRunner = useMemo(() => {
    const map = new Map<string, QuotaHistoryPoint[]>()
    for (const pt of quota?.history ?? []) {
      const arr = map.get(pt.runnerId) ?? []
      arr.push(pt)
      map.set(pt.runnerId, arr)
    }
    return map
  }, [quota?.history])

  const queuedItems = useMemo(
    () => (queue?.items ?? []).filter((i) => i.status === 'queued'),
    [queue?.items],
  )
  const pastItems = useMemo(
    () => (queue?.items ?? []).filter((i) => i.status !== 'queued'),
    [queue?.items],
  )
  const openSuggestions = useMemo(
    () => (queue?.suggestions ?? []).filter((s) => !s.alreadyQueued),
    [queue?.suggestions],
  )

  const handleDispatchQueueItem = (item: WorkQueueItem) => {
    const matchedRepo = repos.find((r) => r.key.toLowerCase() === item.repoKey.toLowerCase())
    onDispatch({
      repoKey: item.repoKey,
      repoFullName: item.repoFullName ?? matchedRepo?.fullName ?? item.repoKey,
      repoUrl: matchedRepo?.url ?? null,
      localPath: item.localPath ?? matchedRepo?.local?.localPath ?? null,
      watcherId: item.watcherId ?? null,
      taskId: item.taskId ?? null,
      queueItemId: item.id,
      kind:
        item.source === 'watcher'
          ? 'sync'
          : item.source === 'deps'
            ? 'deps'
            : 'repo',
      title: item.title,
      prompt: item.prompt,
    })
  }

  const handleAddManual = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!newRepoKey.trim() || !newTitle.trim() || !newPrompt.trim()) return
    const matched = repos.find((r) => r.key.toLowerCase() === newRepoKey.trim().toLowerCase())
    await enqueueMutation.mutateAsync({
      source: 'manual',
      repoKey: matched?.key ?? newRepoKey.trim(),
      repoFullName: matched?.fullName ?? newRepoKey.trim(),
      localPath: matched?.local?.localPath ?? null,
      title: newTitle.trim(),
      prompt: newPrompt.trim(),
      priority: newPriority,
    })
    setNewTitle('')
    setNewPrompt('')
    setShowAddForm(false)
  }

  const handleEnqueueCandidate = (cand: SuggestedQueueCandidate) => {
    enqueueMutation.mutate({
      source: cand.source,
      repoKey: cand.repoKey,
      repoFullName: cand.repoFullName,
      localPath: cand.localPath ?? null,
      title: cand.title,
      prompt: cand.prompt,
      priority: cand.priority,
      watcherId: cand.watcherId ?? null,
      dedupeKey: cand.dedupeKey,
    })
  }

  const cyclePriority = (item: WorkQueueItem) => {
    const next: WorkQueuePriority =
      item.priority === 'high' ? 'normal' : item.priority === 'normal' ? 'low' : 'high'
    updateItemMutation.mutate({ id: item.id, patch: { priority: next } })
  }

  const policyDirty =
    draftPolicy &&
    quota?.policy &&
    JSON.stringify(draftPolicy) !== JSON.stringify(quota.policy)

  const switchSourceMutation = useMutation({
    mutationFn: async (quotaSource: QuotaPolicyConfig['quotaSource']) => {
      await saveQuotaPolicyFn({ data: { quotaSource } })
      return refreshQuotasFn()
    },
    onSuccess: (data) => {
      setDraftPolicy(data.policy)
      queryClient.setQueryData(['quota-overview'], data)
    },
  })

  const activeSource = activePolicy?.quotaSource ?? 'acp'

  return (
    <div className="space-y-6">
      {/* Top Banner */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-white/8 bg-[#111622] px-4 py-3">
        <div className="flex items-center gap-3">
          <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-emerald-500/15 text-emerald-300">
            <Gauge className="h-5 w-5" />
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-semibold text-white">Quota &amp; Work Queue</h2>
              <span className="inline-flex items-center gap-1 rounded-full bg-white/8 px-2 py-0.5 font-mono text-[10px] text-slate-300">
                <ShieldCheck className="h-3 w-3 text-emerald-400" />
                Auto-dispatch: OFF (preview &amp; manual run only)
              </span>
            </div>
            <p className="mt-0.5 text-xs text-slate-400">
              Tracks 5-hour &amp; 7-day plan windows from either ACP or T3 Network (never mixed),
              computes surplus headroom, and stages deferred tasks.
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {/* Either-or Quota Source toggle */}
          <div
            className="inline-flex items-center rounded-lg border border-white/10 bg-[#0b0e14] p-0.5 text-[11px]"
            title="Choose a single quota source to avoid duplicating overlapping accounts"
          >
            <button
              type="button"
              disabled={switchSourceMutation.isPending}
              onClick={() => activeSource !== 'acp' && switchSourceMutation.mutate('acp')}
              className={cn(
                'rounded-md px-2.5 py-1 font-medium transition',
                activeSource === 'acp'
                  ? 'bg-sky-500/25 text-sky-200'
                  : 'text-slate-400 hover:text-slate-200',
              )}
            >
              ACP
            </button>
            <button
              type="button"
              disabled={switchSourceMutation.isPending}
              onClick={() => activeSource !== 't3' && switchSourceMutation.mutate('t3')}
              className={cn(
                'rounded-md px-2.5 py-1 font-medium transition',
                activeSource === 't3'
                  ? 'bg-violet-500/25 text-violet-200'
                  : 'text-slate-400 hover:text-slate-200',
              )}
            >
              T3 Network
            </button>
          </div>
          <button
            type="button"
            onClick={() => setShowPolicy((v) => !v)}
            className={cn(
              'inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition',
              showPolicy
                ? 'border-sky-500/40 bg-sky-500/20 text-sky-200'
                : 'border-white/10 bg-[#0b0e14] text-slate-300 hover:border-white/20',
            )}
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
            Pacing Policy
          </button>
          <button
            type="button"
            disabled={refreshMutation.isPending || switchSourceMutation.isPending}
            onClick={() => refreshMutation.mutate()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-sky-500/20 px-3 py-1.5 text-xs font-medium text-sky-200 transition hover:bg-sky-500/30 disabled:opacity-50"
          >
            <RefreshCw
              className={cn(
                'h-3.5 w-3.5',
                (refreshMutation.isPending || switchSourceMutation.isPending) && 'animate-spin',
              )}
            />
            {refreshMutation.isPending || switchSourceMutation.isPending
              ? `Probing ${activeSource === 't3' ? 'T3' : 'ACP'}...`
              : 'Refresh Quotas'}
          </button>
        </div>
      </div>

      {/* Collapsible Pacing Policy Tuner */}
      {showPolicy && draftPolicy && (
        <div className="rounded-xl border border-sky-500/25 bg-[#111622] p-4 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-xs font-semibold uppercase tracking-wider text-sky-300">
                Two-Window Pacing Policy (Dry-Run Preview)
              </h3>
              <p className="mt-0.5 text-[11px] text-slate-400">
                Tweaking values updates runner verdicts immediately. Auto-dispatch remains disabled
                in Phase 1.
              </p>
            </div>
            <div className="flex items-center gap-2">
              {policyDirty && (
                <button
                  type="button"
                  disabled={savePolicyMutation.isPending}
                  onClick={() => savePolicyMutation.mutate(draftPolicy)}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500/25 px-3 py-1.5 text-xs font-semibold text-emerald-100 hover:bg-emerald-500/35"
                >
                  {savePolicyMutation.isPending ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Check className="h-3.5 w-3.5" />
                  )}
                  Save Policy
                </button>
              )}
              <button
                type="button"
                onClick={() => setShowPolicy(false)}
                className="rounded-md p-1 text-slate-400 hover:bg-white/10 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>

          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
            <label className="space-y-1 text-xs">
              <span className="block text-[11px] font-medium text-slate-300">Strategy mode</span>
              <select
                value={draftPolicy.mode}
                onChange={(e) =>
                  setDraftPolicy({
                    ...draftPolicy,
                    mode: e.target.value as QuotaPolicyConfig['mode'],
                  })
                }
                className="w-full rounded-lg border border-white/10 bg-[#0b0e14] px-2.5 py-1.5 text-xs text-slate-100 outline-none focus:border-sky-500/50"
              >
                <option value="pacing">Linear pacing curve</option>
                <option value="end-of-window">End-of-window only</option>
              </select>
            </label>

            <label className="space-y-1 text-xs">
              <div className="flex justify-between text-[11px]">
                <span className="text-slate-300">Weekly target</span>
                <span className="font-mono text-sky-300">{draftPolicy.targetWeeklyPct}%</span>
              </div>
              <input
                type="range"
                min={30}
                max={98}
                value={draftPolicy.targetWeeklyPct}
                onChange={(e) =>
                  setDraftPolicy({ ...draftPolicy, targetWeeklyPct: Number(e.target.value) })
                }
                className="w-full accent-sky-500"
              />
            </label>

            <label className="space-y-1 text-xs">
              <div className="flex justify-between text-[11px]">
                <span className="text-slate-300">5h safety cap</span>
                <span className="font-mono text-amber-300">
                  {draftPolicy.shortWindowCeilingPct}%
                </span>
              </div>
              <input
                type="range"
                min={20}
                max={90}
                value={draftPolicy.shortWindowCeilingPct}
                onChange={(e) =>
                  setDraftPolicy({
                    ...draftPolicy,
                    shortWindowCeilingPct: Number(e.target.value),
                  })
                }
                className="w-full accent-amber-400"
              />
            </label>

            <label className="space-y-1 text-xs">
              <div className="flex justify-between text-[11px]">
                <span className="text-slate-300">End-window sweep</span>
                <span className="font-mono text-emerald-300">{draftPolicy.endWindowHours}h</span>
              </div>
              <input
                type="range"
                min={4}
                max={72}
                step={2}
                value={draftPolicy.endWindowHours}
                onChange={(e) =>
                  setDraftPolicy({ ...draftPolicy, endWindowHours: Number(e.target.value) })
                }
                className="w-full accent-emerald-400"
              />
            </label>

            <label className="space-y-1 text-xs">
              <div className="flex justify-between text-[11px]">
                <span className="text-slate-300">Min surplus trigger</span>
                <span className="font-mono text-violet-300">{draftPolicy.minSurplusPct}%</span>
              </div>
              <input
                type="range"
                min={5}
                max={40}
                value={draftPolicy.minSurplusPct}
                onChange={(e) =>
                  setDraftPolicy({ ...draftPolicy, minSurplusPct: Number(e.target.value) })
                }
                className="w-full accent-violet-400"
              />
            </label>
          </div>
        </div>
      )}

      {/* Runner Quota Cards */}
      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
            {activeSource === 't3' ? 'T3 Network Provider Quotas' : 'ACP Runner Quotas'}
          </h3>
          {quota?.checkedAt && (
            <span className="text-[11px] text-slate-500">
              Evaluated {formatRelativeTime(quota.checkedAt)}
            </span>
          )}
        </div>

        {isLoadingQuota && !quota ? (
          <div className="flex items-center gap-2 rounded-xl border border-white/8 bg-[#111622] p-6 text-xs text-slate-400">
            <Loader2 className="h-4 w-4 animate-spin text-sky-400" />
            Loading quota snapshots...
          </div>
        ) : (quota?.snapshots.length ?? 0) === 0 ? (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-dashed border-white/15 bg-[#111622]/60 p-5">
            <div className="text-xs text-slate-400">
              {activeSource === 't3' ? (
                <>
                  No paired T3 Network hubs configured yet. Pair a T3 hub and click{' '}
                  <span className="font-semibold text-slate-200">Enable Quota</span> to track
                  Claude Code, Codex, and Antigravity limits.
                </>
              ) : (
                <>
                  No enabled ACP runners configured yet. Add an ACP runner (or switch source to{' '}
                  <span className="font-semibold text-violet-300">T3 Network</span> above) to track
                  5h &amp; 7d plan quotas.
                </>
              )}
            </div>
            <button
              type="button"
              onClick={onOpenRunnersSettings}
              className="rounded-lg bg-violet-500/20 px-3 py-1.5 text-xs font-medium text-violet-200 hover:bg-violet-500/30"
            >
              Configure Runners
            </button>
          </div>
        ) : (
          <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
            {quota!.snapshots.map((snap, idx) => (
              <RunnerQuotaCard
                key={snap.runnerId}
                snapshot={snap}
                verdict={liveVerdicts[idx] ?? quota!.verdicts[idx]!}
                policy={activePolicy ?? quota!.policy}
                history={historyByRunner.get(snap.runnerId) ?? []}
                nextQueuedItem={queuedItems[0] ?? null}
                onRunNext={handleDispatchQueueItem}
              />
            ))}
          </div>
        )}
      </section>

      <ProviderBudgetsSection />

      {/* Work Queue + Suggested Candidates */}
      <div className="grid gap-5 lg:grid-cols-12">
        {/* Work Queue (7 cols) */}
        <section className="space-y-3 lg:col-span-7">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <ListChecks className="h-4 w-4 text-sky-400" />
              <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                Deferred Work Queue
              </h3>
              <span className="rounded-full bg-white/8 px-2 py-0.5 font-mono text-[10px] text-slate-300">
                {queuedItems.length} queued
              </span>
            </div>
            <button
              type="button"
              onClick={() => setShowAddForm((v) => !v)}
              className="inline-flex items-center gap-1 rounded-lg bg-sky-500/20 px-2.5 py-1 text-xs font-medium text-sky-200 hover:bg-sky-500/30"
            >
              <Plus className="h-3.5 w-3.5" />
              Add Task
            </button>
          </div>

          {showAddForm && (
            <form
              onSubmit={handleAddManual}
              className="space-y-2.5 rounded-xl border border-sky-500/30 bg-[#111622] p-3.5 text-xs"
            >
              <div className="grid gap-2.5 sm:grid-cols-3">
                <div className="sm:col-span-2">
                  <label className="mb-1 block text-[11px] text-slate-400">Repository</label>
                  <input
                    list="repodeck-queue-repos"
                    required
                    placeholder="e.g. phil65/agentpool"
                    value={newRepoKey}
                    onChange={(e) => setNewRepoKey(e.target.value)}
                    className="w-full rounded-lg border border-white/10 bg-[#0b0e14] px-2.5 py-1.5 text-xs text-white outline-none focus:border-sky-500/50"
                  />
                  <datalist id="repodeck-queue-repos">
                    {repos.map((r) => (
                      <option key={r.key} value={r.key}>
                        {r.fullName}
                      </option>
                    ))}
                  </datalist>
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-slate-400">Priority</label>
                  <select
                    value={newPriority}
                    onChange={(e) => setNewPriority(e.target.value as WorkQueuePriority)}
                    className="w-full rounded-lg border border-white/10 bg-[#0b0e14] px-2.5 py-1.5 text-xs text-white outline-none focus:border-sky-500/50"
                  >
                    <option value="high">High</option>
                    <option value="normal">Normal</option>
                    <option value="low">Low</option>
                  </select>
                </div>
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-slate-400">Title</label>
                <input
                  required
                  placeholder="Short summary (e.g. Audit parser edge-case tests)"
                  value={newTitle}
                  onChange={(e) => setNewTitle(e.target.value)}
                  className="w-full rounded-lg border border-white/10 bg-[#0b0e14] px-2.5 py-1.5 text-xs text-white outline-none focus:border-sky-500/50"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-slate-400">Agent Prompt</label>
                <textarea
                  required
                  rows={3}
                  placeholder="Describe what the agent should inspect, change, and verify..."
                  value={newPrompt}
                  onChange={(e) => setNewPrompt(e.target.value)}
                  className="w-full rounded-lg border border-white/10 bg-[#0b0e14] px-2.5 py-1.5 text-xs text-white outline-none focus:border-sky-500/50"
                />
              </div>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowAddForm(false)}
                  className="rounded-lg bg-white/8 px-2.5 py-1 text-xs text-slate-300 hover:bg-white/12"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={enqueueMutation.isPending}
                  className="rounded-lg bg-sky-500 px-3 py-1 text-xs font-semibold text-slate-950 hover:bg-sky-400 disabled:opacity-50"
                >
                  {enqueueMutation.isPending ? 'Adding...' : 'Enqueue Task'}
                </button>
              </div>
            </form>
          )}

          {isLoadingQueue && !queue ? (
            <div className="flex items-center gap-2 rounded-xl border border-white/8 bg-[#111622] p-5 text-xs text-slate-400">
              <Loader2 className="h-4 w-4 animate-spin text-sky-400" />
              Loading work queue...
            </div>
          ) : queuedItems.length === 0 ? (
            <div className="rounded-xl border border-dashed border-white/12 bg-[#111622]/50 p-6 text-center text-xs text-slate-400">
              No tasks queued yet. Add a manual task above or pull drifted watchers / outdated deps
              from the suggestions panel on the right.
            </div>
          ) : (
            <div className="space-y-2">
              {queuedItems.map((item) => (
                <div
                  key={item.id}
                  className="rounded-xl border border-white/8 bg-[#111622] p-3 transition hover:border-white/15"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => cyclePriority(item)}
                          title="Click to cycle priority (high / normal / low)"
                          className={cn(
                            'rounded px-1.5 py-0.5 font-mono text-[10px] uppercase',
                            PRIORITY_BADGE[item.priority],
                          )}
                        >
                          {item.priority}
                        </button>
                        <span className="rounded bg-white/6 px-1.5 py-0.5 font-mono text-[10px] text-slate-400">
                          {item.source}
                        </span>
                        <span className="font-mono text-[11px] text-sky-300">{item.repoKey}</span>
                      </div>
                      <div className="mt-1 text-xs font-semibold text-white">{item.title}</div>
                      <p className="mt-0.5 line-clamp-2 text-[11px] text-slate-400">
                        {item.prompt}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        onClick={() => handleDispatchQueueItem(item)}
                        className="inline-flex items-center gap-1 rounded-lg bg-emerald-500/20 px-2.5 py-1 text-[11px] font-semibold text-emerald-200 hover:bg-emerald-500/30"
                        title="Open Dispatch Modal pre-filled with this queued task"
                      >
                        <Play className="h-3 w-3" />
                        Run
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          markStatusMutation.mutate({ id: item.id, status: 'done' })
                        }
                        className="rounded-lg p-1.5 text-slate-400 hover:bg-white/10 hover:text-emerald-300"
                        title="Mark done"
                      >
                        <CheckCircle2 className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => removeItemMutation.mutate(item.id)}
                        className="rounded-lg p-1.5 text-slate-400 hover:bg-rose-500/15 hover:text-rose-300"
                        title="Remove from queue"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Dispatched / Done history */}
          {pastItems.length > 0 && (
            <div className="pt-2">
              <button
                type="button"
                onClick={() => setShowHistory((v) => !v)}
                className="text-[11px] font-medium text-slate-400 hover:text-slate-200"
              >
                {showHistory ? 'Hide' : 'Show'} dispatched &amp; completed ({pastItems.length})
              </button>
              {showHistory && (
                <div className="mt-2 space-y-1.5">
                  {pastItems.slice(0, 20).map((item) => (
                    <div
                      key={item.id}
                      className="flex items-center justify-between gap-2 rounded-lg border border-white/6 bg-[#0b0e14]/70 px-3 py-2 text-[11px]"
                    >
                      <div className="min-w-0 flex-1">
                        <span
                          className={cn(
                            'mr-2 rounded px-1.5 py-0.5 font-mono text-[10px]',
                            item.status === 'dispatched'
                              ? 'bg-violet-500/20 text-violet-300'
                              : item.status === 'done'
                                ? 'bg-emerald-500/15 text-emerald-300'
                                : 'bg-white/8 text-slate-400',
                          )}
                        >
                          {item.status}
                        </span>
                        <span className="font-mono text-slate-400">{item.repoKey}</span>
                        <span className="mx-1.5 text-slate-600">·</span>
                        <span className="text-slate-200">{item.title}</span>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        {item.lastRunId && (
                          <button
                            type="button"
                            onClick={() => onOpenRun(item.lastRunId!)}
                            className="inline-flex items-center gap-1 rounded bg-violet-500/20 px-2 py-0.5 text-[10px] text-violet-200 hover:bg-violet-500/30"
                          >
                            <ExternalLink className="h-2.5 w-2.5" />
                            Run
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() =>
                            markStatusMutation.mutate({ id: item.id, status: 'queued' })
                          }
                          className="text-[10px] text-slate-400 hover:text-sky-300"
                        >
                          Re-queue
                        </button>
                        <button
                          type="button"
                          onClick={() => removeItemMutation.mutate(item.id)}
                          className="p-0.5 text-slate-500 hover:text-rose-300"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </section>

        {/* Suggested Candidates (5 cols) */}
        <section className="space-y-3 lg:col-span-5">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Sparkles className="h-4 w-4 text-amber-400" />
              <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                Suggested Candidates
              </h3>
              <span className="rounded-full bg-white/8 px-2 py-0.5 font-mono text-[10px] text-slate-400">
                {openSuggestions.length}
              </span>
            </div>
          </div>

          {openSuggestions.length === 0 ? (
            <div className="rounded-xl border border-white/8 bg-[#111622]/60 p-5 text-xs text-slate-400">
              All drifted watchers and outdated-dep repos are already queued (or everything is up to
              date!).
            </div>
          ) : (
            <div className="max-h-[540px] space-y-2 overflow-y-auto pr-1">
              {openSuggestions.map((cand) => (
                <div
                  key={cand.dedupeKey}
                  className="flex items-start justify-between gap-2.5 rounded-xl border border-white/8 bg-[#111622] p-3"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 text-[10px]">
                      {cand.source === 'watcher' ? (
                        <Radar className="h-3 w-3 text-amber-400" />
                      ) : (
                        <Package className="h-3 w-3 text-sky-400" />
                      )}
                      <span className="font-mono text-slate-400">{cand.repoKey}</span>
                      <span
                        className={cn(
                          'rounded px-1 py-0.2 font-mono uppercase',
                          PRIORITY_BADGE[cand.priority],
                        )}
                      >
                        {cand.priority}
                      </span>
                    </div>
                    <div className="mt-1 truncate text-xs font-medium text-white">
                      {cand.title}
                    </div>
                    <div className="mt-0.5 text-[11px] text-slate-400">{cand.subtitle}</div>
                  </div>
                  <button
                    type="button"
                    disabled={enqueueMutation.isPending}
                    onClick={() => handleEnqueueCandidate(cand)}
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-white/10 bg-[#0b0e14] px-2.5 py-1 text-[11px] font-medium text-slate-200 transition hover:border-sky-500/40 hover:bg-sky-500/15 hover:text-sky-200"
                  >
                    <Plus className="h-3 w-3" />
                    Queue
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  )
}
