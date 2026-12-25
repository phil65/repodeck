import { afterEach, beforeEach, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { hasForgeData } from '../src/lib/forge-data'
import { missingRunsText, runsLoadedSince } from '../src/lib/timeline'
import { saveAccounts } from '../src/server/accounts'
import { collectActivitySnapshot } from '../src/server/activity'
import { writeCache } from '../src/server/cache'
import { collectDashboardSnapshot } from '../src/server/collector'
import { fetchForgeRepoDetail } from '../src/server/forges'
import { handleMcpJsonRpc } from '../src/server/mcp-server'
import { findRepo } from '../src/server/open-items'

const KEYS = ['REPODECK_CACHE_DIR', 'REPODECK_ROOT', 'REPODECK_CONFIG', 'REPODECK_OWNER', 'GITHUB_TOKEN']
const origFetch = globalThis.fetch
const origEnv = KEYS.map((key) => [key, process.env[key]] as const)
const AT = '2026-01-01T00:00:00Z'
let tmp = ''
let server: http.Server
let base = ''
/** What the fake forge answers: the body, a URL to redirect to, a status, or null for 404 */
let answer: (pathname: string) => unknown = () => null

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'repodeck-forge-data-'))
  process.env.REPODECK_CACHE_DIR = path.join(tmp, 'cache')
  process.env.REPODECK_ROOT = path.join(tmp, 'ws')
  for (const key of ['REPODECK_CONFIG', 'REPODECK_OWNER']) delete process.env[key]
  process.env.GITHUB_TOKEN = 'test-token'
  await fs.mkdir(path.join(tmp, 'ws'))
  server = http.createServer((req, res) => {
    const body = answer(new URL(req.url ?? '/', 'http://localhost').pathname)
    const status = body === null ? 404 : typeof body === 'number' ? body : typeof body === 'string' ? 301 : 200
    res.writeHead(status, { 'content-type': 'application/json', ...(status === 301 ? { location: String(body) } : {}) })
    res.end(JSON.stringify(status === 200 ? body : { message: `answer ${status}` }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterEach(async () => {
  globalThis.fetch = origFetch
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
  for (const [key, value] of origEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  await fs.rm(tmp, { recursive: true, force: true })
})

async function callTool(name: string, args: Record<string, unknown>) {
  const params = { name, arguments: args }
  const res = await handleMcpJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params })
  const { isError, content } = res!.result as { isError?: boolean; content: { text: string }[] }
  if (isError) throw new Error(content[0]!.text)
  return JSON.parse(content[0]!.text)
}

const giteaRepo = (name: string, fork = false) => ({
  id: 1,
  name,
  full_name: `acme/${name}`,
  owner: { id: 1, login: 'acme' },
  html_url: `${base}/acme/${name}`,
  clone_url: `${base}/acme/${name}.git`,
  default_branch: 'main',
  created_at: AT,
  updated_at: AT,
  private: false,
  fork,
  archived: false,
})

/** A Gitea with one repo whose CI failed; its old name leads to it, as after a rename. */
const gitea = (repo: ReturnType<typeof giteaRepo>, oldName?: string) => (pathname: string) => {
  if (/\/(users|orgs)\/acme\/repos$/.test(pathname)) return [repo]
  if (pathname.endsWith(`/repos/acme/${repo.name}`)) return repo
  if (oldName && pathname.endsWith(`/repos/acme/${oldName}`)) return pathname.replace(oldName, repo.name)
  if (pathname.endsWith('/commits/main/status')) {
    const status = { id: 1, context: 'ci', status: 'failure', target_url: '', description: '' }
    return { state: 'failure', sha: 'a'.repeat(40), total_count: 1, statuses: [status] }
  }
  return null
}

async function checkOut(name: string) {
  const dir = path.join(tmp, 'ws', name)
  execFileSync('git', ['init', '-q', dir])
  execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', `${base}/acme/${name}.git`])
  await saveAccounts([{ id: 'g', label: 'g', url: `${base}/acme`, forge: 'gitea', baseUrl: base, enabled: true }])
}

test('a checkout of a repo that was renamed on the forge gets its data', async () => {
  answer = gitea(giteaRepo('new-name'), 'old-name')
  await checkOut('old-name')
  const { repos } = await collectDashboardSnapshot({ force: true })
  expect(repos).toMatchObject([
    { key: 'acme/old-name', fullName: 'acme/new-name', ciState: 'FAILURE', local: { folderName: 'old-name' } },
  ])
  expect(findRepo(repos, 'acme/new-name')).toBe(repos[0]!)
  expect((await callTool('repodeck_overview', {})).totals).toMatchObject({ repos: 1, failingCi: 1, noForgeData: 0 })
})

test('a repo that no forge answers for has no CI state and no counts', async () => {
  answer = gitea(giteaRepo('app', true))
  await checkOut('app')
  const { repos } = await collectDashboardSnapshot({ force: true })
  expect(repos.map(hasForgeData)).toEqual([false])
  const overview = await callTool('repodeck_overview', {})
  expect(overview.totals).toMatchObject({ repos: 1, failingCi: 0, noForgeData: 1 })
  expect(overview.repos).toMatchObject([{ ciState: null, openPrCount: null, openIssueCount: null }])
})

test('the parts of the repo page that failed have an error, and are read again', async () => {
  const run = { id: 7, name: 'ci', head_branch: 'main', head_sha: 'a'.repeat(40), run_number: 12, event: 'push' }
  const release = { id: 1, tag_name: 'v1.0.0', name: 'v1.0.0', target_commitish: 'main', draft: false }
  const commit = { message: 'fix x', author: { name: 'u', email: 'e', date: AT } }
  const url = 'https://forge.test/x'
  const github = (pathname: string) => {
    if (pathname.endsWith('/actions/runs')) {
      const times = { created_at: AT, updated_at: AT, status: 'completed', conclusion: 'failure' }
      return { total_count: 1, workflow_runs: [{ ...run, ...times, workflow_id: 1, html_url: url, url }] }
    }
    if (pathname.endsWith('/releases')) {
      const links = { html_url: url, url, upload_url: url, assets: [], author: { login: 'u', id: 1 }, body: '' }
      return [{ ...release, ...links, prerelease: false, created_at: AT, published_at: AT }]
    }
    if (pathname.includes('/compare/')) {
      const commits = [
        { sha: 'b'.repeat(40), html_url: url, parents: [], commit: { ...commit, committer: commit.author } },
      ]
      return { status: 'ahead', ahead_by: 3, behind_by: 0, total_commits: 3, html_url: url, files: [], commits }
    }
    return null
  }
  const detail = () =>
    fetchForgeRepoDetail({
      repoUrl: 'https://github.com/acme/app',
      fullName: 'acme/app',
      defaultBranch: 'main',
      latestReleaseTag: 'v1.0.0',
      account: {
        id: 'g',
        label: 'g',
        url: 'https://github.com/acme',
        forge: 'github',
        baseUrl: base,
        tokenEnv: 'GITHUB_TOKEN',
        enabled: true,
      },
    })

  answer = (pathname) => (pathname.endsWith('/releases') ? github(pathname) : 403)
  const partial = await detail()
  expect(partial).toMatchObject({ workflowRuns: [], unreleasedTotal: null, recentReleases: [{ tagName: 'v1.0.0' }] })
  expect(Object.keys(partial.errors).sort()).toEqual(['unreleased', 'workflowRuns'])
  expect(partial.errors.workflowRuns).toContain('answer 403')

  answer = github
  const full = await detail()
  expect(full).toMatchObject({ workflowRuns: [{ runNumber: 12 }], unreleasedTotal: 3, errors: {} })
  // A complete answer is kept for a minute
  answer = () => 403
  expect(await detail()).toEqual(full)
})

const HOUR = 3600_000

/** `count` runs, newest first and `everyHours` apart, the oldest one failed. */
const workflowRuns = (count: number, everyHours: number) =>
  Array.from({ length: count }, (_, i) => {
    const at = new Date(Date.now() - (i + 1) * everyHours * HOUR).toISOString()
    const conclusion = i === count - 1 ? 'failure' : 'success'
    return { id: i + 1, status: 'completed', conclusion, created_at: at, run_started_at: at, updated_at: at }
  })

/** The activity of repos in the dashboard snapshot, with these runs on GitHub (null: HTTP 500). */
async function activityOf(runs: Record<string, ReturnType<typeof workflowRuns> | null>, failPage?: number) {
  const repos = Object.keys(runs).map((name, i) => ({
    key: `acme/${name}`,
    forge: 'github',
    accountId: 'gh',
    host: 'github.com',
    owner: 'acme',
    name,
    fullName: `acme/${name}`,
    url: `https://github.com/acme/${name}`,
    isArchived: false,
    pushedAt: new Date(Date.now() - i * 1000).toISOString(),
    defaultBranch: 'main',
    workflows: [],
    openPrs: [],
    openIssues: [],
    latestRelease: null,
    headCommit: null,
    local: null,
  }))
  await saveAccounts([{ id: 'gh', label: 'gh', url: 'https://github.com/acme', forge: 'github', enabled: true }])
  await writeCache('dashboard_snapshot_v7', { repos, workspaceFolders: [], accounts: [], stacks: [] })
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input))
    const name = /^\/repos\/acme\/(.+)\/actions\/runs$/.exec(url.pathname)?.[1]
    if (!name) return Response.json([])
    const size = Number(url.searchParams.get('per_page'))
    const page = Number(url.searchParams.get('page') ?? 1)
    const all = runs[name]
    if (!all || page === failPage) return new Response('', { status: 500 })
    return Response.json({ total_count: all.length, workflow_runs: all.slice((page - 1) * size, page * size) })
  }) as typeof fetch
  const snap = await collectActivitySnapshot({ force: true })
  return { ...snap, ci: snap.events.filter((e) => e.kind === 'ci') }
}

