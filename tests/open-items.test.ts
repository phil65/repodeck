import { afterEach, beforeEach, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { saveAccounts } from '../src/server/accounts'
import { collectDashboardSnapshot } from '../src/server/collector'
import { handleMcpJsonRpc } from '../src/server/mcp-server'
import { findRepo, listOpenItems } from '../src/server/open-items'
import type { DashboardSnapshot, ForgeAccountStatus, RepoRecord } from '../src/lib/types'

const KEYS = ['REPODECK_CACHE_DIR', 'REPODECK_ROOT']
const origEnv = KEYS.map((key) => [key, process.env[key]] as const)
let tmp = ''

const issue = (number: number, title: string, updatedAt: string, labels: string[] = [], author = 'me') => ({
  number,
  title,
  updatedAt,
  author,
  url: `https://example.test/${number}`,
  labels: labels.map((name) => ({ name, color: 'fff' })),
})

/** What the forge would have said about these repos; "local" gets no answer. */
const FORGE: Record<string, object> = {
  'acme/app': {
    pushedAt: '2026-01-01T00:00:00Z',
    openIssueCount: 3,
    openIssues: [
      issue(2, 'Crash when saving a file', '2026-01-05T00:00:00Z', ['Bug']),
      issue(1, 'Dark theme', '2026-01-02T00:00:00Z', [], 'other'),
    ],
    openPrCount: 1,
    openPrs: [
      {
        ...issue(3, 'Fix the crash', '2026-01-06T00:00:00Z'),
        isDraft: true,
        isBot: false,
        reviewDecision: null,
        ciState: 'SUCCESS',
      },
    ],
  },
  'acme/lib': {
    pushedAt: '2026-01-01T00:00:00Z',
    openIssueCount: 1,
    openIssues: [issue(7, 'File watcher', '2026-01-04T00:00:00Z')],
  },
}

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'repodeck-items-'))
  process.env.REPODECK_CACHE_DIR = path.join(tmp, 'cache')
  process.env.REPODECK_ROOT = path.join(tmp, 'ws')
  for (const [folder, name] of [
    ['app', 'app'],
    ['lib-folder', 'lib'],
    ['local', 'local'],
  ]) {
    const repo = path.join(tmp, 'ws', folder!)
    await fs.mkdir(repo, { recursive: true })
    execFileSync('git', ['init', '-q'], { cwd: repo })
    execFileSync('git', ['remote', 'add', 'origin', `https://github.com/acme/${name}.git`], { cwd: repo })
  }
  await saveAccounts([])
  await collectDashboardSnapshot({ force: true })

  const file = (await fs.readdir(process.env.REPODECK_CACHE_DIR)).find((f) => f.startsWith('dashboard_snapshot_'))!
  const cachePath = path.join(process.env.REPODECK_CACHE_DIR, file)
  const cached = JSON.parse(await fs.readFile(cachePath, 'utf8')) as { data: DashboardSnapshot }
  cached.data.repos = cached.data.repos.map((r) => ({ ...r, ...FORGE[r.key] }))
  await fs.writeFile(cachePath, JSON.stringify(cached))
})

afterEach(async () => {
  for (const [key, value] of origEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  await fs.rm(tmp, { recursive: true, force: true })
})

/** The fields the tests read from the tools' answers; a refusal has only `error`. */
interface ToolAnswer {
  error?: string
  items: Array<{ repo: string; number: number }>
  matchedCount: number
  incomplete: unknown[]
  unchecked: string[]
  repo: unknown
}

async function callTool(name: string, args: Record<string, unknown> = {}): Promise<Partial<ToolAnswer>> {
  const res = (await handleMcpJsonRpc({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: args },
  })) as { result: { content: Array<{ text: string }>; isError: boolean } }
  const text = res.result.content[0]!.text
  return res.result.isError ? { error: text } : JSON.parse(text)
}

const refs = (res: Partial<ToolAnswer>) => res.items?.map((i) => `${i.repo}#${i.number}`)

test('issues of all repos come in one list, newest first, with the gaps named', async () => {
  const res = await callTool('repodeck_issues')
  expect(refs(res)).toEqual(['acme/app#2', 'acme/lib#7', 'acme/app#1'])
  expect(res.incomplete).toEqual([{ repo: 'acme/app', kind: 'issue', listed: 2, open: 3 }])
  expect(res.unchecked).toEqual(['acme/local'])
})

test('filters combine, and a limit keeps the full count', async () => {
  expect(refs(await callTool('repodeck_issues', { kind: 'all', query: 'crash' }))).toEqual(['acme/app#3', 'acme/app#2'])
  expect(refs(await callTool('repodeck_issues', { kind: 'all', label: 'bug' }))).toEqual(['acme/app#2'])
  expect(refs(await callTool('repodeck_issues', { query: 'file crash' }))).toEqual(['acme/app#2'])
  expect(refs(await callTool('repodeck_issues', { author: 'Other' }))).toEqual(['acme/app#1'])
  expect((await callTool('repodeck_issues', { kind: 'pr' })).items).toMatchObject([{ number: 3, isDraft: true }])

  const limited = await callTool('repodeck_issues', { limit: 1 })
  expect(limited.items).toHaveLength(1)
  expect(limited.matchedCount).toBe(3)
})

