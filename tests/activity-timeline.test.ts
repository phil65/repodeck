import { describe, expect, test } from 'bun:test'
import {
  lastReflogTime,
  mapCwdToRepo,
  parseSessionHead,
  parseWorktreePorcelain,
  shortenHome,
} from '../src/lib/session-meta'
import {
  DAY_MS,
  HOUR_MS,
  MIN_SPAN_MS,
  OTHER_LANE,
  buildLanes,
  buildSubLanes,
  clampPanelHeight,
  clampWindow,
  densityBins,
  entryOf,
  filterItemsInWindow,
  followWindow,
  formatDuration,
  localMidnights,
  mergeRepoActivityItems,
  packRows,
  panWindow,
  runningNow,
  tickStep,
  ticks,
  toEntries,
  zoomWindow,
} from '../src/lib/timeline'
import { ciRunTiming } from '../src/server/activity'
import type { AgentRunRecord } from '../src/lib/runner-types'
import type { ActivityItem, RepoDetail, RepoRecord } from '../src/lib/types'

const SECRET = 'TOP-SECRET-PROMPT-TEXT'

function line(obj: Record<string, unknown>): string {
  return JSON.stringify(obj)
}

describe('parseSessionHead', () => {
  const head = [
    line({ type: 'mode', mode: 'default', sessionId: 's1' }),
    line({ type: 'session-owner', accountUuid: SECRET, sessionId: 's1' }),
    line({
      type: 'attachment',
      attachment: { text: SECRET },
      cwd: '/home/u/dev/oss/app',
      gitBranch: 'main',
      entrypoint: 'cli',
      sessionId: 's1',
      timestamp: '2026-12-13T18:30:46.322Z',
      isSidechain: false,
    }),
    line({
      type: 'user',
      message: { role: 'user', content: SECRET },
      cwd: '/somewhere/else',
      sessionId: 's1',
      timestamp: '2026-12-13T18:30:46.300Z',
      toolUseResult: { stdout: SECRET },
    }),
  ].join('\n')

  test('reads only metadata, earliest timestamp, first cwd', () => {
    const meta = parseSessionHead(`${head}\n`, true)
    expect(meta).toEqual({
      sessionId: 's1',
      cwd: '/home/u/dev/oss/app',
      gitBranch: 'main',
      entrypoint: 'cli',
      startedAt: '2026-12-13T18:30:46.300Z',
    })
  })

  test('no message content leaks into the result', () => {
    const meta = parseSessionHead(head, true)
    expect(JSON.stringify(meta)).not.toContain(SECRET)
    expect(Object.keys(meta!).sort()).toEqual(['cwd', 'entrypoint', 'gitBranch', 'sessionId', 'startedAt'])
  })

  test('skips a cut last line when the head is not the whole file', () => {
    const cut = `${line({ type: 'mode', sessionId: 's2' })}\n${line({ cwd: '/x', timestamp: '2026-12-01T00:00:00Z' }).slice(0, 20)}`
    expect(parseSessionHead(cut, false)).toBeNull()
    // and garbage never throws
    expect(parseSessionHead('{not json\n[1,2]\nnull\n', true)).toBeNull()
  })

  test('ignores sidechain lines', () => {
    const text = [
      line({ cwd: '/side', timestamp: '2026-12-01T00:00:00Z', isSidechain: true }),
      line({ cwd: '/main', timestamp: '2026-12-02T00:00:00Z', sessionId: 'm' }),
    ].join('\n')
    expect(parseSessionHead(text, true)?.cwd).toBe('/main')
    expect(parseSessionHead(text, true)?.startedAt).toBe('2026-12-02T00:00:00.000Z')
  })
})

