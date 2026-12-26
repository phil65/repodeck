import { afterEach, beforeEach, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { normalizeGitUrl, parseBlood, parseBloodLock, parseBloodPackage } from '../src/lib/blood'
import { saveAccounts } from '../src/server/accounts'
import { collectOutdatedDepsSnapshot, runDepUpdate, runSolverDryRun } from '../src/server/deps'
import { scanWorkspace } from '../src/server/workspace'

const origFetch = globalThis.fetch
const origEnv = { ...process.env }
let tmp = ''

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim()

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'repodeck-blood-'))
  process.env.REPODECK_CACHE_DIR = path.join(tmp, 'cache')
  process.env.REPODECK_ROOT = path.join(tmp, 'ws')
  await saveAccounts([])
})

afterEach(async () => {
  globalThis.fetch = origFetch
  for (const key of ['REPODECK_CACHE_DIR', 'REPODECK_ROOT', 'PATH']) {
    if (origEnv[key] === undefined) delete process.env[key]
    else process.env[key] = origEnv[key]
  }
  await fs.rm(tmp, { recursive: true, force: true })
})

async function makeRepo(name: string, files: Record<string, string>): Promise<string> {
  const dir = path.join(tmp, 'ws', name)
  for (const [file, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, file)), { recursive: true })
    await fs.writeFile(path.join(dir, file), text)
  }
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir })
  execFileSync('git', ['remote', 'add', 'origin', `https://github.com/acme/${name}.git`], { cwd: dir })
  return dir
}

/** A repository to depend on, with a tag and a commit after it. */
async function makeUpstream(): Promise<{ url: string; first: string; head: string }> {
  const dir = path.join(tmp, 'upstream')
  await fs.mkdir(dir)
  git(dir, 'init', '-q', '-b', 'main')
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'one')
  const first = git(dir, 'rev-parse', 'HEAD')
  git(dir, 'tag', 'v0.9.0')
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'two')
  git(dir, 'tag', 'v0.10.0')
  git(dir, 'tag', 'v1.0.0-rc.1')
  return { url: `file://${dir}`, first, head: git(dir, 'rev-parse', 'HEAD') }
}

const toolchainFeed = (answer: () => Response) => {
  globalThis.fetch = (async (input: string | URL | Request) => {
    if (!String(input).includes('/release/blood/')) throw new Error(`unexpected request: ${String(input)}`)
    return answer()
  }) as typeof fetch
}

test('reads manifests with comments, line breaks as separators and nested variants', () => {
  const pkg = parseBloodPackage(`
/// About "it": { not a field }
Package {
    name: "app"
    version: "0.1.0" // the version
    deps: [
        Dep { name: "http", source: .Blood, caps: [.Clock, .Fs] }
        Dep { name: "acp", source: .Git { url: "https://github.com/acme/acp", branch: "main" }, allow_ffi: true }
        Dep { name: "near", source: .Path { path: ".." } }
        Dep { name: "member" }
    ]
    test_deps: [Dep { name: "verify", source: .Git { url: "https://x.org/v", tag: "v1.0.0", path: "pkg/v" } }]
}`)
  expect(pkg.name).toBe('app')
  expect(pkg.version).toBe('0.1.0')
  expect(pkg.deps.map((d) => [d.name, d.source.kind, d.isTest])).toEqual([
    ['http', 'blood', false],
    ['acp', 'git', false],
    ['near', 'workspace', false],
    ['member', 'workspace', false],
    ['verify', 'git', true],
  ])
  expect(pkg.deps[4]!.source).toEqual({ kind: 'git', url: 'https://x.org/v', tag: 'v1.0.0', path: 'pkg/v' })
  expect(parseBloodLock('Lock { deps: [] }')).toEqual([])
})

