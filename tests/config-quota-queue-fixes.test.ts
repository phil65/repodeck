import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { evaluateQuotaPolicy } from '../src/lib/quota-policy'
import { DEFAULT_QUOTA_POLICY, type RunnerQuotaSnapshot } from '../src/lib/quota-types'
import { buildSubLanes, mergeRepoActivityItems, toEntries } from '../src/lib/timeline'
import type { RepoRecord } from '../src/lib/types'
import { loadAccounts, saveAccounts } from '../src/server/accounts'
import { collectDashboardSnapshot } from '../src/server/collector'
import { writeCache } from '../src/server/cache'
import { collectLocalActivity } from '../src/server/local-activity'
import { enqueueWorkItem, getWorkQueueOverview, updateWorkQueueItem } from '../src/server/queue'
import { createAgentRun, updateAgentRun } from '../src/server/runners'
import { readRepoManifest } from '../src/server/watchers'

const tempDirs: string[] = []
const ENV_KEYS = [
  'REPODECK_CACHE_DIR',
  'REPODECK_ROOT',
  'REPODECK_CONFIG',
  'REPODECK_OWNER',
  'REPODECK_CLAUDE_PROJECTS_DIR',
] as const
const origEnv = new Map(ENV_KEYS.map((k) => [k, process.env[k]]))

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'repodeck-cqq-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const k of ENV_KEYS) {
    const v = origEnv.get(k)
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

describe('#77: .repodeck.toml schema input mode and unknown/duplicate key diagnostics', () => {
  test('schema/repodeck.schema.json does not require optional defaulted fields', async () => {
    const schema = JSON.parse(await fs.readFile(path.resolve('schema/repodeck.schema.json'), 'utf8')) as {
      required?: string[]
      additionalProperties?: boolean
    }
    expect(schema.required ?? []).not.toContain('tasks')
    expect(schema.required ?? []).not.toContain('watch')
    expect(schema.required ?? []).not.toContain('schema_version')
    expect(schema.additionalProperties).toBe(false)
  })

  test('readRepoManifest reports misspelled keys and duplicate task ids while keeping valid entries', async () => {
    const dir = await makeTempDir()
    const watch = '[[watch]]\nname = "Codex"\ntype = "github-release"\nrepo = "openai/codex"\n'

    await fs.writeFile(path.join(dir, '.repodeck.toml'), `${watch}include_prerelease = true\n`, 'utf8')
    const typo = await readRepoManifest(dir)
    expect(typo.error).toMatch(/include_prerelease|Unrecognized/i)
    expect(typo.manifest?.watch.length).toBe(1)

    await fs.writeFile(path.join(dir, '.repodeck.toml'), '[[task]]\nid = "sync"\nname = "Sync"\n', 'utf8')
    const badTable = await readRepoManifest(dir)
    expect(badTable.error).toMatch(/task|Unrecognized/i)

    await fs.writeFile(
      path.join(dir, '.repodeck.toml'),
      '[[tasks]]\nid = "t"\nname = "A"\n[[tasks]]\nid = "t"\nname = "B"\n',
      'utf8',
    )
    const dupTask = await readRepoManifest(dir)
    expect(dupTask.error).toMatch(/duplicate.*t/i)
  })
})

describe('#62: quota policy ignores expired windows and stale readings', () => {
  test('returns no_data with 0 recommendedRuns when windows have reset or reading is stale', () => {
    const H = 3600_000
    const now = Date.parse('2026-12-20T12:00:00Z')
    const iso = (h: number) => new Date(now + h * H).toISOString()
    const makeSnap = (readAtH: number, short: [number, number], long: [number, number]): RunnerQuotaSnapshot => ({
      runnerId: 'r1',
      runnerLabel: 'Claude',
      transport: 'stdio',
      status: 'ok',
      checkedAt: iso(readAtH),
      pools: [
        {
          poolId: 'plan',
          label: 'Plan',
          meters: [
            { meterId: 'five_hour', label: '5h', usedPercent: short[0], window: 'PT5H', resetsAt: iso(short[1]) },
            { meterId: 'seven_day', label: '7d', usedPercent: long[0], window: 'P7D', resetsAt: iso(long[1]) },
          ],
        },
      ],
    })

    // 5h window exhausted yesterday and reset 27h ago
    const oldExhausted = evaluateQuotaPolicy(makeSnap(-30, [100, -27], [40, 90]), DEFAULT_QUOTA_POLICY, now)
    expect(oldExhausted.state).toBe('no_data')
    expect(oldExhausted.recommendedRuns).toBe(0)

    // Both windows ended days ago
    const bothReset = evaluateQuotaPolicy(makeSnap(-72, [20, -69], [30, -48]), DEFAULT_QUOTA_POLICY, now)
    expect(bothReset.state).toBe('no_data')
    expect(bothReset.recommendedRuns).toBe(0)

    // 7d still running, but reading is 3 days old (stale)
    const staleReading = evaluateQuotaPolicy(makeSnap(-72, [20, -69], [30, 60]), DEFAULT_QUOTA_POLICY, now)
    expect(staleReading.state).toBe('no_data')
    expect(staleReading.recommendedRuns).toBe(0)

    // Control: fresh reading
    const fresh = evaluateQuotaPolicy(makeSnap(0, [20, 3], [30, 100]), DEFAULT_QUOTA_POLICY, now)
    expect(fresh.state).toBe('on_pace')
  })
})

