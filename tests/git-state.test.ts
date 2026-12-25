import { afterEach, beforeEach, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { needsLocalCheck } from '../src/lib/local-git'
import { saveAccounts } from '../src/server/accounts'
import { collectDashboardSnapshot } from '../src/server/collector'
import { getGitRepoState } from '../src/server/git-local'
import { handleMcpJsonRpc } from '../src/server/mcp-server'

const KEYS = ['REPODECK_CACHE_DIR', 'REPODECK_ROOT', 'REPODECK_MIRROR', 'HOME', 'GIT_CONFIG_GLOBAL']
const origEnv = KEYS.map((key) => [key, process.env[key]] as const)
let tmp = ''
let repo = ''

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'repodeck-git-state-'))
  process.env.REPODECK_CACHE_DIR = path.join(tmp, 'cache')
  process.env.REPODECK_ROOT = path.join(tmp, 'ws')
  process.env.GIT_CONFIG_GLOBAL = path.join(tmp, 'gitconfig')
  delete process.env.REPODECK_MIRROR
  await fs.writeFile(
    process.env.GIT_CONFIG_GLOBAL,
    '[user]\n\tname = dev\n\temail = dev@example.com\n[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n',
  )
  repo = path.join(tmp, 'ws', 'app')
  await fs.mkdir(repo, { recursive: true })
  git('init', '-q')
  git('remote', 'add', 'origin', 'https://github.com/acme/app.git')
  await write('a.txt', 'one\n')
  commit('first')
  await saveAccounts([])
})

afterEach(async () => {
  for (const [key, value] of origEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  await fs.rm(tmp, { recursive: true, force: true })
})

const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: 'pipe' })
const write = (name: string, content: string) => fs.writeFile(path.join(repo, name), content)
const commit = (message: string) => {
  git('add', '-A')
  git('commit', '-q', '-m', message)
}

/** The app repo in a new scan of the workspace. */
async function scan() {
  const { repos } = await collectDashboardSnapshot({ force: true })
  return repos.find((r) => r.key === 'acme/app')!.local!
}

async function overview(args: Record<string, unknown> = {}) {
  const params = { name: 'repodeck_overview', arguments: args }
  const res = await handleMcpJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params })
  return JSON.parse((res!.result as { content: { text: string }[] }).content[0]!.text)
}

test('a repo whose git status fails is not shown as clean', async () => {
  expect(await scan()).toMatchObject({ branch: 'main', dirtyCount: 0 })
  expect(needsLocalCheck(await scan())).toBe(false)

  await fs.writeFile(path.join(repo, '.git', 'index'), 'no index')
  const local = await scan()
  expect(local).toMatchObject({ dirtyCount: null, statusError: expect.stringContaining('index') })
  expect(needsLocalCheck(local)).toBe(true)

  const { totals, repos } = await overview({ attention: 'dirty' })
  expect(totals).toMatchObject({ repos: 1, dirtyRepos: 0, gitStatusFailed: 1 })
  expect(repos[0].local).toMatchObject({ dirtyCount: null, ahead: null, behind: null })
  await expect(getGitRepoState({ repoKey: 'acme/app' })).rejects.toThrow(/^git status failed: .*index/s)
})
