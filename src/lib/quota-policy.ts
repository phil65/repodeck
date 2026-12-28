import type {
  QuotaMeter,
  QuotaPolicyConfig,
  QuotaPool,
  QuotaVerdict,
  RunnerQuotaSnapshot,
  WindowAssessment,
} from './quota-types'

const EXCLUDED_SURPLUS_POOL_IDS = new Set(['extra_usage', 'credits', 'overage'])
const MAX_QUOTA_READING_AGE_MS = 60 * 60 * 1000

/**
 * Parses an ISO 8601 duration (e.g. `PT5H`, `PT300M`, `P7D`, `P1W`, `P1M`, `P1DT12H`)
 * into hours. Returns `null` if unparseable or zero.
 */
export function parseIsoDurationHours(raw?: string | null): number | null {
  if (!raw || typeof raw !== 'string') return null
  const s = raw.trim().toUpperCase()
  const m = s.match(
    /^P(?:(\d+(?:\.\d+)?)Y)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)W)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/,
  )
  if (!m) return null
  const years = Number(m[1] ?? 0)
  const months = Number(m[2] ?? 0)
  const weeks = Number(m[3] ?? 0)
  const days = Number(m[4] ?? 0)
  const hours = Number(m[5] ?? 0)
  const mins = Number(m[6] ?? 0)
  const secs = Number(m[7] ?? 0)
  const total = years * 365 * 24 + months * 30 * 24 + weeks * 7 * 24 + days * 24 + hours + mins / 60 + secs / 3600
  return total > 0 ? total : null
}

function inferWindowHours(meter: QuotaMeter): number | null {
  const fromIso = parseIsoDurationHours(meter.window)
  if (fromIso !== null) return fromIso
  const id = meter.meterId.toLowerCase()
  if (id.includes('five_hour') || id.includes('5h')) return 5
  if (id.includes('seven_day') || id.includes('weekly') || id.includes('7d')) return 168
  if (id.includes('daily') || id.includes('24h')) return 24
  return null
}

function toWindowAssessment(pool: QuotaPool, meter: QuotaMeter, nowMs: number): WindowAssessment | null {
  if (typeof meter.usedPercent !== 'number' || !Number.isFinite(meter.usedPercent)) {
    return null
  }
  const windowHours = inferWindowHours(meter)
  let hoursToReset: number | null = null
  let elapsedPct: number | null = null
  if (meter.resetsAt) {
    const resetMs = Date.parse(meter.resetsAt)
    if (Number.isFinite(resetMs)) {
      if (resetMs <= nowMs) {
        return null
      }
      hoursToReset = (resetMs - nowMs) / (1000 * 60 * 60)
      if (windowHours && windowHours > 0) {
        const elapsedHours = Math.min(windowHours, Math.max(0, windowHours - hoursToReset))
        elapsedPct = Math.round((elapsedHours / windowHours) * 1000) / 10
      }
    }
  }
  return {
    poolId: pool.poolId,
    poolLabel: pool.label ?? pool.poolId,
    meterId: meter.meterId,
    label: meter.label ?? meter.meterId,
    usedPercent: Math.round(meter.usedPercent * 10) / 10,
    windowHours,
    resetsAt: meter.resetsAt ?? null,
    hoursToReset: hoursToReset !== null ? Math.round(hoursToReset * 10) / 10 : null,
    elapsedPct,
    status: meter.status ?? null,
  }
}

/**
 * Extracts the primary short window (e.g. 5-hour / primary) and long window (e.g. 7-day / secondary)
 * from ACP quota pools, ignoring paid overage / credits pools.
 */
