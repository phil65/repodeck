import { afterEach, beforeEach, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { hasForgeData } from '../src/lib/forge-data'
import { saveAccounts } from '../src/server/accounts'
import { collectDashboardSnapshot } from '../src/server/collector'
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