describe('worktrees and cwd mapping', () => {
  test('parses git worktree list --porcelain', () => {
    const text = [
      'worktree /home/u/dev/oss/app',
      'HEAD 1111111111111111111111111111111111111111',
      'branch refs/heads/main',
      '',
      'worktree /home/u/dev/.oss-worktrees/app-fix',
      'HEAD 2222222222222222222222222222222222222222',
      'detached',
      '',
      'worktree /home/u/dev/.oss-worktrees/app-gone',
      'HEAD 3333333333333333333333333333333333333333',
      'branch refs/heads/feat/x',
      'prunable gitdir file points to non-existent location',
      '',
    ].join('\n')
    const list = parseWorktreePorcelain(text)
    expect(list.map((w) => [w.path, w.branch, w.prunable])).toEqual([
      ['/home/u/dev/oss/app', 'main', false],
      ['/home/u/dev/.oss-worktrees/app-fix', null, false],
      ['/home/u/dev/.oss-worktrees/app-gone', 'feat/x', true],
    ])
  })

  const repos = [
    { repoKey: 'acme/app', path: '/home/u/dev/oss/app' },
    { repoKey: 'acme/app-tools', path: '/home/u/dev/oss/app-tools' },
    { repoKey: 'acme/lib', path: '/home/u/dev/oss/lib/' },
  ]
  const worktrees = [{ repoKey: 'acme/lib', path: '/home/u/dev/.oss-worktrees/lib-review', name: 'lib-review' }]
  const roots = ['/home/u/dev/.oss-worktrees']

  test('repo checkouts and subfolders', () => {
    expect(mapCwdToRepo('/home/u/dev/oss/app', repos)).toEqual({ repoKey: 'acme/app', worktree: null })
    expect(mapCwdToRepo('/home/u/dev/oss/app/src/x', repos)?.repoKey).toBe('acme/app')
    expect(mapCwdToRepo('/home/u/dev/oss/app-tools', repos)?.repoKey).toBe('acme/app-tools')
    expect(mapCwdToRepo('/home/u/dev/oss/lib', repos)?.repoKey).toBe('acme/lib')
    // a sibling with a shared prefix is not inside
    expect(mapCwdToRepo('/home/u/dev/oss/appx', repos)).toBeNull()
    expect(mapCwdToRepo('/home/u/dev/oss', repos, worktrees, roots)).toBeNull()
  })

  test('known worktrees win, gone ones map by folder name', () => {
    expect(mapCwdToRepo('/home/u/dev/.oss-worktrees/lib-review/src', repos, worktrees, roots)).toEqual({
      repoKey: 'acme/lib',
      worktree: 'lib-review',
    })
    // longest folder-name prefix: app-tools-x belongs to app-tools, not app
    expect(mapCwdToRepo('/home/u/dev/.oss-worktrees/app-tools-x', repos, worktrees, roots)).toEqual({
      repoKey: 'acme/app-tools',
      worktree: 'app-tools-x',
    })
    expect(mapCwdToRepo('/home/u/dev/.oss-worktrees/app', repos, worktrees, roots)?.repoKey).toBe('acme/app')
    expect(mapCwdToRepo('/home/u/dev/.oss-worktrees/unknown-1', repos, worktrees, roots)).toBeNull()
  })

  test('lastReflogTime reads the last entry, nothing else', () => {
    const tail = [
      'aaa bbb Some One <a@b> 1765000000 +0100\tcommit: old',
      'bbb ccc Some One <a@b> 1765800000 -0500\tcheckout: moving from main to x',
      '',
    ].join('\n')
    expect(lastReflogTime(tail)).toBe(new Date(1765800000 * 1000).toISOString())
    expect(lastReflogTime('garbage\n')).toBeNull()
  })

  test('shortenHome', () => {
    expect(shortenHome('/home/u/dev/oss', '/home/u')).toBe('~/dev/oss')
    expect(shortenHome('/home/user2/x', '/home/u')).toBe('/home/user2/x')
  })
})

// ---------------------------------------------------------------------------------------------

const NOW = Date.parse('2026-12-15T12:00:00Z')
const iso = (t: number) => new Date(t).toISOString()

function item(partial: Partial<ActivityItem> & Pick<ActivityItem, 'id'>): ActivityItem {
  return {
    kind: 'commit',
    timestamp: iso(NOW - HOUR_MS),
    repoKey: 'acme/app',
    repoFullName: 'acme/app',
    accountId: null,
    actor: 'me',
    isBot: false,
    action: 'pushed 1 commit',
    title: 't',
    url: null,
    source: 'github_events',
    ...partial,
  }
}

