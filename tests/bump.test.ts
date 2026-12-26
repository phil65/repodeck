import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  bumpModes,
  classifyCommit,
  commitNotes,
  findReleaseRoute,
  nextPatch,
  readVersionPlan,
  replaceVersion,
  type BumpCandidate,
  type BumpDep,
  type BumpItem,
} from '../src/lib/bump'
import { saveAccounts } from '../src/server/accounts'
import {
  bumpTiming,
  continueBump,
  discardBump,
  listBumpJobs,
  readBumpDiff,
  startBumps,
  waitForBump,
} from '../src/server/bump'
import { collectBumpInfo, readBumpInfo } from '../src/server/bump-info'
import { raisePythonMinimum } from '../src/server/deps'
import { handleMcpJsonRpc } from '../src/server/mcp-server'
import { invalidateRepoPathIndex } from '../src/server/workspaces'

describe('rules', () => {
  test('commits are told apart by the Conventional Commits convention', () => {
    const kinds = {
      'feat: a': 'feat',
      'feat(ui)!: b': 'breaking',
      'fix(x): c': 'fix',
      'chore(deps): d': 'deps',
      'build(deps-dev): e': 'deps',
      'docs: f': 'internal',
      'Merge things: g': 'untyped',
      'Add a feature': 'untyped',
      'Ideas: a feature': 'untyped',
    } as const
    for (const [subject, kind] of Object.entries(kinds)) expect(classifyCommit(subject)).toBe(kind)
    expect(classifyCommit('fix: a', 'Text\n\nBREAKING CHANGE: gone')).toBe('breaking')
  })

  test('only breaking changes need a tick', () => {
    const commit = (subject: string) => ({
      oid: '1',
      author: '',
      committedAt: '',
      subject,
      kind: classifyCommit(subject),
    })
    expect(commitNotes([commit('fix: a'), commit('docs: b')])).toEqual([])
    expect(commitNotes([commit('feat: a'), commit('b'), commit('fix!: c')]).map((n) => n.level)).toEqual([
      'confirm',
      'warn',
      'warn',
    ])
  })

  test('a patch release only follows a plain version', () => {
    expect(nextPatch('1.2.9')).toBe('1.2.10')
    expect(nextPatch('1.2.0-rc.1')).toBeNull()
    expect(nextPatch('1.2')).toBeNull()
  })

  test('workflows that publish are found by what starts them', () => {
    const file = (name: string, on: unknown, text = '') => ({ file: name, on, text })
    expect(findReleaseRoute([file('ci.yml', { push: { branches: ['main'] }, pull_request: null })])).toBeNull()
    expect(findReleaseRoute([file('docs.yml', ['push', 'pull_request'])])).toBeNull()
    expect(
      findReleaseRoute([
        file('build.yml', { push: null }, "if: startsWith(github.ref, 'refs/tags/')"),
        file('js.yml', { push: { tags: ['v*'] } }),
        file('docker.yml', { release: { types: ['published'] } }),
      ]),
    ).toEqual({ tag: ['build.yml', 'js.yml'], release: ['docker.yml'] })
  })

  test('the last release says which lines have the version', () => {
    const diff = `diff --git a/CHANGELOG.md b/CHANGELOG.md
--- a/CHANGELOG.md
+++ b/CHANGELOG.md
@@ -3,0 +4 @@
+## 1.3.0
diff --git a/Cargo.lock b/Cargo.lock
--- a/Cargo.lock
+++ b/Cargo.lock
@@ -3 +4 @@
-version = "1.2.9"
+version = "1.3.0"
diff --git a/a/Cargo.toml b/a/Cargo.toml
--- a/a/Cargo.toml
+++ b/a/Cargo.toml
@@ -3 +3 @@ [package]
-version = "1.2.9"
+version = "1.3.0"
@@ -9 +9 @@ [dependencies]
-core = { path = "../core", version = "1.2.9" }
+core = { path = "../core", version = "1.3.0" }
diff --git a/README.md b/README.md
--- a/README.md
+++ b/README.md
@@ -1 +1 @@
-Old words
+New words about 1.3.0
`
    expect(readVersionPlan(diff, '1.3.0')).toEqual({
      changelogs: ['CHANGELOG.md'],
      locks: ['Cargo.lock'],
      lines: [
        { file: 'a/Cargo.toml', line: 'version = "1.3.0"' },
        { file: 'a/Cargo.toml', line: 'core = { path = "../core", version = "1.3.0" }' },
      ],
      other: ['README.md'],
    })
  })

  test('only the lines of the version change, and all of them', () => {
    const text = 'version = "1.3.0"\nother = "1.3.0"\n'
    expect(replaceVersion(text, ['version = "1.3.0"'], '1.3.0', '1.3.1')).toBe('version = "1.3.1"\nother = "1.3.0"\n')
    expect(replaceVersion(text, ['version = "1.3.0"', 'gone = "1.3.0"'], '1.3.0', '1.3.1')).toBeNull()
  })

  test('a raised minimum reaches extras, groups and markers, and no other package', () => {
    const text = `dependencies = ["my-lib>=1.0", "my-lib-extra>=1.0"] # don't touch
[project.optional-dependencies]
all = ["My_Lib[fast]>=1.2,<2; python_version < '3.15'", 'my-lib ~= 1.1']
[tool.x]
names = ["my-lib"]
`
    expect(raisePythonMinimum(text, 'my-lib', '2.1.0'))
      .toBe(`dependencies = ["my-lib>=2.1.0", "my-lib-extra>=1.0"] # don't touch
[project.optional-dependencies]
all = ["My_Lib[fast]>=2.1.0; python_version < '3.15'", 'my-lib>=2.1.0']
[tool.x]
names = ["my-lib"]
`)
    expect(raisePythonMinimum('names = ["my-lib"]', 'my-lib', '2.1.0')).toBeNull()
  })
})

