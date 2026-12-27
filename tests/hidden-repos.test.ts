import { afterEach, beforeEach, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { saveAccounts } from '../src/server/accounts'
import { collectDashboardSnapshot, readCachedDashboardSnapshot } from '../src/server/collector'
import { hiddenRepoRef, hidesRepo } from '../src/lib/hidden-repos'
import { getHiddenRepoKeys, setReposHidden } from '../src/server/hidden-repos'
import { handleMcpJsonRpc } from '../src/server/mcp-server'
import { invalidateRepoPathIndex } from '../src/server/workspaces'

const KEYS = ['REPODECK_CACHE_DIR', 'REPODECK_ROOT']
const origFetch = globalThis.fetch
const origEnv = KEYS.map((key) => [key, process.env[key]] as const)
let tmp = ''

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'repodeck-hidden-'))
  process.env.REPODECK_CACHE_DIR = path.join(tmp, 'cache')
  process.env.REPODECK_ROOT = path.join(tmp, 'ws')
  for (const name of ['app', 'old']) {
    const repo = path.join(tmp, 'ws', name)
    await fs.mkdir(repo, { recursive: true })
    execFileSync('git', ['init', '-q'], { cwd: repo })
    execFileSync('git', ['remote', 'add', 'origin', `https://github.com/acme/${name}.git`], {
      cwd: repo,
    })
    await fs.writeFile(
      path.join(repo, 'pyproject.toml'),
      `[project]\nname = "${name}"\nversion = "1.0.0"\ndependencies = ["dep"]\n`,
    )
    await fs.writeFile(path.join(repo, 'uv.lock'), '[[package]]\nname = "dep"\nversion = "1.0.0"\n')
  }
  await saveAccounts([])
  globalThis.fetch = (async () => Response.json({ info: { version: '2.0.0' } })) as unknown as typeof fetch
})

afterEach(async () => {
  globalThis.fetch = origFetch
  for (const [key, value] of origEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  await fs.rm(tmp, { recursive: true, force: true })
})

async function callTool(name: string, args: Record<string, unknown> = {}) {
  const res = (await handleMcpJsonRpc({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: args },
  })) as any
  return JSON.parse(res.result.content[0].text)
}

test('hiding shows up in cached snapshots at once and can be undone', async () => {
  const hiddenIn = (snap: Awaited<ReturnType<typeof readCachedDashboardSnapshot>>) =>
    snap!.repos.filter((r) => r.isHidden).map((r) => r.key)

  expect(hiddenIn(await collectDashboardSnapshot({ force: true }))).toEqual([])
  expect(await setReposHidden(['acme/old', 'acme/gone'], true)).toEqual(['acme/gone', 'acme/old'])
  expect(hiddenIn(await readCachedDashboardSnapshot())).toEqual(['acme/old'])
  expect(hiddenIn(await collectDashboardSnapshot())).toEqual(['acme/old'])
  expect(hiddenIn(await collectDashboardSnapshot({ force: true }))).toEqual(['acme/old'])
  expect(await setReposHidden(['acme/old'], false)).toEqual(['acme/gone'])
  expect(hiddenIn(await readCachedDashboardSnapshot())).toEqual([])
})

test('of two repos with the same name on two hosts, the hidden one stays hidden when the short key moves', async () => {
  const repo = path.join(tmp, 'ws', 'zz-old')
  execFileSync('git', ['init', '-q', repo])
  execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', 'https://codeberg.org/acme/old.git'])
  const hosts = (snap: Awaited<ReturnType<typeof collectDashboardSnapshot>>) =>
    snap.repos
      .filter((r) => r.name === 'old')
      .map((r) => `${r.key} ${r.host} ${r.isHidden}`)
      .sort()

  const snap = await collectDashboardSnapshot({ force: true })
  expect(hosts(snap)).toEqual(['acme/old github.com false', 'codeberg.org/acme/old codeberg.org false'])
  const github = snap.repos.find((r) => r.key === 'acme/old')!
  await setReposHidden([hiddenRepoRef(github)], true)

  await fs.rename(path.join(tmp, 'ws', 'old'), path.join(tmp, 'ws', 'zzz-old'))
  const moved = await collectDashboardSnapshot({ force: true })
  expect(hosts(moved)).toEqual(['acme/old codeberg.org false', 'github.com/acme/old github.com true'])

  invalidateRepoPathIndex()
  expect(await getHiddenRepoKeys()).toEqual(new Set(['github.com/acme/old']))

  const now = moved.repos.find((r) => r.host === 'github.com' && r.name === 'old')!
  expect(await setReposHidden([hiddenRepoRef(now)], false)).toEqual([])
})

test('entries from before the full name was stored keep working', async () => {
  await setReposHidden(['acme/old', 'codeberg.org/acme/x'], true)
  const old = (await collectDashboardSnapshot({ force: true })).repos.find((r) => r.key === 'acme/old')!
  expect(old.isHidden).toBe(true)
  expect(await setReposHidden([hiddenRepoRef(old)], false)).toEqual(['codeberg.org/acme/x'])
})

test('a name shows a repo again, however it is written', async () => {
  await setReposHidden([{ key: 'acme/old', repo: 'github.com/acme/old' }, 'Acme/App'], true)
  expect(await setReposHidden(['github.com/acme/old', 'acme/app'], false)).toEqual([])
})

test('a repo that was renamed on the forge stays hidden', () => {
  const entry = { key: 'acme/old', repo: 'github.com/acme/old' }
  expect(hidesRepo(entry, { key: 'acme/old', repo: 'github.com/acme/new' })).toBe(true)
  expect(hidesRepo(entry, { key: 'acme/old', repo: 'codeberg.org/acme/old' })).toBe(false)
})

test('MCP tools leave hidden repos out unless asked for by name', async () => {
  await setReposHidden(['acme/old'], true)

  const overview = await callTool('repodeck_overview')
  expect(overview.repos.map((r: any) => r.repo)).toEqual(['acme/app'])
  const named = await callTool('repodeck_overview', { repo: 'acme/old' })
  expect(named.repos.map((r: any) => r.repo)).toEqual(['acme/old'])

  const deps = await callTool('repodeck_outdated_deps')
  expect(deps.entries.map((e: any) => e.repoKey)).toEqual(['acme/app'])
  expect((await callTool('repodeck_outdated_deps', { repo: 'acme/old' })).matchedCount).toBe(1)

  const order = await callTool('repodeck_dep_graph')
  expect(order.releaseOrder.map((r: any) => r.repo)).toEqual(['acme/app'])
})