describe('timeline entries and window filtering', () => {
  test('dots, finished bars and running bars', () => {
    const dot = entryOf(item({ id: 'd' }), NOW)!
    expect(dot.isSpan).toBe(false)
    expect(dot.start).toBe(dot.end)

    const bar = entryOf(
      item({
        id: 'b',
        kind: 'ci',
        startTimestamp: iso(NOW - 3 * HOUR_MS),
        endTimestamp: iso(NOW - 2 * HOUR_MS),
        status: 'done',
      }),
      NOW,
    )!
    expect([bar.isSpan, bar.end - bar.start]).toEqual([true, HOUR_MS])

    const run = entryOf(
      item({ id: 'r', kind: 'session', startTimestamp: iso(NOW - HOUR_MS), endTimestamp: null, status: 'running' }),
      NOW,
    )!
    expect([run.running, run.end]).toEqual([true, NOW])

    expect(entryOf(item({ id: 'x', timestamp: 'nope' }), NOW)).toBeNull()
  })

  test('items overlapping the window, bars by their span', () => {
    const items = [
      item({ id: 'in', timestamp: iso(NOW - 2 * HOUR_MS) }),
      item({ id: 'old', timestamp: iso(NOW - 5 * HOUR_MS) }),
      // started before the window, still running into it
      item({ id: 'long', kind: 'ci', timestamp: iso(NOW), startTimestamp: iso(NOW - 6 * HOUR_MS), status: 'running' }),
      // ended before the window
      item({
        id: 'ended',
        kind: 'ci',
        timestamp: iso(NOW - 4 * HOUR_MS),
        startTimestamp: iso(NOW - 6 * HOUR_MS),
        endTimestamp: iso(NOW - 4 * HOUR_MS),
        status: 'done',
      }),
    ]
    const win = { start: NOW - 3 * HOUR_MS, end: NOW }
    expect(filterItemsInWindow(items, win, NOW).map((i) => i.id)).toEqual(['in', 'long'])
  })

  test('running items, longest running first', () => {
    const items = [
      item({ id: 'a', status: 'running', startTimestamp: iso(NOW - HOUR_MS) }),
      item({ id: 'b', status: 'done', startTimestamp: iso(NOW - 2 * HOUR_MS) }),
      item({ id: 'c', status: 'queued', startTimestamp: iso(NOW - 2 * HOUR_MS) }),
    ]
    expect(runningNow(items).map((i) => i.id)).toEqual(['c', 'a'])
  })
})

describe('lanes', () => {
  const win = { start: NOW - DAY_MS, end: NOW }
  const items = [
    item({ id: 'a1', repoKey: 'acme/app', timestamp: iso(NOW - 3 * HOUR_MS), ref: 'main' }),
    item({
      id: 'a2',
      repoKey: 'acme/app',
      kind: 'pr',
      action: 'opened PR #7',
      timestamp: iso(NOW - 2 * HOUR_MS),
      ref: 'feat/x',
    }),
    item({ id: 'a3', repoKey: 'acme/app', kind: 'release', timestamp: iso(NOW - 90 * 60_000), ref: 'v1.2.0' }),
    item({ id: 'a4', repoKey: 'acme/app', kind: 'pr', action: 'open PR #9', timestamp: iso(NOW - 80 * 60_000) }),
    item({
      id: 'a5',
      repoKey: 'acme/app',
      kind: 'session',
      source: 'local',
      worktree: 'app-fix',
      timestamp: iso(NOW - 10 * 60_000),
    }),
    item({ id: 'l1', repoKey: 'acme/lib', timestamp: iso(NOW - HOUR_MS) }),
    item({ id: 'old', repoKey: 'acme/old', timestamp: iso(NOW - 3 * DAY_MS) }),
    item({
      id: 's1',
      repoKey: null,
      repoFullName: '~/dev/oss',
      kind: 'session',
      source: 'local',
      worktree: '~/dev/oss',
      timestamp: iso(NOW - 5 * 60_000),
    }),
    item({ id: 'e1', repoKey: null, repoFullName: 'other/upstream', timestamp: iso(NOW - 4 * HOUR_MS) }),
  ]
  const entries = toEntries(items, NOW)

  test('active repos get lanes, most recent first; quiet repos fold', () => {
    const { lanes, quiet } = buildLanes(entries, win, { repoKeys: ['acme/app', 'acme/lib', 'acme/old', 'acme/zzz'] })
    expect(lanes.map((l) => l.key)).toEqual([OTHER_LANE, 'acme/app', 'acme/lib', 'ext:other/upstream'])
    expect(lanes.find((l) => l.key === 'acme/app')!.entries).toHaveLength(5)
    expect(quiet).toEqual(['acme/old', 'acme/zzz'])
    expect(lanes.every((l) => l.subLanes === null)).toBe(true)
  })

  test('expanded lanes get branch, PR and worktree sub-lanes, default branch first', () => {
    const { lanes } = buildLanes(entries, win, {
      repoKeys: ['acme/app'],
      expanded: new Set(['acme/app', OTHER_LANE]),
      defaultBranchOf: () => 'main',
      worktreesOf: () => [
        {
          repoKey: 'acme/app',
          name: 'app-fix',
          path: '~/w/app-fix',
          branch: 'fix',
          head: 'abc1234',
          lastChangedAt: null,
        },
        { repoKey: 'acme/app', name: 'app-idle', path: '~/w/app-idle', branch: null, head: null, lastChangedAt: null },
      ],
    })
    const app = lanes.find((l) => l.key === 'acme/app')!
    const subs = app.subLanes!.map((s) => [s.key, s.entries.map((e) => e.item.id)])
    expect(subs[0]).toEqual(['br:main', ['a1', 'a3']]) // the release tag sits on the default branch
    expect(subs).toContainEqual(['br:feat/x', ['a2']])
    expect(subs).toContainEqual(['pr:9', ['a4']])
    expect(subs).toContainEqual(['wt:app-fix', ['a5']])
    expect(app.subLanes!.find((x) => x.key === 'wt:app-fix')!.branch).toBe('fix')
    // idle worktrees get no sub-lane
    expect(subs.some(([k]) => k === 'wt:app-idle')).toBe(false)
    const other = lanes.find((l) => l.key === OTHER_LANE)!
    expect(other.subLanes!.map((s) => [s.key, s.kind])).toEqual([['dir:~/dev/oss', 'folder']])
  })

  test('sub-lanes without a default branch fall back to main', () => {
    expect(buildSubLanes(toEntries([item({ id: 'x' })], NOW), null)[0]!.key).toBe('br:main')
  })

  test('packRows stacks overlapping bars', () => {
    const bars = toEntries(
      [
        item({ id: 'p1', kind: 'ci', startTimestamp: iso(NOW - 3 * HOUR_MS), endTimestamp: iso(NOW - HOUR_MS) }),
        item({ id: 'p2', kind: 'ci', startTimestamp: iso(NOW - 2 * HOUR_MS), endTimestamp: iso(NOW - HOUR_MS) }),
        item({ id: 'p3', kind: 'ci', startTimestamp: iso(NOW - 50 * 60_000), endTimestamp: iso(NOW - 40 * 60_000) }),
      ],
      NOW,
    )
    const { rows, count } = packRows(bars)
    expect(count).toBe(2)
    expect([rows.get('p1'), rows.get('p2'), rows.get('p3')]).toEqual([0, 1, 0])
  })
})

