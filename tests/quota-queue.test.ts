import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { evaluateQuotaPolicy, extractPrimaryWindows, parseIsoDurationHours } from '../src/lib/quota-policy'
import { DEFAULT_QUOTA_POLICY, type RunnerQuotaSnapshot } from '../src/lib/quota-types'
import { enqueueWorkItem, listWorkQueueItems, removeWorkQueueItem, updateWorkQueueItem } from '../src/server/queue'
import { loadQuotaPolicy, normalizePools, saveQuotaPolicy } from '../src/server/quota'
import { t3ProviderLimitsToQuotaPools } from '../src/server/t3-native'

const NOW = Date.parse('2026-12-13T12:00:00Z')

function claudeSnapshot(opts: {
  fiveHourPct: number
  fiveHourResetHours?: number
  sevenDayPct: number
  sevenDayResetHours: number
  planState?: 'available' | 'exhausted'
  extraUsageAvailable?: boolean
}): RunnerQuotaSnapshot {
  return {
    runnerId: 'r-claude',
    runnerLabel: 'Claude Code ACP',
    transport: 'http-sse',
    status: 'ok',
    agentName: 'agentpool',
    agentVersion: '0.10.0',
    checkedAt: new Date(NOW).toISOString(),
    pools: [
      {
        poolId: 'plan',
        label: 'Plan usage',
        state: opts.planState ?? 'available',
        meters: [
          {
            meterId: 'five_hour',
            label: '5-hour limit',
            usedPercent: opts.fiveHourPct,
            window: 'PT5H',
            resetsAt: new Date(NOW + (opts.fiveHourResetHours ?? 3) * 3600 * 1000).toISOString(),
            status: opts.fiveHourPct >= 100 ? 'exceeded' : 'ok',
          },
          {
            meterId: 'seven_day',
            label: 'Weekly limit',
            usedPercent: opts.sevenDayPct,
            window: 'P7D',
            resetsAt: new Date(NOW + opts.sevenDayResetHours * 3600 * 1000).toISOString(),
            status: opts.sevenDayPct >= 100 ? 'exceeded' : 'ok',
          },
        ],
      },
      ...(opts.extraUsageAvailable
        ? [
            {
              poolId: 'extra_usage',
              label: 'Extra usage',
              state: 'available',
              meters: [
                {
                  meterId: 'monthly_cap',
                  label: 'Monthly spend limit',
                  usedPercent: 10,
                  used: 5,
                  limit: 50,
                  unit: 'USD',
                  window: 'P1M',
                },
              ],
            },
          ]
        : []),
    ],
  }
}