test('tools take the short or the folder name of a repo, and refuse an unknown one', async () => {
  expect(refs(await callTool('repodeck_issues', { repo: 'lib' }))).toEqual(['acme/lib#7'])
  expect(refs(await callTool('repodeck_issues', { repo: 'lib-folder' }))).toEqual(['acme/lib#7'])
  expect((await callTool('repodeck_dep_graph', { repo: 'app' })).repo).toBe('acme/app')
  const detail = await callTool('repodeck_repo_detail', { repo: 'app', includeRemoteDetail: false })
  expect(detail.repo).toMatchObject({ key: 'acme/app' })

  for (const tool of ['repodeck_issues', 'repodeck_outdated_deps', 'repodeck_watchers', 'repodeck_repo_detail']) {
    expect((await callTool(tool, { repo: 'nope', includeRemoteDetail: false })).error).toContain('not found')
  }
})

test('a repo cloned since the snapshot is found with force', async () => {
  const repo = path.join(tmp, 'ws', 'fresh')
  await fs.mkdir(repo)
  execFileSync('git', ['init', '-q'], { cwd: repo })
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/fresh.git'], { cwd: repo })
  expect((await callTool('repodeck_watchers', { repo: 'fresh' })).error).toContain('not found')
  expect(await callTool('repodeck_watchers', { repo: 'fresh', force: true })).toMatchObject({ matchedCount: 0 })
})

test('a label leaves PRs out, also of the gaps', async () => {
  const cacheDir = process.env.REPODECK_CACHE_DIR!
  const file = path.join(
    cacheDir,
    (await fs.readdir(cacheDir)).find((f) => f.startsWith('dashboard_snapshot_'))!,
  )
  const cached = JSON.parse(await fs.readFile(file, 'utf8')) as { data: DashboardSnapshot }
  for (const r of cached.data.repos) if (r.key === 'acme/app') r.openPrCount = 9
  await fs.writeFile(file, JSON.stringify(cached))
  const gaps = async (args: object) => (await callTool('repodeck_issues', { kind: 'pr', ...args })).incomplete
  expect(await gaps({})).toHaveLength(1)
  expect(await gaps({ label: 'bug' })).toEqual([])
})

test('a short name prefers the local repo and is refused when it fits several', () => {
  const repo = (key: string, local: boolean) =>
    ({ key, name: key.split('/')[1], local: local ? { folderName: key.split('/')[1] } : null }) as RepoRecord
  expect(findRepo([repo('b/x', false), repo('a/x', true)], 'X')?.key).toBe('a/x')
  expect(findRepo([repo('b/x', false), repo('a/x', true)], 'b/x')?.key).toBe('b/x')
  expect(() => findRepo([repo('b/x', true), repo('a/x', true)], 'x')).toThrow('b/x, a/x')
})

test('"me" is the owner of an enabled account on the same forge, "others" is everybody else', () => {
  const account = (host: string, owner: string, enabled = true) => ({ host, owner, enabled }) as ForgeAccountStatus
  const accounts = [
    account('github.com', 'Phil'),
    account('gitlab.com', 'phil-gl'),
    account('github.com', 'old', false),
  ]
  const repo = (key: string, host: string, authors: string[]) =>
    ({
      key,
      host,
      pushedAt: '2026-01-01T00:00:00Z',
      openIssues: authors.map((author, i) => issue(i + 1, author, `2026-01-0${9 - i}T00:00:00Z`, [], author)),
      openIssueCount: authors.length,
      openPrs: [] as unknown[],
      openPrCount: 0,
    }) as RepoRecord
  const repos = [
    repo('gh', 'github.com', ['phil', 'phil-gl', 'old', 'guest']),
    repo('gl', 'gitlab.com', ['phil-gl', 'phil']),
  ]
  const found = (author: string) =>
    listOpenItems(repos, { kind: 'all', author, accounts })
      .items.map((i) => `${i.repo}:${i.author}`)
      .sort()
  expect(found('me')).toEqual(['gh:phil', 'gl:phil-gl'])
  expect(found('others')).toEqual(['gh:guest', 'gh:old', 'gh:phil-gl', 'gl:phil'])
  expect(found('PHIL')).toEqual(['gh:phil', 'gl:phil'])
})

test('repodeck_issues tells "me" from "others" by the configured accounts', async () => {
  expect(refs(await callTool('repodeck_issues', { author: 'me' }))).toEqual([])
  expect((await callTool('repodeck_issues', { author: 'others' })).matchedCount).toBe(3)
})