export function extractPrimaryWindows(
  pools: readonly QuotaPool[],
  nowMs = Date.now(),
): {
  primaryPool: QuotaPool | null
  shortWindow: WindowAssessment | null
  longWindow: WindowAssessment | null
} {
  const candidatePools = pools.filter((p) => !EXCLUDED_SURPLUS_POOL_IDS.has(p.poolId.toLowerCase()))
  if (candidatePools.length === 0) {
    return { primaryPool: null, shortWindow: null, longWindow: null }
  }

  // Prefer the main plan pool (`plan`, `codex`, or the first pool with >= 2 meters, else first pool)
  const primaryPool =
    candidatePools.find((p) => p.poolId === 'plan') ??
    candidatePools.find((p) => p.poolId === 'codex') ??
    candidatePools.find((p) => p.meters.length >= 2) ??
    candidatePools[0]!

  const assessments = primaryPool.meters
    .map((m) => toWindowAssessment(primaryPool, m, nowMs))
    .filter((a): a is WindowAssessment => a !== null)

  let shortWindow: WindowAssessment | null = null
  let longWindow: WindowAssessment | null = null

  for (const a of assessments) {
    const hrs = a.windowHours
    if (a.meterId === 'five_hour' || (hrs !== null && hrs <= 24)) {
      if (!shortWindow || (hrs ?? 999) < (shortWindow.windowHours ?? 999)) {
        shortWindow = a
      }
    } else if (a.meterId === 'seven_day' || (hrs !== null && hrs > 24 && hrs <= 720)) {
      if (!longWindow || (hrs ?? 0) > (longWindow.windowHours ?? 0)) {
        longWindow = a
      }
    }
  }

  // Fallback for pools whose meters don't declare ISO windows (e.g. generic primary/secondary)
  if (!shortWindow && !longWindow && assessments.length > 0) {
    if (assessments.length === 1) {
      longWindow = assessments[0]!
    } else {
      shortWindow = assessments[0]!
      longWindow = assessments[1]!
    }
  }

  return { primaryPool, shortWindow, longWindow }
}