test('the activity has all CI runs of the last 7 days, also of busy repos', async () => {
  const { ci, missingRuns } = await activityOf({
    app: workflowRuns(270, 0.5),
    ...Object.fromEntries(Array.from({ length: 24 }, (_, i) => [`r${i}`, workflowRuns(49, 3)])),
  })
  expect(ci).toHaveLength(270 + 24 * 49)
  expect(ci.filter((e) => e.tone === 'danger')).toHaveLength(25)
  expect(missingRuns).toEqual([])
})

test('the activity says which CI runs it does not have', async () => {
  const busy = workflowRuns(520, 0.25)
  const capped = await activityOf({ busy, broken: null })
  expect(capped.ci).toHaveLength(500)
  expect(capped.githubError).toContain('acme/broken')
  expect(capped.missingRuns).toEqual([
    { repoKey: 'acme/busy', before: busy[499]!.created_at },
    { repoKey: 'acme/broken', before: null },
  ])

  const half = workflowRuns(150, 0.5)
  const partial = await activityOf({ half }, 2)
  expect(partial.missingRuns).toEqual([{ repoKey: 'acme/half', before: half[99]!.created_at }])

  const many = await activityOf(Object.fromEntries(Array.from({ length: 31 }, (_, i) => [`r${i}`, []])))
  expect(many.missingRuns).toEqual([{ repoKey: 'acme/r30', before: null }])
})

