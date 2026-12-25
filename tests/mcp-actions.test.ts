import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import type { DashboardSnapshot, RepoRecord } from '../src/lib/types'
import { saveAccounts } from '../src/server/accounts'
import { collectDashboardSnapshot } from '../src/server/collector'
import { handleMcpJsonRpc } from '../src/server/mcp-server'
import { saveStoredRunners } from '../src/server/runners'
import { matchT3Project } from '../src/server/t3-client'
import { collectWatchersSnapshot } from '../src/server/watchers'

const KEYS = ['REPODECK_CACHE_DIR', 'REPODECK_ROOT', 'REPODECK_MIRROR']
const origEnv = KEYS.map((key) => [key, process.env[key]] as const)
let tmp = ''
const folder = (name: string) => path.join(tmp, 'ws', name)

async function addRepo(name: string, remote: string) {
  await fs.mkdir(folder(name), { recursive: true })
  execFileSync('git', ['init', '-q'], { cwd: folder(name) })
  execFileSync('git', ['remote', 'add', 'origin', `https://github.com/${remote}.git`], { cwd: folder(name) })
}

/** The fields the tests read from the tools' answers; a refusal has only `error`. */
interface ToolAnswer {
  error?: string
  ranAt?: string
  run?: { repoKey: string; t3ProjectId: string | null }
}

async function callTool(name: string, args: Record<string, unknown>): Promise<ToolAnswer> {
  const res = await handleMcpJsonRpc({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: args },
  })
  const result = res!.result as { isError: boolean; content: { text: string }[] }
  const text = result.content[0]!.text
  return result.isError ? { error: text } : JSON.parse(text)
}

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'repodeck-actions-'))
  process.env.REPODECK_CACHE_DIR = path.join(tmp, 'cache')
  process.env.REPODECK_ROOT = path.join(tmp, 'ws')
  delete process.env.REPODECK_MIRROR
  await saveAccounts([])
})

