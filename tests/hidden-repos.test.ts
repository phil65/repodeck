import { afterEach, beforeEach, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { saveAccounts } from '../src/server/accounts'
import { collectDashboardSnapshot, readCachedDashboardSnapshot } from '../src/server/collector'
import { setReposHidden } from '../src/server/hidden-repos'
import { handleMcpJsonRpc } from '../src/server/mcp-server'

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