describe('window math', () => {
  const bounds = { start: NOW - 7 * DAY_MS, end: NOW }

  test('zoom keeps the anchor in place and clamps the span', () => {
    const win = { start: NOW - 4 * HOUR_MS, end: NOW }
    const anchor = NOW - 2 * HOUR_MS
    const z = zoomWindow(win, anchor, 0.5, bounds)
    expect(z).toEqual({ start: NOW - 3 * HOUR_MS, end: NOW - HOUR_MS })
    expect(zoomWindow(win, anchor, 1e-6, bounds).end - zoomWindow(win, anchor, 1e-6, bounds).start).toBe(MIN_SPAN_MS)
    expect(zoomWindow(win, anchor, 1e6, bounds)).toEqual(bounds)
  })

  test('pan stays inside the bounds', () => {
    const win = { start: NOW - 2 * HOUR_MS, end: NOW - HOUR_MS }
    expect(panWindow(win, 5 * HOUR_MS, bounds)).toEqual({ start: NOW - HOUR_MS, end: NOW })
    expect(panWindow(win, -30 * DAY_MS, bounds)).toEqual({ start: bounds.start, end: bounds.start + HOUR_MS })
    expect(clampWindow({ start: NOW - 30 * DAY_MS, end: NOW }, bounds)).toEqual(bounds)
  })

  test('density bins count spans in every bin they touch', () => {
    const range = { start: NOW - 4 * HOUR_MS, end: NOW }
    const es = toEntries(
      [
        item({ id: 'd1', timestamp: iso(NOW - 3.5 * HOUR_MS) }),
        item({
          id: 'b1',
          kind: 'ci',
          startTimestamp: iso(NOW - 2.5 * HOUR_MS),
          endTimestamp: iso(NOW - 0.5 * HOUR_MS),
        }),
      ],
      NOW,
    )
    expect(densityBins(es, range, 4)).toEqual([1, 1, 1, 1])
  })

  test('ticks and durations', () => {
    expect(tickStep(DAY_MS, 12)).toBe(3 * HOUR_MS)
    expect(tickStep(HOUR_MS, 12)).toBe(5 * 60_000)
    expect(formatDuration(45_000)).toBe('45s')
    expect(formatDuration(14 * 60_000)).toBe('14m')
    expect(formatDuration(125 * 60_000)).toBe('2h 5m')
    expect(formatDuration(3 * DAY_MS + 4 * HOUR_MS)).toBe('3d 4h')
  })
})