describe('ACP v2 quota policy math', () => {
  test('parseIsoDurationHours parses hours, days, weeks, minutes', () => {
    expect(parseIsoDurationHours('PT5H')).toBe(5)
    expect(parseIsoDurationHours('PT300M')).toBe(5)
    expect(parseIsoDurationHours('P7D')).toBe(168)
    expect(parseIsoDurationHours('P1W')).toBe(168)
    expect(parseIsoDurationHours('P1DT12H')).toBe(36)
    expect(parseIsoDurationHours('invalid')).toBeNull()
  })

  test('pacing mode flags surplus_ready when well behind linear curve and 5h has headroom', () => {
    // Day 5.5 of 7 (36h remaining -> ~78.6% elapsed -> ideal ~66.8% at 85% target), actual 30%
    const snap = claudeSnapshot({
      fiveHourPct: 15,
      sevenDayPct: 30,
      sevenDayResetHours: 36,
    })
    const verdict = evaluateQuotaPolicy(snap, DEFAULT_QUOTA_POLICY, NOW)
    expect(verdict.state).toBe('surplus_ready')
    expect(verdict.surplusPct).toBeGreaterThan(30)
    expect(verdict.recommendedRuns).toBeGreaterThanOrEqual(2)
    expect(verdict.remainingShortWindows).toBe(8)
  })

  test('blocks when 5h window exceeds safety ceiling even with huge 7d surplus', () => {
    const snap = claudeSnapshot({
      fiveHourPct: 72,
      sevenDayPct: 20,
      sevenDayResetHours: 10,
    })
    const verdict = evaluateQuotaPolicy(snap, DEFAULT_QUOTA_POLICY, NOW)
    expect(verdict.state).toBe('blocked_short_window')
    expect(verdict.recommendedRuns).toBe(0)
  })

  test('never treats extra_usage as surplus when plan is exhausted', () => {
    const snap = claudeSnapshot({
      fiveHourPct: 100,
      sevenDayPct: 45,
      sevenDayResetHours: 20,
      planState: 'exhausted',
      extraUsageAvailable: true,
    })
    const verdict = evaluateQuotaPolicy(snap, DEFAULT_QUOTA_POLICY, NOW)
    expect(verdict.state).toBe('exhausted')
    expect(verdict.recommendedRuns).toBe(0)
    expect(verdict.summary).toContain('extra usage')
  })

  test('far more used than the pace allows is ahead of pace, not on pace', () => {
    // 74 % used with 131 of 168 hours left: the line to the 85 % target stands at about 19 %
    const ahead = evaluateQuotaPolicy(
      claudeSnapshot({ fiveHourPct: 10, sevenDayPct: 74, sevenDayResetHours: 131 }),
      DEFAULT_QUOTA_POLICY,
      NOW,
    )
    expect(ahead.state).toBe('ahead_of_pace')
    expect(ahead.recommendedRuns).toBe(0)
    expect(ahead.summary).toContain('Ahead of pace (74% used')
    // A little over the line is still on pace
    const near = evaluateQuotaPolicy(
      claudeSnapshot({ fiveHourPct: 10, sevenDayPct: 25, sevenDayResetHours: 131 }),
      DEFAULT_QUOTA_POLICY,
      NOW,
    )
    expect(near.state).toBe('on_pace')
  })

  test('end-of-window mode stays on_pace until within endWindowHours of reset', () => {
    const policy = { ...DEFAULT_QUOTA_POLICY, mode: 'end-of-window' as const, endWindowHours: 24 }
    const earlySnap = claudeSnapshot({
      fiveHourPct: 10,
      sevenDayPct: 10,
      sevenDayResetHours: 60,
    })
    expect(evaluateQuotaPolicy(earlySnap, policy, NOW).state).toBe('on_pace')

    const lateSnap = claudeSnapshot({
      fiveHourPct: 10,
      sevenDayPct: 40,
      sevenDayResetHours: 18,
    })
    const lateVerdict = evaluateQuotaPolicy(lateSnap, policy, NOW)
    expect(lateVerdict.state).toBe('surplus_ready')
    expect(lateVerdict.surplusPct).toBe(45)
  })

  test('extractPrimaryWindows supports Codex primary/secondary pools and ignores credits', () => {
    const { shortWindow, longWindow } = extractPrimaryWindows(
      [
        {
          poolId: 'codex',
          label: 'Codex',
          state: 'available',
          meters: [
            { meterId: 'primary', label: '5-hour limit', usedPercent: 22, window: 'PT5H' },
            { meterId: 'secondary', label: 'Weekly limit', usedPercent: 48, window: 'P7D' },
          ],
        },
        {
          poolId: 'credits',
          label: 'Credits',
          state: 'available',
          meters: [{ meterId: 'balance', remaining: 500, unit: 'credits' }],
        },
      ],
      NOW,
    )
    expect(shortWindow?.meterId).toBe('primary')
    expect(longWindow?.meterId).toBe('secondary')
  })
})

describe("a pool's usage page (QuotaPool.url)", () => {
  test('only an absolute http(s) link is kept', () => {
    const urls = normalizePools([
      { poolId: 'a', meters: [], url: 'https://example.com/usage' },
      { poolId: 'b', meters: [], url: 'javascript:alert(1)' },
      { poolId: 'c', meters: [], url: '/settings' },
      { poolId: 'd', meters: [] },
    ]).map((p) => p.url)
    expect(urls).toEqual(['https://example.com/usage', null, null, null])
  })
})

