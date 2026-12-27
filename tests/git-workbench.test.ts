import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { GitCommitGraph } from '../src/components/GitCommitGraph'
import { GitWorkbench } from '../src/components/GitWorkbench'
import {
  getInitialFieldValue,
  getMultiSelectOptions,
  getSingleSelectOptions,
  isSafeHttpUrl,
  observeElicitationComplete,
} from '../src/lib/acp-elicitation'
import { buildSplitRows, computeWordDiff } from '../src/lib/diff-highlight'
import { computeCommitGraphLayout } from '../src/lib/git-graph'
import {
  GIT_COMMITS_PAGE_SIZE,
  gitActionErrorResult,
  gitActionKey,
  hunkConfirmSignature,
  mergeGitRepoStatePages,
  resolveRerunErrorFeedback,
  resolveRerunFeedback,
} from '../src/lib/git-workbench'
import type { GitCommitNode, GitRepoState } from '../src/lib/git-types'
import type { RepoRecord } from '../src/lib/types'
import {
  applyGitStash,
  createGitStash,
  draftGitCommitMessage,
  getGitRepoState,
  getGitStashDetail,
  getGitStashFileDiff,
  getGitStashes,
} from '../src/server/git-local'
import { saveAccounts } from '../src/server/accounts'
import { saveWorkspaceFolders } from '../src/server/workspaces'

describe('Git workbench graph & diff helpers', () => {
  test('computeCommitGraphLayout assigns lanes and merges cleanly', () => {
    const layout = computeCommitGraphLayout([
      {
        oid: 'c3',
        shortOid: 'c3',
        parents: ['c2', 'c1b'],
        subject: 'Merge branch',
        authorName: 'dev',
        authorEmail: 'dev@example.com',
        body: '',
        committedAt: '2026-12-13T00:00:00Z',
        refs: [],
      },
      {
        oid: 'c2',
        shortOid: 'c2',
        parents: ['c1'],
        subject: 'Main commit',
        authorName: 'dev',
        authorEmail: 'dev@example.com',
        body: '',
        committedAt: '2026-12-12T00:00:00Z',
        refs: [],
      },
      {
        oid: 'c1b',
        shortOid: 'c1b',
        parents: ['c1'],
        subject: 'Side commit',
        authorName: 'dev',
        authorEmail: 'dev@example.com',
        body: '',
        committedAt: '2026-12-12T00:00:00Z',
        refs: [],
      },
      {
        oid: 'c1',
        shortOid: 'c1',
        parents: [],
        subject: 'Initial',
        authorName: 'dev',
        authorEmail: 'dev@example.com',
        body: '',
        committedAt: '2026-12-11T00:00:00Z',
        refs: [],
      },
    ])
    expect(layout.rows.length).toBe(4)
    expect(layout.maxLanes).toBeGreaterThanOrEqual(2)
    expect(layout.rows[0].col).toBe(0)
    expect(layout.rows[2].col).toBe(1)
  })

  test('computeWordDiff highlights changed tokens and buildSplitRows pairs del/add', () => {
    const diff = computeWordDiff('const foo = 1', 'const bar = 1')
    expect(diff).not.toBeNull()
    expect(diff!.oldSpans.some((s) => s.changed && s.text.includes('foo'))).toBe(true)
    expect(diff!.newSpans.some((s) => s.changed && s.text.includes('bar'))).toBe(true)

    const split = buildSplitRows([
      { kind: 'context', oldLine: 1, newLine: 1, content: 'line 1' },
      { kind: 'del', oldLine: 2, newLine: null, content: 'old val' },
      { kind: 'add', oldLine: null, newLine: 2, content: 'new val' },
    ])
    expect(split.length).toBe(2)
    expect(split[1].left?.content).toBe('old val')
    expect(split[1].right?.content).toBe('new val')
  })
})