describe('local time across a DST change', () => {
  const origTz = process.env.TZ
  // Europe/Berlin falls back on 2026-10-25 (that Sunday has 25 hours)
  const withBerlin = (fn: () => void) => {
    process.env.TZ = 'Europe/Berlin'
    try {
      fn()
    } finally {
      if (origTz === undefined) delete process.env.TZ
      else process.env.TZ = origTz
    }
  }
  const range = { start: Date.parse('2026-10-23T12:00:00Z'), end: Date.parse('2026-10-28T12:00:00Z') }

  test('one midnight per calendar day', () => {
    withBerlin(() => {
      const days = localMidnights(range).map((t) => {
        const d = new Date(t)
        return `${d.getDate()} ${d.getHours()}:${d.getMinutes()}`
      })
      expect(days).toEqual(['24 0:0', '25 0:0', '26 0:0', '27 0:0', '28 0:0'])
    })
  })

  test('6-hour ticks stay on 00/06/12/18 wall-clock time', () => {
    withBerlin(() => {
      const ts = ticks(range, 25)
      expect(tickStep(range.end - range.start, 25)).toBe(6 * HOUR_MS)
      expect(new Set(ts.map((t) => new Date(t).getHours()))).toEqual(new Set([0, 6, 12, 18]))
      expect(ts.every((t) => t >= range.start && t <= range.end)).toBe(true)
      // strictly increasing, no duplicates
      expect(ts.every((t, i) => i === 0 || t > ts[i - 1]!)).toBe(true)
    })
  })
})

test('clampPanelHeight keeps room for the list', () => {
  expect(clampPanelHeight(700, 600)).toBe(530)
  expect(clampPanelHeight(300, 600)).toBe(300)
  expect(clampPanelHeight(100, 600)).toBe(150)
  expect(clampPanelHeight(700, 100)).toBe(150)
})

test('ciRunTiming: active statuses of GitHub, GitLab and Gitea runs', () => {
  const base = {
    conclusion: null,
    startedAt: '2026-12-15T10:00:00Z',
    updatedAt: '2026-12-15T10:05:00Z',
    completedAt: null,
  }
  expect(ciRunTiming({ ...base, status: 'IN_PROGRESS' }).status).toBe('running')
  expect(ciRunTiming({ ...base, status: 'running' }).status).toBe('running')
  expect(ciRunTiming({ ...base, status: 'created' }).status).toBe('queued')
  expect(ciRunTiming({ ...base, status: 'preparing' }).status).toBe('queued')
  expect(ciRunTiming({ ...base, status: 'queued' }).endTimestamp).toBeNull()
  const done = ciRunTiming({ ...base, status: 'COMPLETED', conclusion: 'FAILURE' })
  expect([done.status, done.tone, done.endTimestamp]).toEqual(['done', 'danger', '2026-12-15T10:05:00Z'])
})