export function formatDurationCompact(hours: number | null): string {
  if (hours === null || !Number.isFinite(hours)) return '—'
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))}m`
  if (hours < 48) return `${Math.round(hours * 10) / 10}h`
  const days = Math.floor(hours / 24)
  const remH = Math.round(hours - days * 24)
  return remH > 0 ? `${days}d ${remH}h` : `${days}d`
}

/**
 * Pure dry-run token-maxxing evaluator.
 * Never triggers runs — computes surplus headroom, pacing curve, and safe batch recommendations.
 */
export function evaluateQuotaPolicy(
  snapshot: RunnerQuotaSnapshot,
  policy: QuotaPolicyConfig,
  nowMs = Date.now(),
): QuotaVerdict {
  const { primaryPool, shortWindow, longWindow } = extractPrimaryWindows(snapshot.pools, nowMs)

  const hasResetWindow =
    snapshot.status === 'ok' &&
    Boolean(
      primaryPool?.meters.some((m) => {
        if (!m.resetsAt) return false
        const resetMs = Date.parse(m.resetsAt)
        return Number.isFinite(resetMs) && resetMs <= nowMs
      }),
    )

  const checkedMs = snapshot.checkedAt ? Date.parse(snapshot.checkedAt) : Number.NaN
  const readingAgeMs = Number.isFinite(checkedMs) ? nowMs - checkedMs : null
  const isStaleReading = snapshot.status === 'ok' && readingAgeMs !== null && readingAgeMs > MAX_QUOTA_READING_AGE_MS

  if (snapshot.status === 'ok' && (hasResetWindow || isStaleReading)) {
    const reason = hasResetWindow
      ? 'Quota reading is from before the last window reset — refresh quotas for current headroom.'
      : `Quota reading is ${formatDurationCompact((readingAgeMs ?? 0) / (1000 * 60 * 60))} old — refresh quotas before dispatching.`
    return {
      runnerId: snapshot.runnerId,
      runnerLabel: snapshot.runnerLabel,
      state: 'no_data',
      shortWindow,
      longWindow,
      expectedLongPct: null,
      surplusPct: 0,
      shortHeadroomPct: null,
      remainingShortWindows: null,
      recommendedRuns: 0,
      summary: reason,
    }
  }

  if (snapshot.status !== 'ok' || (!shortWindow && !longWindow)) {
    const reason =
      snapshot.status === 'unsupported'
        ? 'Runner does not advertise ACP quota status.'
        : snapshot.status === 'error'
          ? `Quota probe failed: ${snapshot.error ?? 'unreachable'}`
          : snapshot.status === 'never_checked'
            ? 'Not probed yet — click Refresh Quotas.'
            : 'No plan quota windows reported (API-key or unmetered account).'
    return {
      runnerId: snapshot.runnerId,
      runnerLabel: snapshot.runnerLabel,
      state: 'no_data',
      shortWindow: null,
      longWindow: null,
      expectedLongPct: null,
      surplusPct: 0,
      shortHeadroomPct: null,
      remainingShortWindows: null,
      recommendedRuns: 0,
      summary: reason,
    }
  }

  const shortHeadroomPct = shortWindow
    ? Math.max(0, Math.round((policy.shortWindowCeilingPct - shortWindow.usedPercent) * 10) / 10)
    : null

  const shortWindowHours = shortWindow?.windowHours ?? 5
  const remainingShortWindows =
    longWindow?.hoursToReset != null && shortWindowHours > 0
      ? Math.max(1, Math.ceil(longWindow.hoursToReset / shortWindowHours))
      : null

  const expectedLongPct =
    longWindow?.elapsedPct != null
      ? Math.round(Math.min(policy.targetWeeklyPct, (longWindow.elapsedPct / 100) * policy.targetWeeklyPct) * 10) / 10
      : null

  // 1. Check hard exhaustion first (never burn paid extra_usage)
  const isExhausted =
    primaryPool?.state === 'exhausted' ||
    shortWindow?.status === 'exceeded' ||
    longWindow?.status === 'exceeded' ||
    (shortWindow !== null && shortWindow.usedPercent >= 100) ||
    (longWindow !== null && longWindow.usedPercent >= 100)

  if (isExhausted) {
    const resetHint =
      shortWindow && shortWindow.usedPercent >= 100 && shortWindow.hoursToReset != null
        ? `5h resets in ${formatDurationCompact(shortWindow.hoursToReset)}`
        : longWindow?.hoursToReset != null
          ? `7d resets in ${formatDurationCompact(longWindow.hoursToReset)}`
          : 'wait for next reset'
    return {
      runnerId: snapshot.runnerId,
      runnerLabel: snapshot.runnerLabel,
      state: 'exhausted',
      shortWindow,
      longWindow,
      expectedLongPct,
      surplusPct: 0,
      shortHeadroomPct: 0,
      remainingShortWindows,
      recommendedRuns: 0,
      summary: `Plan quota exhausted (${resetHint}) — extra usage is never used for background work.`,
    }
  }

  // 2. Check short-window safety ceiling (keep interactive headroom)
  if (shortWindow && shortWindow.usedPercent >= policy.shortWindowCeilingPct) {
    const resetHint =
      shortWindow.hoursToReset != null ? ` (resets in ${formatDurationCompact(shortWindow.hoursToReset)})` : ''
    return {
      runnerId: snapshot.runnerId,
      runnerLabel: snapshot.runnerLabel,
      state: 'blocked_short_window',
      shortWindow,
      longWindow,
      expectedLongPct,
      surplusPct: 0,
      shortHeadroomPct: 0,
      remainingShortWindows,
      recommendedRuns: 0,
      summary: `Short window at ${shortWindow.usedPercent}% (above ${policy.shortWindowCeilingPct}% safety cap${resetHint}) — holding headroom for interactive work.`,
    }
  }

  // 3. Check weekly/long-window target ceiling
  if (longWindow && longWindow.usedPercent >= policy.targetWeeklyPct) {
    return {
      runnerId: snapshot.runnerId,
      runnerLabel: snapshot.runnerLabel,
      state: 'blocked_weekly_cap',
      shortWindow,
      longWindow,
      expectedLongPct,
      surplusPct: 0,
      shortHeadroomPct,
      remainingShortWindows,
      recommendedRuns: 0,
      summary: `Weekly window at ${longWindow.usedPercent}% (at or above ${policy.targetWeeklyPct}% target) — no surplus to burn.`,
    }
  }

  // 4. Compute surplus according to mode
  let surplusPct = 0
  const inEndWindow = longWindow?.hoursToReset != null && longWindow.hoursToReset <= policy.endWindowHours

  if (longWindow) {
    const totalLeftToTarget = Math.max(0, policy.targetWeeklyPct - longWindow.usedPercent)
    if (policy.mode === 'end-of-window') {
      surplusPct = inEndWindow ? totalLeftToTarget : 0
    } else {
      // Pacing mode: surplus relative to linear burndown curve, escalating to full remaining budget in end-window
      const pacingSurplus = expectedLongPct !== null ? Math.max(0, expectedLongPct - longWindow.usedPercent) : 0
      surplusPct = inEndWindow ? Math.max(pacingSurplus, totalLeftToTarget) : pacingSurplus
    }
  } else if (shortWindow) {
    // Only a short window exists (e.g. a 5h-only provider): treat headroom near end of window as surplus
    const shortEnd =
      shortWindow.hoursToReset != null && shortWindow.hoursToReset <= 1.5
        ? Math.max(0, policy.shortWindowCeilingPct - shortWindow.usedPercent)
        : 0
    surplusPct = shortEnd
  }

  surplusPct = Math.round(surplusPct * 10) / 10

  if (surplusPct >= policy.minSurplusPct) {
    const bySurplus = Math.max(1, Math.floor(surplusPct / 12))
    const byShort =
      shortHeadroomPct !== null ? Math.max(1, Math.floor(shortHeadroomPct / 15)) : policy.maxRecommendedBatch
    const recommendedRuns = Math.min(policy.maxRecommendedBatch, bySurplus, byShort)

    const longDesc = longWindow
      ? `7d at ${longWindow.usedPercent}%${
          longWindow.hoursToReset != null ? ` (${formatDurationCompact(longWindow.hoursToReset)} left)` : ''
        }${expectedLongPct != null ? ` vs ${expectedLongPct}% pace` : ''}`
      : ''
    const shortDesc = shortWindow ? `5h at ${shortWindow.usedPercent}% (cap ${policy.shortWindowCeilingPct}%)` : ''
    const joined = [longDesc, shortDesc].filter(Boolean).join('; ')

    return {
      runnerId: snapshot.runnerId,
      runnerLabel: snapshot.runnerLabel,
      state: 'surplus_ready',
      shortWindow,
      longWindow,
      expectedLongPct,
      surplusPct,
      shortHeadroomPct,
      remainingShortWindows,
      recommendedRuns,
      summary: `Surplus ready (~${surplusPct}% unused) — ${joined} → safe to run up to ${recommendedRuns} queued item${recommendedRuns === 1 ? '' : 's'}.`,
    }
  }

  // More used than the line to the weekly target allows by now: that is not "on pace", though nothing is blocked yet.
  const aheadPct =
    policy.mode === 'pacing' && longWindow && expectedLongPct !== null ? longWindow.usedPercent - expectedLongPct : 0
  if (longWindow && aheadPct >= policy.minSurplusPct) {
    return {
      runnerId: snapshot.runnerId,
      runnerLabel: snapshot.runnerLabel,
      state: 'ahead_of_pace',
      shortWindow,
      longWindow,
      expectedLongPct,
      surplusPct,
      shortHeadroomPct,
      remainingShortWindows,
      recommendedRuns: 0,
      summary: `Ahead of pace (${longWindow.usedPercent}% used vs ${expectedLongPct}% ideal pace) — no surplus to burn, the weekly target of ${policy.targetWeeklyPct}% comes early at this rate.`,
    }
  }

  const paceNote =
    policy.mode === 'end-of-window' && longWindow?.hoursToReset != null
      ? `Waiting for last ${policy.endWindowHours}h before reset (${formatDurationCompact(longWindow.hoursToReset)} left).`
      : longWindow && expectedLongPct !== null
        ? `On pace (${longWindow.usedPercent}% used vs ${expectedLongPct}% ideal pace, min surplus ${policy.minSurplusPct}%).`
        : 'Quota is on pace — no surplus to burn right now.'

  return {
    runnerId: snapshot.runnerId,
    runnerLabel: snapshot.runnerLabel,
    state: 'on_pace',
    shortWindow,
    longWindow,
    expectedLongPct,
    surplusPct,
    shortHeadroomPct,
    remainingShortWindows,
    recommendedRuns: 0,
    summary: paceNote,
  }
}
