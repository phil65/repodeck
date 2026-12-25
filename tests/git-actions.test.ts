import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { saveAccounts } from '../src/server/accounts'
import {
  applyGitHunk,
  applyGitStash,
  discardGitFile,
  getGitFileDiff,
  getGitStashes,
  stageGitFiles,
  unstageGitFiles,
} from '../src/server/git-local'

const KEYS = ['REPODECK_CACHE_DIR', 'REPODECK_ROOT', 'REPODECK_MIRROR']
const origEnv = KEYS.map((key) => [key, process.env[key]] as const)
const repoKey = 'acme/app'
let tmp = ''
let repo = ''

const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'latin1' })
const write = (name: string, bytes: string) => fs.writeFile(path.join(repo, name), Buffer.from(bytes, 'latin1'))
const read = async (name: string) => (await fs.readFile(path.join(repo, name))).toString('latin1')
const stagedNames = () => git('diff', '--cached', '--name-only').split('\n').filter(Boolean)

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'repodeck-git-actions-'))
  process.env.REPODECK_CACHE_DIR = path.join(tmp, 'cache')
  process.env.REPODECK_ROOT = path.join(tmp, 'ws')
  delete process.env.REPODECK_MIRROR
  repo = path.join(tmp, 'ws', 'app')
  await fs.mkdir(repo, { recursive: true })
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test Dev')
  git('config', 'core.autocrlf', 'false')
  git('remote', 'add', 'origin', 'https://github.com/acme/app.git')
  git('commit', '-q', '--allow-empty', '-m', 'initial')
  await saveAccounts([])
})

afterEach(async () => {
  for (const [key, value] of origEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  await fs.rm(tmp, { recursive: true, force: true })
})

describe('stash actions (#36)', () => {
  test('refuse a stash that is no longer at the shown position', async () => {
    await write('a.txt', 'one\n')
    git('add', '.')
    git('commit', '-q', '-m', 'a')
    await write('a.txt', 'old\n')
    git('stash', 'push', '-q', '-m', 'OLD')
    const [old] = await getGitStashes(repoKey)

    // Made in a terminal while the list was open
    await write('a.txt', 'new\n')
    git('stash', 'push', '-q', '-m', 'NEW')
    for (const action of ['apply', 'pop', 'drop'] as const) {
      const res = await applyGitStash({ repoKey, stashRef: old!.ref, oid: old!.oid, action })
      expect(res.ok).toBe(false)
      expect(res.stderr).toContain('stash list has changed')
    }
    expect((await getGitStashes(repoKey)).map((s) => s.message)).toEqual(['On main: NEW', 'On main: OLD'])
    expect(await read('a.txt')).toBe('one\n')

    const shown = (await getGitStashes(repoKey))[1]!
    expect((await applyGitStash({ repoKey, stashRef: shown.ref, oid: shown.oid, action: 'drop' })).ok).toBe(true)
    const [left] = await getGitStashes(repoKey)
    expect(left!.message).toBe('On main: NEW')

    // The position is gone altogether
    const gone = await applyGitStash({ repoKey, stashRef: shown.ref, oid: shown.oid, action: 'drop' })
    expect(gone.stderr).toContain('stash list has changed')
  })
})

describe('hunk actions on text that is not UTF-8 (#37)', () => {
  const lines = (...changed: string[]) => ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', ...changed, ''].join('\n')
  const before = `t\xeate\n${lines('fa\xe7ade')}`
  const after = `t\xeates\n${lines('caf\xe9')}`

  async function hunkAction(index: number, action: 'stage' | 'unstage' | 'discard') {
    const diff = await getGitFileDiff({ repoKey, filePath: 'latin1.txt', staged: action === 'unstage' })
    return applyGitHunk({
      repoKey,
      filePath: diff.path,
      patchHeader: diff.patchHeader,
      hunkRawLines: diff.hunks[index]!.rawLines,
      action,
    })
  }

  beforeEach(async () => {
    await write('latin1.txt', before)
    git('add', '.')
    git('commit', '-q', '-m', 'latin1')
    await write('latin1.txt', after)
  })

  test('stage and unstage keep the bytes', async () => {
    expect((await hunkAction(1, 'stage')).ok).toBe(true)
    expect(git('show', ':latin1.txt')).toBe(`t\xeate\n${lines('caf\xe9')}`)
    expect((await hunkAction(0, 'stage')).ok).toBe(true)
    expect(git('show', ':latin1.txt')).toBe(after)
    expect((await hunkAction(1, 'unstage')).ok).toBe(true)
    expect(git('show', ':latin1.txt')).toBe(`t\xeates\n${lines('fa\xe7ade')}`)
    expect(await read('latin1.txt')).toBe(after)
  })

  test('discard restores the bytes', async () => {
    expect((await hunkAction(1, 'discard')).ok).toBe(true)
    expect(await read('latin1.txt')).toBe(`t\xeates\n${lines('fa\xe7ade')}`)
  })

  test('a hunk that is no longer in the diff is refused', async () => {
    const diff = await getGitFileDiff({ repoKey, filePath: 'latin1.txt' })
    await write('latin1.txt', `t\xeates\n${lines('caf\xe8', 'more')}`)
    const res = await applyGitHunk({
      repoKey,
      filePath: diff.path,
      patchHeader: diff.patchHeader,
      hunkRawLines: diff.hunks[1]!.rawLines,
      action: 'stage',
    })
    expect(res.ok).toBe(false)
    expect(res.stderr).toContain('has changed since it was shown')
    expect(git('show', ':latin1.txt')).toBe(before)
  })
})

describe('file names that look like git patterns (#40)', () => {
  const names = ['[slug].tsx', 'l.tsx', 's.tsx']

  test('discard deletes only the named untracked file', async () => {
    for (const name of [...names, ':x.txt']) await write(name, 'x\n')
    expect((await discardGitFile(repoKey, '[slug].tsx', true)).ok).toBe(true)
    expect((await discardGitFile(repoKey, ':x.txt', true)).ok).toBe(true)
    expect((await fs.readdir(repo)).sort()).toEqual(['.git', 'l.tsx', 's.tsx'])
  })

  test('stage, unstage, discard and diff take only the named file', async () => {
    for (const name of names) await write(name, 'x\n')
    expect((await stageGitFiles(repoKey, ['[slug].tsx'])).ok).toBe(true)
    expect(stagedNames()).toEqual(['[slug].tsx'])

    git('add', '.')
    expect((await unstageGitFiles(repoKey, ['[slug].tsx'])).ok).toBe(true)
    expect(stagedNames()).toEqual(['l.tsx', 's.tsx'])

    git('add', '.')
    git('commit', '-q', '-m', 'files')
    for (const name of names) await write(name, `${name}\n`)
    const diff = await getGitFileDiff({ repoKey, filePath: '[slug].tsx' })
    expect(diff.hunks[0]!.rawLines).toContain('+[slug].tsx')
    expect((await discardGitFile(repoKey, '[slug].tsx', false)).ok).toBe(true)
    expect(await Promise.all(names.map(read))).toEqual(['x\n', 'l.tsx\n', 's.tsx\n'])
  })
})
