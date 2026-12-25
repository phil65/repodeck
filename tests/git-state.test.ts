import { afterEach, beforeEach, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { needsLocalCheck } from '../src/lib/local-git'
import { saveAccounts } from '../src/server/accounts'
import { collectDashboardSnapshot } from '../src/server/collector'
import {
  applyGitHunk,
  createGitStash,
  getGitBranches,
  getGitCommitDetail,
  getGitFileDiff,
  getGitRepoState,
  getGitStashFileDiff,
} from '../src/server/git-local'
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

test('a branch whose upstream was deleted says so, with the commits that were never pushed', async () => {
  const remote = path.join(tmp, 'remote.git')
  execFileSync('git', ['init', '-q', '--bare', remote])
  git('remote', 'add', 'server', remote)
  git('push', '-q', '-u', 'server', 'main')
  git('checkout', '-q', '-b', 'feat/x')
  await write('b.txt', 'two\n')
  commit('pushed')
  git('push', '-q', '-u', 'server', 'feat/x')
  expect(await scan()).toMatchObject({ hasUpstream: true, upstreamGone: false, ahead: 0 })

  await write('b.txt', 'three\n')
  commit('not pushed')
  git('push', '-q', 'server', '--delete', 'feat/x')
  git('fetch', '-q', '--prune', 'server')
  // `pushed` was on the deleted branch only
  expect(await scan()).toMatchObject({ branch: 'feat/x', upstreamGone: true, ahead: 2, behind: 0 })
  expect((await overview()).repos[0].local).toMatchObject({ upstreamGone: true, ahead: 2 })
  const state = await getGitRepoState({ repoKey: 'acme/app' })
  expect(state).toMatchObject({ upstream: 'server/feat/x', upstreamGone: true, ahead: 2 })

  git('checkout', '-q', 'main')
  expect(await scan()).toMatchObject({ branch: 'main', upstreamGone: false, ahead: 0 })
  const branches = (await getGitBranches('acme/app')).filter((b) => b.kind === 'local')
  expect(branches.map((b) => [b.name, b.upstreamGone, b.ahead])).toEqual([
    ['feat/x', true, 2],
    ['main', false, 0],
  ])
})

test('a clone of an empty repo has no deleted upstream', async () => {
  const remote = path.join(tmp, 'remote.git')
  execFileSync('git', ['init', '-q', '--bare', remote])
  await fs.rm(repo, { recursive: true })
  execFileSync('git', ['clone', '-q', remote, repo], { stdio: 'pipe' })
  git('remote', 'set-url', 'origin', 'https://github.com/acme/app.git')
  expect(await scan()).toMatchObject({ branch: 'main', upstreamGone: false, ahead: 0 })
  expect(await getGitRepoState({ repoKey: 'acme/app' })).toMatchObject({ branch: 'main', upstreamGone: false })
})

test('diffs can be read and applied whatever the git settings of the user are', async () => {
  const settings = {
    plain: '',
    external: '[diff]\n\texternal = echo\n',
    color: '[color]\n\tui = always\n',
    noPrefix: '[diff]\n\tnoprefix = true\n',
    mnemonicPrefix: '[diff]\n\tmnemonicPrefix = true\n',
    textconv: '[diff "x"]\n\ttextconv = echo\n\tcommand = echo\n',
  }
  const config = await fs.readFile(process.env.GIT_CONFIG_GLOBAL!, 'utf8')
  await write('.gitattributes', 'a.txt diff=x\n')
  commit('attributes')
  const oid = git('rev-list', '--max-parents=0', 'HEAD').trim()
  const file = { repoKey: 'acme/app', filePath: 'a.txt' }
  const changes = (diff: Awaited<ReturnType<typeof getGitFileDiff>>) =>
    diff.hunks.flatMap((h) => h.lines.filter((l) => l.kind !== 'context').map((l) => [l.kind, l.content]))

  for (const [name, setting] of Object.entries(settings)) {
    await fs.writeFile(process.env.GIT_CONFIG_GLOBAL!, config + setting)
    await write('a.txt', 'two\n')
    const diff = await getGitFileDiff(file)
    const seen = {
      working: changes(diff),
      commit: changes(await getGitFileDiff({ ...file, commitOid: oid })),
      staged: (
        await applyGitHunk({ ...file, ...diff, hunkRawLines: diff.hunks[0]?.rawLines ?? ['x'], action: 'stage' })
      ).stderr,
    }
    await createGitStash({ repoKey: 'acme/app' })
    const stash = changes(await getGitStashFileDiff({ ...file, stashRef: 'stash@{0}' }))
    expect({ name, ...seen, stash }).toEqual({
      name,
      working: [
        ['del', 'one'],
        ['add', 'two'],
      ],
      commit: [['add', 'one']],
      staged: '',
      stash: [
        ['del', 'one'],
        ['add', 'two'],
      ],
    })
  }
})

test('a file that became a symlink counts as changed', async () => {
  await fs.rm(path.join(repo, 'a.txt'))
  await fs.symlink('b.txt', path.join(repo, 'a.txt'))
  const state = () => getGitRepoState({ repoKey: 'acme/app' })
  expect(await state()).toMatchObject({ unstagedCount: 1, stagedCount: 0, workingFiles: [{ status: 'T' }] })
  git('add', '-A')
  expect(await state()).toMatchObject({ unstagedCount: 0, stagedCount: 1, workingFiles: [{ status: 'T' }] })
  commit('link')
  const { files } = await getGitCommitDetail({ repoKey: 'acme/app', oid: git('rev-parse', 'HEAD').trim() })
  expect(files).toMatchObject([{ path: 'a.txt', status: 'T' }])
})

test('local branches with a slash are not taken for remote ones', async () => {
  git('branch', 'feat/search')
  git('tag', 'v1/beta')
  git('update-ref', 'refs/remotes/origin/feat/search', 'HEAD')
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/feat/search')
  const refs = [
    { name: 'main', kind: 'head', isCurrent: true },
    { name: 'v1/beta', kind: 'tag' },
    { name: 'origin/feat/search', kind: 'remote' },
    { name: 'feat/search', kind: 'local' },
  ]
  const { commits } = await getGitRepoState({ repoKey: 'acme/app' })
  expect(commits[0]!.refs).toEqual(expect.arrayContaining(refs))
  expect(commits[0]!.refs).toHaveLength(refs.length)
  expect((await getGitCommitDetail({ repoKey: 'acme/app', oid: commits[0]!.oid })).subject).toBe('first')

  git('checkout', '-q', '--detach')
  expect((await getGitRepoState({ repoKey: 'acme/app' })).commits[0]!.refs[0]).toEqual({
    name: 'HEAD',
    kind: 'head',
    isCurrent: true,
  })
})