test('only a Python package with a version in the manifest has a minimum to raise', () => {
  const candidate = (spec: string): BumpCandidate => ({
    repoKey: 'acme/app',
    ecosystem: 'pypi',
    name: 'lib',
    group: 'runtime',
    spec,
    locked: '1.0.0',
    latest: '1.1.0',
    severity: 'minor',
    constrained: false,
    isOwnStack: false,
    ownRepoKey: null,
    registryUrl: '',
    isLocked: true,
  })
  expect(bumpModes(candidate('>=1.0'))).toEqual(['lock', 'raise'])
  expect(bumpModes(candidate('*'))).toEqual(['lock'])
})

describe('jobs', () => {
  const origFetch = globalThis.fetch
  const origEnv = { ...process.env }
  const origTiming = { ...bumpTiming }
  let tmp = ''
  /** `name version` of the packages the fake PyPI has */
  let published: Set<string>
  let conclusion: string
  let releases: string[]

  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
  const repo = (name: string) => path.join(tmp, 'ws', name)
  const origin = (name: string) => path.join(tmp, 'remote', 'acme', `${name}.git`)
  const onRemote = (name: string, ...args: string[]) => git(origin(name), ...args)

  beforeEach(async () => {
    tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'repodeck-bump-')))
    await fs.mkdir(path.join(tmp, 'bin'))
    // Stands in for uv, which would ask PyPI for the packages
    await fs.writeFile(path.join(tmp, 'bin', 'uv'), '#!/bin/bash\nexit 0\n', { mode: 0o755 })
    // Serves the "GitHub" repos from a folder
    await fs.writeFile(path.join(tmp, 'bin', 'ssh'), `#!/bin/bash\ncd ${tmp}/remote && eval "\${@: -1}"\n`, {
      mode: 0o755,
    })
    await fs.writeFile(
      path.join(tmp, 'gitconfig'),
      `[user]
  name = Test
  email = test@example.com
[advice]
  detachedHead = false
[diff]
  noprefix = true
[tag]
  gpgSign = true
`,
    )
    Object.assign(process.env, {
      REPODECK_CACHE_DIR: path.join(tmp, 'cache'),
      REPODECK_ROOT: path.join(tmp, 'ws'),
      GIT_CONFIG_GLOBAL: path.join(tmp, 'gitconfig'),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_SSH_COMMAND: `${tmp}/bin/ssh`,
      GIT_SSH_VARIANT: 'simple',
      GITHUB_TOKEN: 'test',
      PATH: `${tmp}/bin:${origEnv.PATH}`,
    })
    Object.assign(bumpTiming, { pollMs: 10, settleMs: 0 })
    invalidateRepoPathIndex()
    await saveAccounts([])

    published = new Set()
    conclusion = 'success'
    releases = []
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input))
      if (url.host === 'pypi.org') {
        const [, , name, version] = url.pathname.split('/')
        return new Response('{}', { status: published.has(`${name} ${version}`) ? 200 : 404 })
      }
      const name = url.pathname.split('/')[3]!
      if (url.pathname.endsWith('/actions/runs')) {
        const sha = url.searchParams.get('head_sha')!
        const tag = onRemote(name, 'tag', '--points-at', sha)
        // What the workflow of the tag does
        if (tag) published.add(`${name} ${tag.slice(1)}`)
        const run = {
          name: 'Build',
          path: '.github/workflows/build.yml',
          event: 'push',
          status: 'completed',
          conclusion,
          html_url: 'https://github.com/run',
        }
        const runs = [{ ...run, head_branch: 'main' }, ...(tag ? [{ ...run, head_branch: tag }] : [])]
        return Response.json({ workflow_runs: runs })
      }
      if (init?.method === 'POST') {
        releases.push((JSON.parse(String(init.body)) as { tag_name: string }).tag_name)
        return Response.json({}, { status: 201 })
      }
      return new Response('{}', { status: 404 })
    }) as typeof fetch
  })

  afterEach(async () => {
    globalThis.fetch = origFetch
    Object.assign(bumpTiming, origTiming)
    for (const key of [
      'REPODECK_CACHE_DIR',
      'REPODECK_ROOT',
      'GIT_CONFIG_GLOBAL',
      'GIT_CONFIG_NOSYSTEM',
      'GIT_SSH_COMMAND',
      'GIT_SSH_VARIANT',
      'GITHUB_TOKEN',
      'PATH',
    ]) {
      if (origEnv[key] === undefined) delete process.env[key]
      else process.env[key] = origEnv[key]
    }
    invalidateRepoPathIndex()
    await fs.rm(tmp, { recursive: true, force: true })
  })

  /** A Python package released as v1.0.0 that depends on the given ones. */
  async function makeRepo(name: string, deps: string[] = []): Promise<void> {
    const dir = repo(name)
    await fs.mkdir(path.join(dir, '.github', 'workflows'), { recursive: true })
    const write = (file: string, text: string) => fs.writeFile(path.join(dir, file), text)
    const manifest = (version: string) =>
      `[project]\nname = "${name}"\nversion = "${version}"\ndependencies = ${JSON.stringify(deps)}\n`
    await write('pyproject.toml', manifest('0.9.0'))
    await write('.github/workflows/build.yml', "on: push\njobs: {} # if: startsWith(github.ref, 'refs/tags/')\n")
    git(tmp, 'init', '-q', '--bare', '-b', 'main', origin(name))
    git(dir, 'init', '-q', '-b', 'main')
    git(dir, 'remote', 'add', 'origin', `git@github.com:acme/${name}.git`)
    git(dir, 'add', '-A')
    git(dir, 'commit', '-q', '-m', 'feat: first')
    await write('pyproject.toml', manifest('1.0.0'))
    git(dir, 'commit', '-q', '-am', 'chore: bump version 0.9.0 -> 1.0.0')
    git(dir, 'tag', '--no-sign', 'v1.0.0')
    git(dir, 'push', '-q', '--tags', '-u', 'origin', 'main')
    published.add(`${name} 1.0.0`)
  }

  /** A commit by somebody else, which the owner's checkout does not have. */
  function pushByOthers(name: string, subject: string): string {
    const dir = path.join(tmp, `other-${name}`)
    execFileSync('rm', ['-rf', dir])
    git(tmp, 'clone', '-q', origin(name), dir)
    git(dir, 'commit', '-q', '--allow-empty', '-m', subject)
    git(dir, 'push', '-q')
    return git(dir, 'rev-parse', 'HEAD')
  }

  const dep = (name: string, to: string): BumpDep => ({
    ecosystem: 'pypi',
    name,
    mode: 'raise',
    from: '1.0.0',
    to,
    group: 'runtime',
    isMajor: false,
  })
  const item = (name: string, deps: BumpDep[], more: Partial<BumpItem> = {}): BumpItem => ({
    repoKey: `acme/${name}`,
    deps,
    seenHead: git(repo(name), 'rev-parse', 'origin/main'),
    isConfirmed: false,
    ...more,
  })
  const stepOf = (job: Awaited<ReturnType<typeof waitForBump>>, id: string) => job.steps.find((s) => s.id === id)!

  async function bump(items: BumpItem[], target: 'update' | 'commit' | 'push' | 'release') {
    const { started, errors } = await startBumps({ items, target })
    expect(errors).toEqual([])
    return Promise.all(started.map(waitForBump))
  }

  test('a release goes from the update to the registry, and leaves uncommitted work alone', async () => {
    await makeRepo('app', ['lib>=1.0.0'])
    await fs.writeFile(path.join(repo('app'), 'notes.txt'), 'mine')
    git(repo('app'), 'add', 'notes.txt')

    const [job] = await bump([item('app', [dep('lib', '1.0.5')])], 'release')
    expect(job!.steps.map((s) => [s.id, s.status, s.summary]).filter(([, status]) => status !== 'done')).toEqual([])
    expect(job!.status).toBe('released')
    expect(onRemote('app', 'log', '-3', '--format=%s', 'main').split('\n')).toEqual([
      'chore: bump version 1.0.0 -> 1.0.1',
      'chore(deps): update lib to 1.0.5',
      'chore: bump version 0.9.0 -> 1.0.0',
    ])
    expect(onRemote('app', 'rev-parse', 'v1.0.1')).toBe(onRemote('app', 'rev-parse', 'main'))
    expect(onRemote('app', 'show', 'main:pyproject.toml')).toContain('version = "1.0.1"')
    expect(onRemote('app', 'show', 'main:pyproject.toml')).toContain('lib>=1.0.5')
    expect(releases).toEqual([])
    expect(job!.packages).toEqual([{ ecosystem: 'pypi', name: 'app' }])

    // The checkout follows, with what was staged in it
    expect(git(repo('app'), 'rev-parse', 'HEAD')).toBe(onRemote('app', 'rev-parse', 'main'))
    expect(git(repo('app'), 'status', '--porcelain')).toBe('A  notes.txt')
    expect(git(repo('app'), 'worktree', 'list').split('\n')).toHaveLength(1)
  })

  test('outdated packages are those of the remote, not of the checkout', async () => {
    await makeRepo('lib')
    await makeRepo('app', ['lib>=0.9.0', 'far>=1.0', 'open'])
    const origFetchOfTest = globalThis.fetch
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const name = /pypi\/([^/]+)\/json$/.exec(String(input))?.[1]
      return name
        ? Response.json({ info: { version: name === 'lib' ? '1.0.0' : '9.0.0' } })
        : origFetchOfTest(input, init)
    }) as typeof fetch
    // The owner's uncommitted edit has nothing to do with it
    await fs.writeFile(path.join(repo('app'), 'pyproject.toml'), '[project]\nname = "app"\n')

    const [result] = await collectBumpInfo({ repoKeys: ['acme/app'], fetch: false })
    if (!result!.ok) throw new Error(result!.error)
    expect(result!.info.candidates.map((d) => [d.name, d.locked, d.latest, d.isOwnStack, d.isLocked])).toEqual([
      ['lib', '0.9.0', '1.0.0', true, false],
    ])
    expect(result!.info.unchecked).toEqual([])
    expect((await collectBumpInfo({ repoKeys: ['acme/none'], fetch: false }))[0]).toEqual({
      ok: false,
      repoKey: 'acme/none',
      error: 'no local checkout',
    })
  })

  test('a dependent waits for the release of its library and takes the new version', async () => {
    await makeRepo('lib', ['other>=1.0.0'])
    await makeRepo('app', ['lib>=1.0.0', 'other>=1.0.0'])
    // Listed the wrong way round
    const jobs = await bump([item('app', [dep('other', '1.0.9')]), item('lib', [dep('other', '1.0.9')])], 'release')
    expect(jobs.map((j) => [j.repoKey, j.status])).toEqual([
      ['acme/lib', 'released'],
      ['acme/app', 'released'],
    ])
    expect(onRemote('app', 'show', 'main:pyproject.toml')).toContain('["lib>=1.0.1","other>=1.0.9"]')
  })

  test('a dependent whose library failed takes its version when both go on', async () => {
    await makeRepo('lib', ['other>=1.0.0'])
    await makeRepo('app', ['lib>=1.0.0', 'other>=1.0.0'])
    conclusion = 'failure'
    const [lib, app] = await bump(
      [item('lib', [dep('other', '1.0.9')]), item('app', [dep('other', '1.0.9')])],
      'release',
    )
    expect(stepOf(app!, 'prepare').summary).toBe('waited for acme/lib, which failed')

    conclusion = 'success'
    for (const job of [lib!, app!]) {
      await continueBump({ id: job.id, target: 'release', seenHead: job.head ?? job.seenHead, isConfirmed: false })
      expect((await waitForBump(job.id)).status).toBe('released')
    }
    expect(onRemote('app', 'show', 'main:pyproject.toml')).toContain('["lib>=1.0.1","other>=1.0.9"]')
  })

  test('only one of two callers goes on with a job, also while the first is getting ready', async () => {
    await makeRepo('app', ['lib>=1.0.0'])
    const [job] = await bump([item('app', [dep('lib', '1.0.5')])], 'push')
    const goOn = () => continueBump({ id: job!.id, target: 'release', seenHead: job!.head!, isConfirmed: false })
    const first = goOn()
    const results = [goOn()]
    while ((await listBumpJobs())[0]!.status !== 'waiting') await Bun.sleep(1)
    results.push(goOn())
    const settled = await Promise.allSettled([first, ...results])
    expect(settled.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    expect((await waitForBump(job!.id)).status).toBe('released')
  })

  test('the same update by others ends the bump, and their commit is not released', async () => {
    await makeRepo('app', ['lib>=1.0.0'])
    const [job] = await bump([item('app', [dep('lib', '1.0.5')])], 'commit')
    const dir = path.join(tmp, 'other')
    git(tmp, 'clone', '-q', origin('app'), dir)
    git(dir, 'fetch', '-q', repo('app'), job!.head!)
    git(dir, 'cherry-pick', '--no-commit', job!.head!)
    git(dir, 'commit', '-q', '-m', 'feat: update and more')
    git(dir, 'push', '-q')

    await continueBump({ id: job!.id, target: 'release', seenHead: job!.seenHead, isConfirmed: false })
    const ended = await waitForBump(job!.id)
    expect([ended.status, stepOf(ended, 'push').summary]).toEqual(['unchanged', 'main has the same update already'])
    expect(onRemote('app', 'tag')).toBe('v1.0.0')
  })

  test('a worktree from somebody else is left alone, also when the bump is discarded', async () => {
    await makeRepo('app', ['lib>=1.0.0'])
    const [first] = await bump([item('app', [dep('lib', '1.0.5')])], 'commit')
    const theirs = first!.worktree
    await discardBump(first!.id)
    git(repo('app'), 'worktree', 'add', '-q', '--detach', theirs)
    await fs.writeFile(path.join(theirs, 'mine.txt'), 'mine')

    const [job] = await bump([item('app', [dep('lib', '1.0.5')])], 'push')
    expect(stepOf(job!, 'prepare').summary).toContain('exists already, and not from this bump')
    await discardBump(job!.id)
    expect(await fs.readFile(path.join(theirs, 'mine.txt'), 'utf8')).toBe('mine')
  })

  test('a failed setup starts again from what the remote has then', async () => {
    await makeRepo('app', ['lib>=1.0.0'])
    const setup = async (command: string) => {
      await fs.writeFile(path.join(repo('app'), '.repodeck.toml'), `[bump]\nsetup = "${command}"\n`)
      git(repo('app'), 'add', '-A')
      git(repo('app'), 'commit', '-qm', `chore: ${command}`)
      git(repo('app'), 'push', '-q')
    }
    await setup('false')
    const [job] = await bump([item('app', [dep('lib', '1.0.5')])], 'push')
    expect(stepOf(job!, 'prepare').status).toBe('failed')
    await setup('true')
    await continueBump({ id: job!.id, target: 'push', seenHead: job!.seenHead, isConfirmed: false })
    expect((await waitForBump(job!.id)).status).toBe('reached')
    expect(onRemote('app', 'log', '-2', '--format=%s', 'main')).toBe('chore(deps): update lib to 1.0.5\nchore: true')
  })

  test('hooks that correct files get a second try, and the corrections are committed', async () => {
    await makeRepo('app', ['lib>=1.0.0'])
    await fs.writeFile(path.join(repo('app'), '.pre-commit-config.yaml'), 'repos: []\n')
    git(repo('app'), 'add', '-A')
    git(repo('app'), 'commit', '-qm', 'chore: hooks')
    git(repo('app'), 'push', '-q')
    await fs.writeFile(path.join(repo('app'), '.git', 'hooks', 'pre-commit'), '#!/bin/bash\nexit 0\n', { mode: 0o755 })
    const hook = '#!/bin/bash\ngrep -q "# tidy" pyproject.toml && exit 0\necho "# tidy" >> pyproject.toml\nexit 1\n'
    await fs.writeFile(path.join(tmp, 'bin', 'pre-commit'), hook, { mode: 0o755 })

    const [job] = await bump([item('app', [dep('lib', '1.0.5')])], 'push')
    expect(job!.steps.filter((s) => s.status === 'failed')).toEqual([])
    expect(onRemote('app', 'show', 'main:pyproject.toml')).toContain('# tidy')
  })

  test('a broken workflow file only blocks the release', async () => {
    await makeRepo('app', ['lib>=1.0.0'])
    await fs.writeFile(path.join(repo('app'), '.github', 'workflows', 'bad.yml'), 'on: push\non: [\n')
    git(repo('app'), 'add', '-A')
    git(repo('app'), 'commit', '-qm', 'ci: bad')
    git(repo('app'), 'push', '-q')
    const { notes } = await readBumpInfo('acme/app', repo('app'))
    expect(notes.filter((n) => n.level === 'block').map((n) => n.text)).toEqual([
      ".github/workflows/bad.yml can't be read, so what a release starts is not known",
    ])
  })

  test('a failed CI run stops before the version is touched, and the job goes on after it is green', async () => {
    await makeRepo('app', ['lib>=1.0.0'])
    conclusion = 'failure'
    const [failed] = await bump([item('app', [dep('lib', '1.0.5')])], 'release')
    expect(failed!.status).toBe('failed')
    expect(stepOf(failed!, 'ci').summary).toBe('Build: failure (https://github.com/run)')
    expect(onRemote('app', 'tag')).toBe('v1.0.0')

    conclusion = 'success'
    await continueBump({ id: failed!.id, target: 'release', seenHead: failed!.head!, isConfirmed: false })
    expect((await waitForBump(failed!.id)).status).toBe('released')
    expect(onRemote('app', 'tag')).toBe('v1.0.0\nv1.0.1')
  })

  test('commits the user has not seen are not released until they are', async () => {
    await makeRepo('app', ['lib>=1.0.0'])
    const seen = item('app', [dep('lib', '1.0.5')])
    pushByOthers('app', 'feat: by others')
    const [job] = await bump([seen], 'release')
    expect(stepOf(job!, 'version').summary).toContain('1 commit(s) came in since you looked: feat: by others')
    expect(onRemote('app', 'tag')).toBe('v1.0.0')

    await continueBump({ id: job!.id, target: 'release', seenHead: job!.head!, isConfirmed: false })
    expect((await waitForBump(job!.id)).status).toBe('released')
  })

  test('a push after the update is only released from the commit the user saw then', async () => {
    await makeRepo('app', ['lib>=1.0.0'])
    const [pushed] = await bump([item('app', [dep('lib', '1.0.5')])], 'push')
    expect(pushed!.status).toBe('reached')
    const theirs = pushByOthers('app', 'fix: by others')

    await continueBump({ id: pushed!.id, target: 'release', seenHead: pushed!.head!, isConfirmed: false })
    expect(stepOf(await waitForBump(pushed!.id), 'version').summary).toContain('has new commits')
    await continueBump({ id: pushed!.id, target: 'release', seenHead: theirs, isConfirmed: false })
    expect((await waitForBump(pushed!.id)).status).toBe('released')
    expect(onRemote('app', 'log', '-2', '--format=%s', 'v1.0.1')).toBe(
      'chore: bump version 1.0.0 -> 1.0.1\nfix: by others',
    )
  })

  test('breaking changes need the tick, and a version without a tag blocks the release', async () => {
    await makeRepo('app', ['lib>=1.0.0'])
    pushByOthers('app', 'feat!: gone')
    git(repo('app'), 'fetch', '-q')
    const [job] = await bump([item('app', [dep('lib', '1.0.5')])], 'release')
    expect(stepOf(job!, 'version').summary).toBe(
      '1 breaking change would ship in a patch release: needs your confirmation',
    )
    await discardBump(job!.id)

    git(repo('app'), 'pull', '-q')
    const manifest = path.join(repo('app'), 'pyproject.toml')
    await fs.writeFile(manifest, (await fs.readFile(manifest, 'utf8')).replace('"1.0.0"\nd', '"2.0.0"\nd'))
    git(repo('app'), 'commit', '-qam', 'chore: bump version 1.0.0 -> 2.0.0')
    git(repo('app'), 'push', '-q')
    const { notes } = await readBumpInfo('acme/app', repo('app'))
    expect(notes.filter((n) => n.level === 'block')).toEqual([
      { level: 'block', text: 'the version in pyproject.toml is not the one of v1.0.0 any more' },
    ])
  })

  test('a major update needs the tick for a release', async () => {
    await makeRepo('app', ['lib>=1.0.0'])
    const major = { ...dep('lib', '2.0.0'), isMajor: true }
    const [job] = await bump([item('app', [major])], 'release')
    expect(stepOf(job!, 'version').summary).toContain('needs your confirmation')
    expect(onRemote('app', 'tag')).toBe('v1.0.0')

    const seenHead = onRemote('app', 'rev-parse', 'main')
    await continueBump({ id: job!.id, target: 'release', seenHead, isConfirmed: true })
    expect((await waitForBump(job!.id)).status).toBe('released')
  })

  test('the setup command runs before the update', async () => {
    await makeRepo('app', ['lib>=1.0.0'])
    await fs.writeFile(
      path.join(repo('app'), '.repodeck.toml'),
      '[bump]\nsetup = "grep -q lib.=1.0.0 pyproject.toml && touch made"\ncheck = "test -f made"\n',
    )
    await fs.writeFile(path.join(repo('app'), '.gitignore'), 'made\n')
    git(repo('app'), 'add', '-A')
    git(repo('app'), 'commit', '-qm', 'chore: setup')
    git(repo('app'), 'push', '-q')
    const [job] = await bump([item('app', [dep('lib', '1.0.5')])], 'commit')
    expect(job!.steps.filter((s) => s.status === 'failed')).toEqual([])
    expect(job!.status).toBe('reached')
  })

  test('an agent can bump up to a push, but not release', async () => {
    await makeRepo('lib')
    await makeRepo('app', ['lib>=0.9.0'])
    const origFetchOfTest = globalThis.fetch
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) =>
      String(input).includes('pypi.org')
        ? Response.json({ info: { version: '1.0.0' }, releases: { '1.0.0': [{}] } })
        : origFetchOfTest(input, init)) as typeof fetch

    const call = async (name: string, args: Record<string, unknown>) => {
      const res = await handleMcpJsonRpc({ id: 1, method: 'tools/call', params: { name, arguments: args } })
      const { isError, content } = res!.result as { isError: boolean; content: { text: string }[] }
      return isError ? { error: content[0]!.text } : JSON.parse(content[0]!.text)
    }
    const info = await call('repodeck_bumps', { repo: 'app' })
    expect(info.packages).toMatchObject([{ name: 'lib', from: '0.9.0', to: '1.0.0', modes: ['raise'] }])

    expect((await call('repodeck_bump', { repo: 'app', target: 'release' })).error).toContain('must be one of')
    const made = await call('repodeck_bump', { repo: 'app', target: 'commit', packages: ['lib'] })
    expect(made).toMatchObject({ status: 'reached', canGoOnTo: ['push'] })
    expect((await call('repodeck_bump', { id: made.id, target: 'release' })).error).toContain('must be one of')
    expect((await call('repodeck_bumps', { id: made.id })).diff.patch).toContain('lib>=1.0.0')

    const pushed = await call('repodeck_bump', { id: made.id, target: 'push' })
    expect(pushed).toMatchObject({ status: 'reached', target: 'push', canGoOnTo: [] })
    expect(onRemote('app', 'show', 'main:pyproject.toml')).toContain('lib>=1.0.0')
    expect(onRemote('app', 'tag')).toBe('v1.0.0')
  })

  test('a failing check keeps the commit from being made; its fix in the worktree is used', async () => {
    await makeRepo('app', ['lib>=1.0.0'])
    await fs.writeFile(
      path.join(repo('app'), '.repodeck.toml'),
      '[bump]\ncheck = "! grep -q lib.=1.0.5 pyproject.toml"\n',
    )
    git(repo('app'), 'add', '-A')
    git(repo('app'), 'commit', '-qm', 'chore: check')
    git(repo('app'), 'push', '-q')

    const [job] = await bump([item('app', [dep('lib', '1.0.5')])], 'push')
    expect(job!.status).toBe('failed')
    expect(stepOf(job!, 'commit').status).toBe('failed')
    expect(onRemote('app', 'log', '-1', '--format=%s', 'main')).toBe('chore: check')
    expect((await readBumpDiff(job!.id)).patch).toContain('lib>=1.0.5')

    await fs.writeFile(path.join(job!.worktree, '.repodeck.toml'), '[bump]\ncheck = "true"\n')
    await continueBump({ id: job!.id, target: 'push', seenHead: job!.seenHead, isConfirmed: false })
    expect((await waitForBump(job!.id)).status).toBe('reached')
    expect(onRemote('app', 'show', 'main:.repodeck.toml')).toContain('"true"')
  })

  test('an update that changes nothing in git ends without a commit', async () => {
    await makeRepo('app', ['lib>=1.0.0'])
    const [job] = await bump([item('app', [{ ...dep('lib', '1.0.5'), mode: 'lock' }])], 'release')
    expect(job!.status).toBe('unchanged')
    expect(onRemote('app', 'log', '-1', '--format=%s', 'main')).toBe('chore: bump version 0.9.0 -> 1.0.0')
  })

  test('a package that is held back makes no commit, also if others changed in the lock file', async () => {
    await makeRepo('app', ['lib>=1.0.0'])
    const lock = `version = 1
[[package]]
name = "app"
version = "1.0.0"
source = { editable = "." }
dependencies = [{ name = "lib" }]
[[package]]
name = "lib"
version = "1.0.0"
source = { registry = "https://pypi.org/simple" }
`
    await fs.writeFile(path.join(repo('app'), 'uv.lock'), lock)
    git(repo('app'), 'add', '-A')
    git(repo('app'), 'commit', '-qm', 'chore: lock')
    git(repo('app'), 'push', '-q')
    await fs.writeFile(path.join(tmp, 'bin', 'uv'), '#!/bin/bash\necho "# other" >> uv.lock\n', { mode: 0o755 })

    const [job] = await bump([item('app', [{ ...dep('lib', '1.0.5'), mode: 'lock' }])], 'push')
    expect(job!.status).toBe('unchanged')
    expect(stepOf(job!, 'update').summary).toBe('only other packages changed; held back by other packages: lib')
    expect(onRemote('app', 'log', '-1', '--format=%s', 'main')).toBe('chore: lock')
  })

  test('a repo has one open bump, and discarding it removes the worktree', async () => {
    await makeRepo('app', ['lib>=1.0.0'])
    const [job] = await bump([item('app', [dep('lib', '1.0.5')])], 'commit')
    expect(job!.status).toBe('reached')
    expect(git(repo('app'), 'log', '-1', '--format=%s')).toBe('chore: bump version 0.9.0 -> 1.0.0')

    const again = await startBumps({ items: [item('app', [dep('lib', '1.0.6')])], target: 'commit' })
    expect(again.started).toEqual([])
    expect(again.errors[0]!.error).toContain('unfinished bump')

    await discardBump(job!.id)
    expect(await listBumpJobs()).toEqual([])
    expect(await fs.stat(job!.worktree).catch(() => null)).toBeNull()
  })

  test('a job whose process ended is shown as stopped, not as running', async () => {
    await makeRepo('app', ['lib>=1.0.0'])
    const [job] = await bump([item('app', [dep('lib', '1.0.5')])], 'commit')
    const store = path.join(tmp, 'cache', 'bump-jobs.json')
    const steps = job!.steps.map((s) => (s.id === 'push' ? { ...s, status: 'running' } : s))
    const dead = { ...job!, id: 'dead', status: 'running', target: 'push', steps, pid: 2 ** 30 }
    await fs.writeFile(store, JSON.stringify({ jobs: [dead] }))
    const [listed] = await listBumpJobs()
    expect(listed!.status).toBe('failed')
    expect(stepOf(listed!, 'push').summary).toBe('RepoDeck was stopped here')
  })
})