describe('ACP v2 elicitation helpers', () => {
  test('isSafeHttpUrl allows http/https and rejects javascript/file/data', () => {
    expect(isSafeHttpUrl('https://github.com/login')).toBe(true)
    expect(isSafeHttpUrl('http://localhost:3000/auth')).toBe(true)
    expect(isSafeHttpUrl('javascript:alert(1)')).toBe(false)
    expect(isSafeHttpUrl('file:///etc/passwd')).toBe(false)
    expect(isSafeHttpUrl('not a url')).toBe(false)
  })

  test('schema option helpers extract enum, oneOf, anyOf, and defaults', () => {
    const single = {
      type: 'string',
      oneOf: [
        { const: 'fast', title: 'Fast' },
        { const: 'thorough', title: 'Thorough' },
      ],
    } as const
    expect(getSingleSelectOptions(single)).toEqual([
      { value: 'fast', label: 'Fast' },
      { value: 'thorough', label: 'Thorough' },
    ])
    expect(getInitialFieldValue(single)).toBe('fast')

    const multi = {
      type: 'array',
      items: { anyOf: [{ const: 'a', title: 'Alpha' }] },
    } as const
    expect(getMultiSelectOptions(multi)).toEqual([{ value: 'a', label: 'Alpha' }])
  })

  test('observeElicitationComplete forwards elicitation/complete without mutating messages', () => {
    const received: string[] = []
    const forwarded: unknown[] = []
    let innerCb: ((m: unknown) => void) | null = null
    const fakeTransport = {
      ready: true,
      send: async () => {},
      onMessage: (cb: (m: unknown) => void) => {
        innerCb = cb
        return () => {}
      },
      close: () => {},
    }
    const wrapped = observeElicitationComplete(fakeTransport as never, (id) => received.push(id))
    wrapped.onMessage((m) => forwarded.push(m))
    innerCb!({ jsonrpc: '2.0', method: 'elicitation/complete', params: { elicitationId: 'el-42' } })
    expect(received).toEqual(['el-42'])
    expect(forwarded.length).toBe(1)
  })
})

describe('Git stashes & conventional commit auto-draft', () => {
  let tmpRoot = ''
  let tmpDataDir = ''
  let repoDir = ''
  const origCacheDir = process.env.REPODECK_CACHE_DIR
  const origMirror = process.env.REPODECK_MIRROR

  beforeAll(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'repodeck-git-test-'))
    tmpDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'repodeck-git-data-'))
    process.env.REPODECK_CACHE_DIR = tmpDataDir
    delete process.env.REPODECK_MIRROR

    repoDir = path.join(tmpRoot, 'sample-repo')
    await fs.mkdir(repoDir, { recursive: true })
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8' })
    git('init', '-b', 'main')
    git('config', 'user.email', 'test@example.com')
    git('config', 'user.name', 'Test Dev')
    git('remote', 'add', 'origin', 'https://github.com/acme/sample-repo.git')
    await fs.mkdir(path.join(repoDir, 'src', 'auth'), { recursive: true })
    await fs.writeFile(path.join(repoDir, 'src', 'auth', 'login.ts'), 'export const v = 1\n')
    git('add', '.')
    git('commit', '-m', 'chore: initial commit')

    await saveAccounts([
      {
        id: 'acme-gh',
        forge: 'github',
        url: 'https://github.com',
        label: 'Acme',
        enabled: true,
      },
    ])
    await saveWorkspaceFolders([{ id: 'tmp', label: 'Tmp', path: tmpRoot, enabled: true }])
  })

  afterAll(async () => {
    if (origCacheDir === undefined) delete process.env.REPODECK_CACHE_DIR
    else process.env.REPODECK_CACHE_DIR = origCacheDir
    if (origMirror !== undefined) process.env.REPODECK_MIRROR = origMirror
    await fs.rm(tmpRoot, { recursive: true, force: true })
    await fs.rm(tmpDataDir, { recursive: true, force: true })
  })

  test('create, list, inspect detail/diff, reject invalid ref, and drop stash', async () => {
    await fs.writeFile(path.join(repoDir, 'src', 'auth', 'login.ts'), 'export const v = 2\n')
    const created = await createGitStash({
      repoKey: 'acme/sample-repo',
      message: 'wip auth tweak',
      includeUntracked: false,
    })
    expect(created.ok).toBe(true)

    const stashes = await getGitStashes('acme/sample-repo')
    expect(stashes.length).toBe(1)
    expect(stashes[0].ref).toBe('stash@{0}')
    expect(stashes[0].message).toContain('wip auth tweak')

    const detail = await getGitStashDetail('acme/sample-repo', 'stash@{0}')
    expect(detail.files.length).toBe(1)
    expect(detail.files[0].path).toBe('src/auth/login.ts')

    const diff = await getGitStashFileDiff({
      repoKey: 'acme/sample-repo',
      stashRef: 'stash@{0}',
      filePath: 'src/auth/login.ts',
    })
    expect(diff.additions).toBe(1)
    expect(diff.deletions).toBe(1)

    const { oid } = stashes[0]
    await expect(
      applyGitStash({ repoKey: 'acme/sample-repo', stashRef: 'HEAD~1', oid, action: 'drop' }),
    ).rejects.toThrow(/Invalid stash ref/)

    const popped = await applyGitStash({
      repoKey: 'acme/sample-repo',
      stashRef: 'stash@{0}',
      oid,
      action: 'pop',
    })
    expect(popped.ok).toBe(true)
    expect((await getGitStashes('acme/sample-repo')).length).toBe(0)
  })

  test('draftGitCommitMessage infers type and scope from staged changes', async () => {
    execFileSync('git', ['add', 'src/auth/login.ts'], { cwd: repoDir })
    const draft = await draftGitCommitMessage('acme/sample-repo')
    expect(draft.message).toMatch(/^(feat|fix|chore|refactor)\(auth\): /)
  })

  test('paginating getGitRepoState with skip loads commits beyond single page limit (#46)', async () => {
    for (let i = 0; i < 25; i++) {
      execFileSync('git', ['commit', '-q', '--allow-empty', '-m', `page-commit-${i}`], { cwd: repoDir })
    }
    const page1 = await getGitRepoState({ repoKey: 'acme/sample-repo', limit: 20, skip: 0 })
    expect(page1.commits.length).toBe(20)
    expect(page1.hasMoreCommits).toBe(true)

    const page2 = await getGitRepoState({ repoKey: 'acme/sample-repo', limit: 20, skip: 20 })
    expect(page2.commits.length).toBeGreaterThanOrEqual(6)
    expect(page2.hasMoreCommits).toBe(false)

    const merged = mergeGitRepoStatePages([page1, page2])!
    expect(merged.commits.length).toBe(page1.commits.length + page2.commits.length)
    expect(merged.hasMoreCommits).toBe(false)
    expect(new Set(merged.commits.map((c) => c.oid)).size).toBe(merged.commits.length)
  })
})