describe('Work queue & quota policy persistence', () => {
  let tmpCacheDir = ''
  const origCacheDir = process.env.REPODECK_CACHE_DIR
  const origRoot = process.env.REPODECK_ROOT

  beforeAll(async () => {
    tmpCacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'repodeck-queue-test-'))
    process.env.REPODECK_CACHE_DIR = tmpCacheDir
    process.env.REPODECK_ROOT = tmpCacheDir
  })

  afterAll(async () => {
    if (origCacheDir === undefined) delete process.env.REPODECK_CACHE_DIR
    else process.env.REPODECK_CACHE_DIR = origCacheDir
    if (origRoot === undefined) delete process.env.REPODECK_ROOT
    else process.env.REPODECK_ROOT = origRoot
    await fs.rm(tmpCacheDir, { recursive: true, force: true })
  })

  test('enqueues, deduplicates active items, sorts by priority, updates, and removes', async () => {
    const low = await enqueueWorkItem({
      source: 'manual',
      repoKey: 'phil65/repodeck',
      title: 'Low priority cleanup',
      prompt: 'Clean up old comments',
      priority: 'low',
    })
    const high = await enqueueWorkItem({
      source: 'watcher',
      repoKey: 'phil65/aclientp',
      title: 'Sync ACP spec',
      prompt: 'Sync to latest ACP spec',
      priority: 'high',
      dedupeKey: 'watcher:aclientp::acp:v2.1',
    })
    const dup = await enqueueWorkItem({
      source: 'watcher',
      repoKey: 'phil65/aclientp',
      title: 'Sync ACP spec',
      prompt: 'Sync to latest ACP spec',
      priority: 'high',
      dedupeKey: 'watcher:aclientp::acp:v2.1',
    })
    expect(dup.deduplicated).toBe(true)
    expect(dup.item.id).toBe(high.item.id)

    const items = await listWorkQueueItems()
    expect(items.length).toBe(2)
    expect(items[0]!.id).toBe(high.item.id)
    expect(items[1]!.id).toBe(low.item.id)

    const dispatched = await updateWorkQueueItem(high.item.id, {
      status: 'dispatched',
      lastRunId: 'run_123',
    })
    expect(dispatched?.status).toBe('dispatched')
    expect(dispatched?.lastRunId).toBe('run_123')

    const sortedAfter = await listWorkQueueItems()
    expect(sortedAfter[0]!.id).toBe(low.item.id) // queued before dispatched

    expect(await removeWorkQueueItem(low.item.id)).toBe(true)
    expect((await listWorkQueueItems()).length).toBe(1)
  })

  test('saveQuotaPolicy persists settings, quotaSource, and enforces autoDispatch=false in Phase 1', async () => {
    const saved = await saveQuotaPolicy({
      quotaSource: 't3',
      mode: 'end-of-window',
      targetWeeklyPct: 90,
      shortWindowCeilingPct: 60,
      autoDispatch: true,
    })
    expect(saved.quotaSource).toBe('t3')
    expect(saved.mode).toBe('end-of-window')
    expect(saved.targetWeeklyPct).toBe(90)
    expect(saved.shortWindowCeilingPct).toBe(60)
    expect(saved.autoDispatch).toBe(false)

    const loaded = await loadQuotaPolicy()
    expect(loaded).toEqual(saved)
  })

  test('t3ProviderLimitsToQuotaPools maps T3 session/weekly/model windows into canonical QuotaPools', () => {
    const pools = t3ProviderLimitsToQuotaPools({
      instanceId: 'claude-default',
      driver: 'claudeAgent',
      displayName: 'Claude Code',
      usageLimits: {
        checkedAt: new Date(NOW).toISOString(),
        windows: [
          {
            id: 'five_hour',
            kind: 'session',
            label: '5-hour limit',
            usedPercent: 18,
            windowDurationMins: 300,
            resetsAt: new Date(NOW + 3 * 3600 * 1000).toISOString(),
          },
          {
            id: 'seven_day',
            kind: 'weekly',
            label: 'Weekly limit',
            usedPercent: 32,
            windowDurationMins: 10080,
            resetsAt: new Date(NOW + 24 * 3600 * 1000).toISOString(),
          },
          {
            id: 'opus_weekly',
            kind: 'weekly',
            label: 'Opus weekly',
            modelIds: ['claude-opus-4-6'],
            usedPercent: 10,
            windowDurationMins: 10080,
          },
        ],
      },
    })
    expect(pools.length).toBe(2)
    expect(pools[0]!.poolId).toBe('plan')
    expect(pools[0]!.meters.map((m) => [m.meterId, m.window])).toEqual([
      ['five_hour', 'PT5H'],
      ['seven_day', 'P7D'],
    ])
    expect(pools[1]!.poolId).toBe('model_opus_weekly')

    const verdict = evaluateQuotaPolicy(
      {
        runnerId: 't3-1::claude-default',
        runnerLabel: 'Local T3 Hub · Claude Code',
        transport: 't3',
        status: 'ok',
        pools,
        checkedAt: new Date(NOW).toISOString(),
      },
      DEFAULT_QUOTA_POLICY,
      NOW,
    )
    expect(verdict.state).toBe('surplus_ready')
    expect(verdict.shortWindow?.usedPercent).toBe(18)
    expect(verdict.longWindow?.usedPercent).toBe(32)
  })
})
