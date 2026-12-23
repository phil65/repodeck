import { afterEach, beforeEach, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { saveAccounts } from '../src/server/accounts'
import { invalidateRepoPathIndex } from '../src/server/workspaces'
import { collectLocalActivity, worktreeRootsFor } from '../src/server/local-activity'

const KEYS = ['REPODECK_CACHE_DIR', 'REPODECK_ROOT', 'REPODECK_CLAUDE_PROJECTS_DIR', 'REPODECK_MIRROR']
const origEnv = KEYS.map((key) => [key, process.env[key]] as const)
const SECRET = 'PRIVATE-PROMPT-CONTENT-123'
let tmp = ''

function git(cwd: string, ...args: string[]) {
  execFileSync('git', args, { cwd, stdio: 'ignore' })
}

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'repodeck-local-'))
  const ws = path.join(tmp, 'ws')
  process.env.REPODECK_CACHE_DIR = path.join(tmp, 'cache')
  process.env.REPODECK_ROOT = ws
  process.env.REPODECK_CLAUDE_PROJECTS_DIR = path.join(tmp, 'claude')
  delete process.env.REPODECK_MIRROR
  await saveAccounts([])
  invalidateRepoPathIndex()

  const repo = path.join(ws, 'app')
  await fs.mkdir(repo, { recursive: true })
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'remote', 'add', 'origin', 'https://github.com/acme/app.git')
  await fs.writeFile(path.join(repo, 'README.md'), 'x\n')
  git(repo, 'add', '.')
  git(repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'init')
  git(repo, 'worktree', 'add', '-q', '-b', 'feat/y', path.join(tmp, '.ws-worktrees', 'app-feat'))

  const proj = path.join(tmp, 'claude', '-x-app')
  await fs.mkdir(path.join(proj, 'sess-a', 'subagents'), { recursive: true })
  const lines = (cwd: string, id: string) =>
    [
      JSON.stringify({ type: 'mode', sessionId: id }),
      JSON.stringify({
        type: 'user',
        sessionId: id,
        cwd,
        gitBranch: 'feat/y',
        entrypoint: 'cli',
        timestamp: new Date(Date.now() - 30 * 60_000).toISOString(),
        message: { role: 'user', content: SECRET },
      }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: SECRET }] } }),
    ].join('\n')
  await fs.writeFile(
    path.join(proj, 'sess-a.jsonl'),
    lines(path.join(tmp, '.ws-worktrees', 'app-feat', 'src'), 'sess-a'),
  )
  await fs.writeFile(path.join(proj, 'sess-b.jsonl'), lines(path.join(tmp, 'elsewhere'), 'sess-b'))
  // Old session: out of range
  const old = path.join(proj, 'sess-old.jsonl')
  await fs.writeFile(old, lines(repo, 'sess-old'))
  const past = new Date(Date.now() - 9 * 24 * 3600_000)
  await fs.utimes(old, past, past)
  // The same session resumed earlier from the main checkout: older file, must not win
  const proj2 = path.join(tmp, 'claude', '-x-app-main')
  await fs.mkdir(proj2, { recursive: true })
  const resumed = path.join(proj2, 'sess-a.jsonl')
  await fs.writeFile(resumed, lines(repo, 'sess-a'))
  const earlier = new Date(Date.now() - 3 * 3600_000)
  await fs.utimes(resumed, earlier, earlier)
  // Sub-agent transcripts are not sessions
  await fs.writeFile(path.join(proj, 'sess-a', 'subagents', 'agent-1.jsonl'), lines(repo, 'sub'))
})

afterEach(async () => {
  for (const [key, value] of origEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  await fs.rm(tmp, { recursive: true, force: true })
})

test('worktree roots follow the workspace convention', () => {
  expect(worktreeRootsFor(['/home/u/dev/oss'])).toEqual(['/home/u/dev/.oss-worktrees'])
})

test('collects sessions and worktrees with metadata only', async () => {
  const snap = await collectLocalActivity()
  const sessions = snap.items.filter((i) => i.kind === 'session')
  // sess-b ran in a temp folder outside every repo: dropped; sess-old is older than 7 days
  expect(sessions.map((s) => s.id)).toEqual(['session:sess-a'])

  const a = sessions.find((s) => s.id === 'session:sess-a')!
  expect(a.repoKey).toBe('acme/app')
  expect(a.worktree).toBe('app-feat')
  expect(a.ref).toBe('feat/y')
  expect(a.status).toBe('running') // just written
  expect(a.endTimestamp).toBeNull()

  expect(snap.worktrees.map((w) => [w.repoKey, w.name, w.branch])).toEqual([['acme/app', 'app-feat', 'feat/y']])
  expect(snap.items.some((i) => i.kind === 'worktree' && i.worktree === 'app-feat')).toBe(true)

  // Nothing of the conversation reaches the result
  expect(JSON.stringify(snap)).not.toContain(SECRET)
})

test('refuses to run on a server mirror', async () => {
  process.env.REPODECK_MIRROR = '1'
  await expect(collectLocalActivity()).rejects.toThrow(/local RepoDeck/)
})