test('missing CI runs are named', () => {
  const missing = [
    { repoKey: 'acme/busy', before: AT },
    { repoKey: 'acme/broken', before: null },
  ]
  const text = missingRunsText(
    missing,
    (key) => key.slice(5),
    (iso) => iso.slice(0, 10),
  )
  expect(text).toBe('CI runs not loaded: busy before 2026-01-01, broken (none)')
  expect(missingRunsText([])).toBeNull()
  expect([...runsLoadedSince(missing, 5)]).toEqual([
    ['acme/busy', Date.parse(AT)],
    ['acme/broken', 5],
  ])
})

test('repodeck_overview refuses a repo or stack that does not exist', async () => {
  answer = gitea(giteaRepo('app'))
  await checkOut('app')
  await collectDashboardSnapshot({ force: true })
  await expect(callTool('repodeck_overview', { repo: 'ap' })).rejects.toThrow('Repo "ap" not found')
  for (const tool of ['repodeck_overview', 'repodeck_issues']) {
    await expect(callTool(tool, { stack: 'nope' })).rejects.toThrow('Stack "nope" not found, use one of: standalone')
  }
  for (const args of [{ repo: 'app' }, { repo: 'Acme/App' }, { stack: 'standalone' }]) {
    expect((await callTool('repodeck_overview', args)).repos).toMatchObject([{ repo: 'acme/app' }])
  }
})

test('repodeck_overview has a repo that is asked for by name also when it is not cloned', async () => {
  answer = gitea(giteaRepo('app'))
  await saveAccounts([{ id: 'g', label: 'g', url: `${base}/acme`, forge: 'gitea', baseUrl: base, enabled: true }])
  await collectDashboardSnapshot({ force: true })
  expect((await callTool('repodeck_overview', {})).repos).toEqual([])
  expect((await callTool('repodeck_overview', { repo: 'app' })).repos).toMatchObject([
    { ciState: 'FAILURE', local: null },
  ])
})