describe('Git workbench pagination, armed confirmations & action error feedback (#46, #47, #51)', () => {
  function makeCommit(idx: number): GitCommitNode {
    const oid = idx.toString(16).padStart(40, '0')
    return {
      oid,
      shortOid: oid.slice(0, 7),
      parents: [],
      subject: `c${idx}`,
      body: '',
      authorName: 'dev',
      authorEmail: 'dev@example.com',
      committedAt: '2026-12-27T00:00:00Z',
      refs: [],
    }
  }

  function makePage(start: number, count: number, hasMoreCommits: boolean, dirty = false): GitRepoState {
    return {
      repoKey: 'acme/big',
      localPath: '/tmp/big',
      branch: 'main',
      isDetached: false,
      upstream: null,
      upstreamGone: false,
      ahead: 0,
      behind: 0,
      workingFiles: dirty
        ? [
            {
              path: 'n.txt',
              indexStatus: ' ',
              worktreeStatus: 'M',
              status: 'M',
              staged: false,
              unstaged: true,
              untracked: false,
            },
          ]
        : [],
      stagedCount: 0,
      unstagedCount: dirty ? 1 : 0,
      untrackedCount: 0,
      commits: Array.from({ length: count }, (_, i) => makeCommit(start + i)),
      hasMoreCommits,
      lastCommitMessage: 'latest',
    }
  }

  test('mergeGitRepoStatePages merges >500 commits across pages without dropping working tree state (#46)', () => {
    expect(mergeGitRepoStatePages([])).toBeUndefined()

    const pages = [
      makePage(0, GIT_COMMITS_PAGE_SIZE, true, true),
      makePage(GIT_COMMITS_PAGE_SIZE, GIT_COMMITS_PAGE_SIZE, true, true),
      makePage(GIT_COMMITS_PAGE_SIZE * 2, GIT_COMMITS_PAGE_SIZE, true, true),
      makePage(GIT_COMMITS_PAGE_SIZE * 3, GIT_COMMITS_PAGE_SIZE, false, true),
    ]
    const merged = mergeGitRepoStatePages(pages)!
    expect(merged.commits.length).toBe(600)
    expect(merged.hasMoreCommits).toBe(false)
    expect(merged.workingFiles.length).toBe(1)
    expect(merged.unstagedCount).toBe(1)

    // Overlapping commits from concurrent pushes between pages are deduplicated
    const duped = mergeGitRepoStatePages([makePage(0, 2, true), makePage(1, 2, false)])!
    expect(duped.commits.map((c) => c.subject)).toEqual(['c0', 'c1', 'c2'])
  })

  test('a repo is busy while one of its actions runs, also after it was left and opened again (#44)', () => {
    const client = new QueryClient()
    const running = new Promise<never>(() => {})
    void client
      .getMutationCache()
      .build(client, { mutationKey: gitActionKey('acme/alpha'), mutationFn: () => running })
      .execute(undefined)

    const fetchButton = (key: string) => {
      const repo = {
        key,
        name: key,
        owner: 'acme',
        url: '',
        defaultBranch: 'main',
        local: null,
      } as unknown as RepoRecord
      const html = renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client },
          createElement(GitWorkbench, {
            localRepos: [repo],
            selectedRepoKey: key,
            onSelectRepoKey: () => {},
            onOpenRepoInspector: () => {},
          }),
        ),
      )
      return html.match(/<button[^>]*>(?:(?!<\/button>).)*Fetch<\/button>/s)![0]
    }
    expect(fetchButton('acme/alpha')).toContain('disabled=""')
    expect(fetchButton('acme/beta')).not.toContain('disabled=""')
    client.clear()
  })

  test('GitCommitGraph does not label an unloaded or failed repo state as clean (#46)', () => {
    const htmlUndefined = renderToStaticMarkup(
      createElement(GitCommitGraph, {
        state: undefined,
        isLoading: false,
        selectedTarget: 'WORKING_TREE',
        allBranches: true,
        onToggleAllBranches: () => {},
        onSelectTarget: () => {},
        onLoadMore: () => {},
      }),
    )
    expect(htmlUndefined).not.toContain('>clean<')

    const htmlClean = renderToStaticMarkup(
      createElement(GitCommitGraph, {
        state: makePage(0, 1, false, false),
        isLoading: false,
        selectedTarget: 'WORKING_TREE',
        allBranches: true,
        onToggleAllBranches: () => {},
        onSelectTarget: () => {},
        onLoadMore: () => {},
      }),
    )
    expect(htmlClean).toContain('>clean<')
  })

  test('hunkConfirmSignature isolates armed discard state by file, staged view, and hunk content (#47)', () => {
    const hunkA = { rawLines: ['@@ -1,2 +1,2 @@', '-old', '+new'] }
    const hunkB = { rawLines: ['@@ -10,2 +10,2 @@', '-foo', '+bar'] }

    expect(hunkConfirmSignature('a.txt', false, hunkA)).not.toBe(hunkConfirmSignature('b.txt', false, hunkA))
    expect(hunkConfirmSignature('a.txt', false, hunkA)).not.toBe(hunkConfirmSignature('a.txt', false, hunkB))
    expect(hunkConfirmSignature('a.txt', false, hunkA)).not.toBe(hunkConfirmSignature('a.txt', true, hunkA))
    expect(hunkConfirmSignature('a.txt', false, hunkA)).toBe(hunkConfirmSignature('a.txt', false, hunkA))
  })

  test('gitActionErrorResult and rerun feedback helpers surface thrown server errors (#51)', () => {
    const res = gitActionErrorResult(
      'git checkout -b my new branch',
      new Error('Invalid git ref name: "my new branch"'),
    )
    expect(res.ok).toBe(false)
    expect(res.exitCode).toBe(1)
    expect(res.command).toBe('git checkout -b my new branch')
    expect(res.stderr).toBe('Invalid git ref name: "my new branch"')

    expect(resolveRerunFeedback({ ok: true, message: '' })).toEqual({ ok: true, message: 'Re-run queued' })
    expect(resolveRerunFeedback({ ok: false, message: 'HTTP 403: Forbidden' })).toEqual({
      ok: false,
      message: 'HTTP 403: Forbidden',
    })
    expect(resolveRerunErrorFeedback(new Error('Failed to fetch'))).toEqual({
      ok: false,
      message: 'Failed to fetch',
    })
  })
})