describe('mergeRepoActivityItems', () => {
  const baseRepo = {
    key: 'app',
    name: 'app',
    fullName: 'u/app',
    owner: 'u',
    accountId: 'gh-u',
    forge: 'github',
    url: 'https://github.com/u/app',
    defaultBranch: 'main',
    openPrs: [
      {
        repoFullName: 'u/app',
        repoKey: 'app',
        number: 12,
        title: 'Add feature',
        url: 'https://github.com/u/app/pull/12',
        isDraft: false,
        isBot: false,
        updatedAt: '2026-12-15T08:00:00Z',
        author: 'u',
        reviewDecision: null,
        ciState: 'SUCCESS',
      },
    ],
    openIssues: [],
  } as unknown as RepoRecord

  test('filters to repo, supplements from detail/runs, and deduplicates', () => {
    const existing: ActivityItem[] = [
      {
        id: 'ghrun:101',
        kind: 'ci',
        timestamp: '2026-12-15T10:05:00Z',
        repoKey: 'app',
        repoFullName: 'u/app',
        accountId: 'gh-u',
        actor: 'u',
        isBot: false,
        action: 'workflow success',
        title: 'CI #5',
        url: 'https://github.com/u/app/actions/runs/101',
        ref: 'main',
        tone: 'success',
        startTimestamp: '2026-12-15T10:00:00Z',
        endTimestamp: '2026-12-15T10:05:00Z',
        status: 'done',
        source: 'github_runs',
      },
      {
        id: 'other-repo-ev',
        kind: 'commit',
        timestamp: '2026-12-15T11:00:00Z',
        repoKey: 'other',
        repoFullName: 'u/other',
        accountId: 'gh-u',
        actor: 'u',
        isBot: false,
        action: 'committed',
        title: 'Not this repo',
        url: 'https://github.com/u/other/commit/1111111',
        source: 'github_events',
      },
      {
        id: 'local-session',
        kind: 'session',
        timestamp: '2026-12-15T09:30:00Z',
        repoKey: 'app',
        repoFullName: 'u/app',
        accountId: null,
        actor: 'claude',
        isBot: false,
        action: 'session',
        title: 'Claude session',
        url: null,
        ref: 'feat/x',
        startTimestamp: '2026-12-15T09:00:00Z',
        endTimestamp: '2026-12-15T09:30:00Z',
        status: 'done',
        source: 'local',
      },
    ]

    const detail: RepoDetail = {
      fullName: 'u/app',
      fetchedAt: '2026-12-15T12:00:00Z',
      unreleasedTotal: 1,
      errors: {},
      workflowRuns: [
        {
          id: 101, // already present in existing
          name: 'CI',
          runNumber: 5,
          event: 'push',
          status: 'completed',
          conclusion: 'success',
          headBranch: 'main',
          headSha: 'aaaaaaa',
          url: 'https://github.com/u/app/actions/runs/101',
          createdAt: '2026-12-15T10:00:00Z',
          updatedAt: '2026-12-15T10:05:00Z',
          displayTitle: 'CI',
        },
        {
          id: 102, // missing from existing -> supplemented
          name: 'Lint',
          runNumber: 6,
          event: 'push',
          status: 'in_progress',
          conclusion: null,
          headBranch: 'feat/x',
          headSha: 'bbbbbbb',
          url: 'https://github.com/u/app/actions/runs/102',
          createdAt: '2026-12-15T10:20:00Z',
          updatedAt: '2026-12-15T10:22:00Z',
          displayTitle: 'Lint feat/x',
        },
      ],
      unreleasedCommits: [
        {
          oid: 'ccccccc1234',
          shortOid: 'ccccccc',
          headline: 'feat: fullscreen repo view',
          committedDate: '2026-12-15T10:15:00Z',
          author: 'u',
          url: 'https://github.com/u/app/commit/ccccccc1234',
        },
      ],
      recentReleases: [
        {
          tagName: 'v1.0.0',
          name: 'v1.0.0',
          publishedAt: '2026-12-14T12:00:00Z',
          url: 'https://github.com/u/app/releases/tag/v1.0.0',
          isPrerelease: false,
          commitOid: null,
          committedDate: null,
        },
      ],
    }

    const runs = [
      {
        id: 'r1',
        repoKey: 'app',
        repoFullName: 'u/app',
        runnerKind: 'acp',
        runnerLabel: 'agentpool',
        status: 'running',
        title: 'Sync watcher',
        createdAt: '2026-12-15T10:25:00Z',
        updatedAt: '2026-12-15T10:26:00Z',
      },
    ] as unknown as AgentRunRecord[]

    const merged = mergeRepoActivityItems(baseRepo, existing, detail, runs)
    expect(merged.map((m) => m.id)).toEqual([
      'run:r1',
      'ghrun:102',
      'detail:commit:app:ccccccc',
      'ghrun:101',
      'local-session',
      'snap:pr:u/app#12',
      'detail:rel:app:v1.0.0',
    ])
    expect(merged.find((m) => m.id === 'ghrun:102')?.status).toBe('running')
    expect(merged.find((m) => m.id === 'run:r1')?.status).toBe('running')
  })

  test('followWindow pads right of now', () => {
    const now = Date.parse('2026-12-15T12:00:00Z')
    const w = followWindow(HOUR_MS, now)
    expect(w.end).toBeGreaterThan(now)
    expect(w.end - w.start).toBe(HOUR_MS)
  })
})