test('a broken manifest is an error with its line, never an endless loop', () => {
  expect(() => parseBlood('Package {\n  name: ;\n}')).toThrow('line 2')
  expect(() => parseBlood('Package { deps: [')).toThrow('end of file')
  expect(() => parseBlood('Package { name: "a"')).toThrow('end of file')
  expect(() => parseBlood('Package { name: "a" } more')).toThrow('after the end')
  expect(() => parseBloodPackage('Workspace { members: [] }')).toThrow('Expected Package')
})

test('git URLs of one repository are the same', () => {
  const same = ['https://github.com/Acme/lib.git', 'git@github.com:acme/lib.git', 'ssh://git@github.com/acme/lib/']
  expect(new Set(same.map(normalizeGitUrl)).size).toBe(1)
})

test('a workspace without a root package is a Blood repo that depends on its Git packages', async () => {
  await makeRepo('acp', { 'package.blood': 'Package { name: "acp" }', 'package.json': '{"name":"docs"}' })
  await makeRepo('app', {
    'workspace.blood': 'Workspace { members: ["core", "pkg/*"] }',
    'core/package.blood':
      'Package { name: "core" deps: [Dep { name: "acp", source: .Git { url: "https://github.com/acme/acp", branch: "main" } }, Dep { name: "json", source: .Blood }] }',
    'pkg/ui/package.blood': 'Package { name: "ui" }',
  })
  const { repos, requiredDeps } = await scanWorkspace(path.join(tmp, 'ws'), null)
  const app = repos.find((r) => r.repoKey === 'acme/app')!
  expect(repos.map((r) => r.tech)).toEqual(['blood', 'blood'])
  expect(app.providedPackages.sort()).toEqual(['blood:core', 'blood:ui'])
  expect(app.rawRequiredPackages).toEqual(['blood:acp'])
  expect(requiredDeps.get('acme/app')).toEqual(['acme/acp'])
})

test('the compiler, branches and tags are compared with their latest', async () => {
  const { url, first, head } = await makeUpstream()
  await makeRepo('lib', { 'package.blood': 'Package { name: "follows" }' })
  const app = await makeRepo('app', {
    'workspace.blood': 'Workspace { members: ["core"] toolchain: "0.0.9" }',
    'core/package.blood': `Package { name: "core" deps: [
      Dep { name: "follows", source: .Git { url: "${url}", branch: "main" } }
      Dep { name: "tagged", source: .Git { url: "${url}", tag: "v0.9.0" } }
      Dep { name: "gone", source: .Git { url: "${url}", branch: "old" } }
      Dep { name: "unlocked", source: .Git { url: "${url}", branch: "main" } }
    ] }`,
    'package.lock': `Lock { deps: [
      LockedDep { name: "follows" url: "${url}" commit: "${first}" }
      LockedDep { name: "tagged" url: "${url}" commit: "${first}" }
      LockedDep { name: "gone" url: "${url}" commit: "${first}" }
    ] }`,
  })
  toolchainFeed(() => Response.json({ release: { version: '0.0.10' } }))

  const { outdated, unchecked } = (await collectOutdatedDepsSnapshot({ force: true })).byRepo['acme/app']!
  expect(outdated.map((d) => [d.name, d.locked, d.latest, d.severity, d.constrained, d.ownRepoKey])).toEqual([
    ['follows', first.slice(0, 12), head.slice(0, 12), 'commit', false, 'acme/lib'],
    ['tagged', 'v0.9.0', 'v0.10.0', 'minor', true, null],
    ['blood', '0.0.9', '0.0.10', 'patch', true, null],
  ])
  expect(unchecked.map((u) => [u.name, u.error])).toEqual([
    ['gone', 'the repository has no branch old'],
    ['unlocked', 'not in lockfile'],
  ])

  // At the branch's head there is nothing to update
  const lock = path.join(app, 'package.lock')
  await fs.writeFile(lock, (await fs.readFile(lock, 'utf8')).replace(first, head))
  const after = (await collectOutdatedDepsSnapshot({ refreshLockfiles: true })).byRepo['acme/app']!
  expect(after.outdated.map((d) => d.name)).toEqual(['tagged', 'blood'])
})

