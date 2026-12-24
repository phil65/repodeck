import { afterEach, beforeEach, expect, setSystemTime, test } from 'bun:test'
import fs from 'node:fs/promises'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import type { ForgeAccountConfig } from '../src/lib/types'
import { saveAccounts } from '../src/server/accounts'
import { collectDashboardSnapshot } from '../src/server/collector'
import { syncForgeAccount } from '../src/server/forges'
import { handleMcpJsonRpc } from '../src/server/mcp-server'

const KEYS = ['REPODECK_CACHE_DIR', 'REPODECK_ROOT']
const origEnv = KEYS.map((key) => [key, process.env[key]] as const)
const MINUTE = 60_000

let tmp = ''
let forge: FakeGitea
const extra: FakeGitea[] = []

/** The parts of the Gitea API a sync reads: one repo `me/lib` with a CI state. */
interface FakeGitea {
  account: ForgeAccountConfig
  ci: string
  /** Requests about the repo itself, not the repo list */
  detailReads: number
  down: boolean
  close(): Promise<void>
}

async function startGitea(id: string): Promise<FakeGitea> {
  const server = http.createServer((req, res) => {
    const answer = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    const { pathname } = new URL(req.url ?? '/', 'http://localhost')
    if (fake.down) return answer(401, { message: 'token expired' })
    if (pathname.endsWith('/users/me/repos')) {
      const at = '2026-01-01T00:00:00Z'
      return answer(200, [
        {
          id: 1,
          name: 'lib',
          full_name: 'me/lib',
          owner: { id: 1, login: 'me' },
          html_url: `${base}/me/lib`,
          clone_url: `${base}/me/lib.git`,
          default_branch: 'main',
          created_at: at,
          updated_at: at,
          private: false,
          fork: false,
          archived: false,
        },
      ])
    }
    fake.detailReads++
    if (pathname.endsWith('/commits/main/status')) {
      const status = { id: 1, context: 'ci', status: fake.ci, target_url: '', description: '' }
      return answer(200, { state: fake.ci, sha: 'a'.repeat(40), total_count: 1, statuses: [status] })
    }
    return answer(404, { message: 'not found' })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const fake: FakeGitea = {
    account: { id, label: id, url: `${base}/me`, forge: 'gitea', baseUrl: base, enabled: true },
    ci: 'success',
    detailReads: 0,
    down: false,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      }),
  }
  return fake
}

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'repodeck-forge-'))
  process.env.REPODECK_CACHE_DIR = path.join(tmp, 'cache')
  process.env.REPODECK_ROOT = path.join(tmp, 'ws')
  await fs.mkdir(path.join(tmp, 'ws'))
  forge = await startGitea('one')
})

afterEach(async () => {
  setSystemTime()
  await Promise.all([forge, ...extra.splice(0)].map((f) => f.close()))
  for (const [key, value] of origEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  await fs.rm(tmp, { recursive: true, force: true })
})

test('a failing account is in the cached snapshot, next to what the others answered (#34)', async () => {
  const other = await startGitea('two')
  extra.push(other)
  await saveAccounts([forge.account, other.account])
  const good = await collectDashboardSnapshot({ force: true })
  expect(good.githubError).toBeNull()

  other.down = true
  forge.ci = 'failure'
  await collectDashboardSnapshot({ force: true })

  const cached = await collectDashboardSnapshot()
  expect(cached.fromCache).toBe(true)
  expect(cached.githubError).toContain('two: ')
  expect(cached.accounts.map((a) => [a.id, a.error === null, a.repoCount])).toEqual([
    ['one', true, 1],
    ['two', false, 1],
  ])
  // The failing account keeps the repos of its last sync
  expect(cached.repos.map((r) => [r.accountId, r.ciState]).sort()).toEqual([
    ['one', 'FAILURE'],
    ['two', 'SUCCESS'],
  ])

  const res = await handleMcpJsonRpc({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'repodeck_overview', arguments: { workspaceOnly: false } },
  })
  const { structuredContent } = res!.result as {
    structuredContent: { forgeErrors: string | null; totals: { failingCi: number } }
  }
  expect(structuredContent.forgeErrors).toBe(cached.githubError)
  expect(structuredContent.totals.failingCi).toBe(1)
})

test('regular syncs read every repo in full after 30 minutes (#35)', async () => {
  const start = Date.parse('2026-01-02T00:00:00Z')
  const syncAt = async (minutes: number, opts?: { force?: boolean }) => {
    setSystemTime(new Date(start + minutes * MINUTE))
    const before = forge.detailReads
    const { repos, error } = await syncForgeAccount(forge.account, opts)
    expect(error).toBeNull()
    return { ci: repos[0]!.ciState, full: forge.detailReads > before }
  }
  expect(await syncAt(0)).toEqual({ ci: 'SUCCESS', full: true })
  forge.ci = 'failure'
  for (let minutes = 5; minutes <= 30; minutes += 5) {
    expect(await syncAt(minutes)).toEqual({ ci: 'SUCCESS', full: false })
  }
  expect(await syncAt(35)).toEqual({ ci: 'FAILURE', full: true })
  expect(await syncAt(40)).toEqual({ ci: 'FAILURE', full: false })

  // A forced sync is a full read, too: the next one is due 30 minutes after it
  expect(await syncAt(60, { force: true })).toEqual({ ci: 'FAILURE', full: true })
  expect(await syncAt(70)).toEqual({ ci: 'FAILURE', full: false })
  expect(await syncAt(95)).toEqual({ ci: 'FAILURE', full: true })
})