describe('#68: repodeck.config.toml validates accounts individually', () => {
  test('keeps valid accounts when one account is invalid, and does not fall back on syntax error', async () => {
    const tmp = await makeTempDir()
    process.env.REPODECK_CACHE_DIR = path.join(tmp, 'cache')
    process.env.REPODECK_ROOT = tmp
    process.env.REPODECK_CONFIG = path.join(tmp, 'repodeck.config.toml')
    process.env.REPODECK_OWNER = 'fallback-gh-user'

    const acct = (id: string, extra = '') =>
      `[[accounts]]\nid = "${id}"\nlabel = "${id}"\nurl = "https://codeberg.org/${id}"\n${extra}\n`

    await fs.writeFile(
      process.env.REPODECK_CONFIG,
      acct('one') + acct('two') + acct('three', 'tokenEnv = "my_token"'),
      'utf8',
    )
    const partial = await loadAccounts()
    expect(partial.map((a) => a.id)).toEqual(['one', 'two'])

    await fs.writeFile(process.env.REPODECK_CONFIG, 'x = \n' + acct('one'), 'utf8')
    const syntaxErr = await loadAccounts()
    expect(syntaxErr).toEqual([])

    // The page says so: without its accounts the dashboard has only local data
    const shown = async () => (await collectDashboardSnapshot({ force: true })).githubError
    expect(await shown()).toMatch(/repodeck\.config\.toml: invalid TOML \(.+\)$/)
    await fs.writeFile(process.env.REPODECK_CONFIG, acct('three', 'tokenEnv = "my_token"'), 'utf8')
    expect(await shown()).toContain('skipped invalid account three (tokenEnv:')
    // Accounts from the page have priority: the file doesn't matter then
    await saveAccounts([])
    expect(await shown()).toBeNull()
  })
})

describe('#65: worktrees sharing a folder basename stay distinct in Activity timeline', () => {
  test('keeps two worktrees named app in separate sub-lanes and repo view', async () => {
    const tmp = await makeTempDir()
    process.env.REPODECK_CACHE_DIR = path.join(tmp, 'cache')
    process.env.REPODECK_CLAUDE_PROJECTS_DIR = path.join(tmp, 'projects')
    const ws = path.join(tmp, 'ws')
    process.env.REPODECK_ROOT = ws
    await saveAccounts([])

    const repoDir = path.join(ws, 'app')
    await fs.mkdir(repoDir, { recursive: true })
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-C', repoDir, ...args], {
        stdio: ['ignore', 'pipe', 'ignore'],
      })
    git('init', '-q', '-b', 'main')
    git('remote', 'add', 'origin', 'https://github.com/acme/app.git')
    git('commit', '-q', '--allow-empty', '-m', 'init')
    git('worktree', 'add', '-q', '-b', 'fix-login', path.join(tmp, 'wt', 'a1b2', 'app'))
    git('worktree', 'add', '-q', '-b', 'new-parser', path.join(tmp, 'wt', 'c3d4', 'app'))

    const { items, worktrees } = await collectLocalActivity()
    const wtItems = items.filter((i) => i.kind === 'worktree')
    expect(wtItems.length).toBe(2)
    expect(new Set(wtItems.map((i) => i.id)).size).toBe(2)

    const entries = toEntries(wtItems, Date.now())
    const subLanes = buildSubLanes(entries, 'main', worktrees)
    expect(subLanes.length).toBe(2)
    expect(subLanes.map((l) => l.branch).sort()).toEqual(['fix-login', 'new-parser'])

    const repo = {
      key: 'acme/app',
      fullName: 'acme/app',
      url: 'https://github.com/acme/app',
      workflows: [],
      openPrs: [],
      openIssues: [],
      headCommit: null,
      latestRelease: null,
      defaultBranch: 'main',
      accountId: 'g',
      owner: 'acme',
    } as unknown as RepoRecord
    const merged = mergeRepoActivityItems(repo, wtItems, null, [])
    expect(merged.map((i) => i.ref).sort()).toEqual(['fix-login', 'new-parser'])
  })
})

describe('#82: completed dispatched queue entry does not suppress future dep suggestions', () => {
  test('suggests repo deps again once the previous dispatched run has completed', async () => {
    const tmp = await makeTempDir()
    process.env.REPODECK_CACHE_DIR = path.join(tmp, 'cache')
    process.env.REPODECK_ROOT = path.join(tmp, 'ws')

    const setOutdated = (...names: string[]) =>
      writeCache('outdated_deps_snapshot_v4', {
        byRepo: {
          'acme/app': {
            repoKey: 'acme/app',
            ownStackOutdatedCount: 0,
            outdated: names.map((name) => ({ name, spec: '^1', locked: '1.0.0', latest: '2.0.0' })),
          },
        },
      })

    await setOutdated('left-pad')
    const first = await getWorkQueueOverview()
    expect(first.suggestions[0]?.alreadyQueued).toBe(false)

    const { item } = await enqueueWorkItem({
      repoKey: first.suggestions[0]!.repoKey,
      repoFullName: first.suggestions[0]!.repoFullName,
      title: first.suggestions[0]!.title,
      prompt: first.suggestions[0]!.prompt,
      source: 'deps',
      dedupeKey: first.suggestions[0]!.dedupeKey,
    })
    const run = await createAgentRun({
      runnerId: 'r1',
      runnerKind: 'acp',
      runnerLabel: 'R',
      repoKey: 'acme/app',
      title: item.title,
      prompt: item.prompt,
      status: 'running',
    })
    await updateWorkQueueItem(item.id, { status: 'dispatched', lastRunId: run.id })

    // While run is still running, suggestion stays marked alreadyQueued
    const whileRunning = await getWorkQueueOverview()
    expect(whileRunning.suggestions[0]?.alreadyQueued).toBe(true)

    // Once the run completes, future outdated deps are suggested again
    await updateAgentRun(run.id, { status: 'completed' })
    await setOutdated('react', 'vite', 'zod')
    const afterDone = await getWorkQueueOverview()
    expect(afterDone.suggestions[0]?.alreadyQueued).toBe(false)
  })
})