afterEach(async () => {
  for (const [key, value] of origEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  await fs.rm(tmp, { recursive: true, force: true })
})

test('repodeck_run_task with a short name counts for the watchers view (#38)', async () => {
  await addRepo('app', 'acme/app')
  await fs.writeFile(
    path.join(folder('app'), '.repodeck.toml'),
    'version = 1\n[[tasks]]\nid = "check"\nname = "Check"\ncmd = "echo done"\n',
  )
  for (const repo of ['app', 'Acme/App']) {
    const run = await callTool('repodeck_run_task', { repo, taskId: 'check' })
    expect(run).toMatchObject({ repoKey: 'acme/app', ok: true, output: 'done' })
    const { tasks } = await collectWatchersSnapshot({ force: true })
    expect(tasks.find((t) => t.id === 'check')?.lastRun?.ranAt).toBe(run.ranAt!)
  }
})

describe('repodeck_dispatch_t3 (#42)', () => {
  let server: http.Server
  let projects: Array<{ id: string; name: string; workspaceRoot: string }> = []
  let launches: Array<Record<string, unknown>> = []

  // The T3 tools a dispatch calls
  const tools: Record<string, (args: Record<string, unknown>) => unknown> = {
    t3_environment_read: () => ({}),
    t3_environment_links: () => ({ links: [] }),
    t3_project_list: () => ({ projects }),
    t3_thread_launch: (args) => {
      launches.push(args)
      return { threadId: 'thread-1' }
    },
  }

  beforeEach(async () => {
    launches = []
    server = http.createServer(async (req, res) => {
      let body = ''
      for await (const chunk of req) body += String(chunk)
      const msg = JSON.parse(body) as {
        id?: number
        method: string
        params?: { name: string; arguments: Record<string, unknown> }
      }
      const headers = { 'content-type': 'application/json', 'mcp-session-id': 's' }
      if (msg.id === undefined) return void res.writeHead(202, headers).end()
      const answer = msg.method === 'tools/call' ? tools[msg.params!.name]?.(msg.params!.arguments) : {}
      const result = msg.method === 'tools/call' ? { structuredContent: answer ?? {} } : {}
      res.writeHead(200, headers).end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    await saveStoredRunners([
      {
        id: 't3-1',
        kind: 't3',
        label: 'Hub',
        baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        environmentId: 'env-1',
        accessToken: 'token',
        expiresAt: '2100-01-01T00:00:00Z',
        scopes: [],
        access: 'auto',
        clientId: 'client',
        enabled: true,
        createdAt: '2026-01-01T00:00:00Z',
      },
    ])
    await addRepo('lib', 'acme/lib')
    await addRepo('lib-fork', 'other/lib')
    await setForgeAnswer({ 'acme/lib': { pushedAt: '2026-01-01T00:00:00Z', defaultBranch: 'master' } })
  })

  afterEach(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
  })

  /** What the forge would have said about these repos, put into the cached snapshot. */
  async function setForgeAnswer(answers: Record<string, Partial<RepoRecord>>) {
    await collectDashboardSnapshot({ force: true })
    const dir = process.env.REPODECK_CACHE_DIR!
    const file = path.join(
      dir,
      (await fs.readdir(dir)).find((f) => f.startsWith('dashboard_snapshot_'))!,
    )
    const cached = JSON.parse(await fs.readFile(file, 'utf8')) as { data: DashboardSnapshot }
    cached.data.repos = cached.data.repos.map((r) => ({ ...r, ...answers[r.key] }))
    await fs.writeFile(file, JSON.stringify(cached))
  }

  const dispatch = (repo: string, args: Record<string, unknown> = {}) =>
    callTool('repodeck_dispatch_t3', { repo, title: 'Title', prompt: 'Prompt', ...args })

  test('takes the project in the folder of the repo and its default branch', async () => {
    projects = [
      { id: 'p-fork', name: 'lib', workspaceRoot: folder('lib-fork') },
      { id: 'p-main', name: 'lib', workspaceRoot: folder('lib') },
    ]
    expect((await dispatch('acme/lib')).run?.t3ProjectId).toBe('p-main')
    // The forge gave no answer about this one: its `defaultBranch` is just what is checked out
    expect((await dispatch('other/lib')).run?.t3ProjectId).toBe('p-fork')
    await dispatch('acme/lib', { baseRef: 'origin/next' })
    expect(launches.map((l) => [l.projectId, l.workspaceStrategy])).toEqual([
      ['p-main', { type: 'worktree', baseRef: 'origin/master' }],
      ['p-fork', { type: 'worktree', baseRef: 'origin/main' }],
      ['p-main', { type: 'worktree', baseRef: 'origin/next' }],
    ])
  })

  test('saves the run under the full repo key', async () => {
    await addRepo('tool', 'acme/tool')
    await setForgeAnswer({})
    projects = [{ id: 'p-tool', name: 'tool', workspaceRoot: folder('tool') }]
    for (const repo of ['tool', 'Acme/Tool']) expect((await dispatch(repo)).run?.repoKey).toBe('acme/tool')
    // A name that no known repo has stays as it is
    expect((await dispatch('gone')).run?.repoKey).toBe('gone')
  })

  test("another repo's project is no match, and several matches are refused", async () => {
    projects = [{ id: 'p-main', name: 'lib', workspaceRoot: folder('lib') }]
    expect((await dispatch('other/lib', { workspaceStrategy: 'worktree' })).error).toContain('No T3 project matching')

    projects = [
      { id: 'p-1', name: 'lib', workspaceRoot: '/srv/a/lib' },
      { id: 'p-2', name: 'lib', workspaceRoot: '/srv/b/lib' },
    ]
    expect((await dispatch('acme/lib')).error).toContain('Several T3 projects match "acme/lib"')
    expect(launches).toEqual([])
    expect((await dispatch('acme/lib', { workspaceStrategy: 'scratch' })).run?.t3ProjectId).toBeNull()
  })

  test('matches by full name, folder and bare name, in this order', () => {
    const project = (id: string, name: string, workspaceRoot: string | null = null) => ({
      id,
      name,
      workspaceRoot,
      environmentId: 'env-1',
    })
    const named = project('named', 'Acme/Lib')
    const local = project('local', 'x', '/home/me/checkout/')
    const nested = project('nested', 'lib', '/srv/acme/lib')
    const bare = project('bare', 'lib', '/srv/lib')
    const repo = { key: 'github.example/acme/lib', localPath: '/home/me/checkout' }
    const match = (...list: Parameters<typeof matchT3Project>[0]) => matchT3Project(list, repo, [])?.id
    expect(match(bare, nested, local, named)).toBe('named')
    expect(match(bare, nested, local)).toBe('local')
    expect(match(bare, nested)).toBe('nested')
    expect(match(bare)).toBe('bare')
    expect(match(bare, { ...bare, id: 'same folder' })).toBe('bare')
    expect(match(project('other', 'mylib', '/srv/mylib'))).toBeUndefined()
    expect(matchT3Project([nested], { key: 'lib' }, [])?.id).toBe('nested')
  })
})