test('files and a release feed that cannot be read are reported', async () => {
  await makeRepo('app', { 'package.blood': 'Package { name: "app" toolchain: "0.0.9" }', 'package.lock': 'Lock {' })
  toolchainFeed(() => new Response('', { status: 503 }))
  const { outdated, unchecked } = (await collectOutdatedDepsSnapshot({ force: true })).byRepo['acme/app']!
  expect(outdated).toEqual([])
  expect(unchecked.map((u) => [u.name, u.error])).toEqual([
    ['package.lock', 'could not be read: Unexpected end of file'],
    ['blood', 'HTTP 503'],
  ])
})

test('an exact pin is not changed by an update', async () => {
  await makeRepo('app', { 'package.blood': 'Package { name: "app" toolchain: "0.0.9" }' })
  const update = runDepUpdate({ repoKey: 'acme/app', ecosystem: 'blood', packageName: 'blood' })
  await expect(update).rejects.toThrow('UPGRADE.md')
})

/** A `blood` that needs `pkg/VERSION`, which a repo's setup makes. */
async function fakeBlood(): Promise<void> {
  const bin = path.join(tmp, 'bin')
  await fs.mkdir(bin)
  const script = '#!/bin/sh\nif [ -f pkg/VERSION ]; then echo "updated"; else echo "pkg is missing" >&2; exit 1; fi\n'
  await fs.writeFile(path.join(bin, 'blood'), script, { mode: 0o755 })
  process.env.PATH = `${bin}:${origEnv.PATH}`
}

const setupToml = (setup: string) => `schema_version = 1\n[bump]\nsetup = "${setup}"\n`

test('a failed update runs the setup of the repo and tries again', async () => {
  await fakeBlood()
  const setup = 'echo x >> runs && mkdir -p pkg && touch pkg/VERSION'
  const dir = await makeRepo('app', { 'package.blood': 'Package { name: "app" }', '.repodeck.toml': setupToml(setup) })
  const app = { repoKey: 'acme/app', ecosystem: 'blood' as const }
  const update = await runDepUpdate(app)
  expect(update).toMatchObject({ ok: true, exitCode: 0, cmd: `${setup} && blood pkg update`, output: 'updated' })

  // It works now, so the setup is left alone
  expect(await runDepUpdate(app)).toMatchObject({ ok: true, cmd: 'blood pkg update' })
  expect(await fs.readFile(path.join(dir, 'runs'), 'utf8')).toBe('x\n')

  await fs.rm(path.join(dir, 'pkg'), { recursive: true })
  const dryRun = await runSolverDryRun(app)
  expect(dryRun).toMatchObject({ ok: false, cmd: 'blood pkg update --dry-run' })
  expect(dryRun.output).toContain(`which a dry-run does not run: ${setup}`)
  expect(await fs.readFile(path.join(dir, 'runs'), 'utf8')).toBe('x\n')
})

test('a setup that fails or is missing leaves the error of the update', async () => {
  await fakeBlood()
  await makeRepo('app', {
    'package.blood': 'Package { name: "app" }',
    '.repodeck.toml': setupToml('echo no network; exit 3'),
  })
  await makeRepo('bare', { 'package.blood': 'Package { name: "bare" }' })
  const update = await runDepUpdate({ repoKey: 'acme/app', ecosystem: 'blood' })
  expect(update).toMatchObject({ ok: false, exitCode: 1, cmd: 'blood pkg update' })
  expect(update.output).toContain('pkg is missing')
  expect(update.output).toEndWith('$ echo no network; exit 3\nno network\nfailed (exit 3)')
  const bare = await runDepUpdate({ repoKey: 'acme/bare', ecosystem: 'blood' })
  expect(bare.ok).toBe(false)
  expect(bare.output).not.toContain('$ ')
})
