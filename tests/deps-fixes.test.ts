import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { saveAccounts } from '../src/server/accounts'
import {
  collectOutdatedDepsSnapshot,
  interpretNpmOutdatedResult,
  runDepUpdate,
  runSolverDryRun,
} from '../src/server/deps'

const tempDirs: string[] = []
const origRoot = process.env.REPODECK_ROOT
const origCache = process.env.REPODECK_CACHE_DIR
const origFetch = globalThis.fetch
const origPath = process.env.PATH

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'repodeck-deps-fixes-'))
  tempDirs.push(dir)
  return dir
}

async function initGitRepo(dir: string, slug: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true })
  execFileSync('git', ['init', '-q', dir])
  execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', `https://github.com/${slug}.git`])
}

afterEach(async () => {
  globalThis.fetch = origFetch
  process.env.PATH = origPath
  if (origRoot === undefined) delete process.env.REPODECK_ROOT
  else process.env.REPODECK_ROOT = origRoot
  if (origCache === undefined) delete process.env.REPODECK_CACHE_DIR
  else process.env.REPODECK_CACHE_DIR = origCache
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

describe('#48: dependencies without a lockfile are reported as unchecked, not ok', () => {
  test('marks unlocked registry dependencies as unchecked with no lockfile reason', async () => {
    const tmp = await makeTempDir()
    process.env.REPODECK_CACHE_DIR = path.join(tmp, 'cache')
    const ws = path.join(tmp, 'ws')
    process.env.REPODECK_ROOT = ws
    await saveAccounts([])

    const repo = path.join(ws, 'beta')
    await initGitRepo(repo, 'acme/beta')
    await fs.writeFile(
      path.join(repo, 'package.json'),
      JSON.stringify({ name: 'beta', dependencies: { react: '^17.0.0', localpkg: 'file:../local' } }),
      'utf8',
    )

    globalThis.fetch = (async () => Response.json({ version: '19.0.0' })) as unknown as typeof fetch

    const snap = await collectOutdatedDepsSnapshot({ force: true })
    const summary = snap.byRepo['acme/beta']
    expect(summary).toBeDefined()
    expect(summary?.unchecked.map((u) => [u.name, u.error])).toEqual([['react', 'no lockfile']])
  })
})

describe('#61: npm, bun, pnpm and uv workspace members are checked', () => {
  test('collects direct dependencies from npm, bun, pnpm, and uv workspace members', async () => {
    const tmp = await makeTempDir()
    process.env.REPODECK_CACHE_DIR = path.join(tmp, 'cache')
    const ws = path.join(tmp, 'ws')
    process.env.REPODECK_ROOT = ws
    await saveAccounts([])

    // 1. npm workspace
    const npmWs = path.join(ws, 'npm-ws')
    await initGitRepo(npmWs, 'acme/npm-ws')
    await fs.writeFile(
      path.join(npmWs, 'package.json'),
      JSON.stringify({
        name: 'npm-ws',
        workspaces: ['packages/*'],
        dependencies: { 'npm-root-dep': '^1.0.0' },
      }),
      'utf8',
    )
    await fs.mkdir(path.join(npmWs, 'packages', 'core'), { recursive: true })
    await fs.writeFile(
      path.join(npmWs, 'packages', 'core', 'package.json'),
      JSON.stringify({
        name: '@acme/core',
        dependencies: { 'npm-member-dep': '^1.0.0', 'npm-ws': '*' },
      }),
      'utf8',
    )
    await fs.writeFile(
      path.join(npmWs, 'package-lock.json'),
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          'node_modules/npm-root-dep': { version: '1.0.0' },
          'node_modules/npm-member-dep': { version: '1.0.0' },
        },
      }),
      'utf8',
    )

    // 2. bun workspace
    const bunWs = path.join(ws, 'bun-ws')
    await initGitRepo(bunWs, 'acme/bun-ws')
    await fs.writeFile(
      path.join(bunWs, 'package.json'),
      JSON.stringify({
        name: 'bun-ws',
        workspaces: { packages: ['packages/*'] },
        dependencies: { 'bun-root-dep': '^1.0.0' },
      }),
      'utf8',
    )
    await fs.mkdir(path.join(bunWs, 'packages', 'ui'), { recursive: true })
    await fs.writeFile(
      path.join(bunWs, 'packages', 'ui', 'package.json'),
      JSON.stringify({
        name: '@acme/ui',
        dependencies: { 'bun-member-dep': '^1.0.0' },
      }),
      'utf8',
    )
    await fs.writeFile(
      path.join(bunWs, 'bun.lock'),
      JSON.stringify({
        packages: {
          'bun-root-dep': ['bun-root-dep@1.0.0'],
          'bun-member-dep': ['bun-member-dep@1.0.0'],
        },
      }),
      'utf8',
    )

    // 3. pnpm workspace
    const pnpmWs = path.join(ws, 'pnpm-ws')
    await initGitRepo(pnpmWs, 'acme/pnpm-ws')
    await fs.writeFile(path.join(pnpmWs, 'package.json'), JSON.stringify({ name: 'pnpm-ws' }), 'utf8')
    await fs.writeFile(path.join(pnpmWs, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n', 'utf8')
    await fs.mkdir(path.join(pnpmWs, 'packages', 'api'), { recursive: true })
    await fs.writeFile(
      path.join(pnpmWs, 'packages', 'api', 'package.json'),
      JSON.stringify({
        name: '@acme/api',
        dependencies: { 'pnpm-member-dep': '^1.0.0' },
      }),
      'utf8',
    )
    await fs.writeFile(
      path.join(pnpmWs, 'pnpm-lock.yaml'),
      `lockfileVersion: '9.0'
importers:
  .: {}
  packages/api:
    dependencies:
      pnpm-member-dep:
        specifier: ^1.0.0
        version: 1.0.0(react@18.0.0)
`,
      'utf8',
    )

    // 4. uv workspace
    const uvWs = path.join(ws, 'uv-ws')
    await initGitRepo(uvWs, 'acme/uv-ws')
    await fs.writeFile(
      path.join(uvWs, 'pyproject.toml'),
      `[project]
name = "uv-ws"
version = "0.1.0"
dependencies = ["py-root-dep>=1.0.0", "uv-member-pkg"]

[tool.uv.workspace]
members = ["packages/*"]
exclude = ["packages/ignored"]
`,
      'utf8',
    )
    await fs.mkdir(path.join(uvWs, 'packages', 'lib'), { recursive: true })
    await fs.writeFile(
      path.join(uvWs, 'packages', 'lib', 'pyproject.toml'),
      `[project]
name = "uv-member-pkg"
version = "0.1.0"
dependencies = ["py-member-dep>=1.0.0"]
`,
      'utf8',
    )
    await fs.mkdir(path.join(uvWs, 'packages', 'ignored'), { recursive: true })
    await fs.writeFile(
      path.join(uvWs, 'packages', 'ignored', 'pyproject.toml'),
      `[project]
name = "uv-ignored-pkg"
version = "0.1.0"
dependencies = ["py-ignored-dep>=1.0.0"]
`,
      'utf8',
    )
    await fs.writeFile(
      path.join(uvWs, 'uv.lock'),
      `version = 1

[[package]]
name = "py-root-dep"
version = "1.0.0"

[[package]]
name = "py-member-dep"
version = "1.0.0"

[[package]]
name = "uv-member-pkg"
version = "0.1.0"
source = { editable = "packages/lib" }
`,
      'utf8',
    )

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input)
      if (url.includes('pypi.org')) return Response.json({ info: { version: '3.0.0' } })
      return Response.json({ version: '3.0.0' })
    }) as unknown as typeof fetch

    const snap = await collectOutdatedDepsSnapshot({ force: true })

    expect(snap.byRepo['acme/npm-ws']?.outdated.map((d) => d.name).sort()).toEqual(['npm-member-dep', 'npm-root-dep'])
    expect(snap.byRepo['acme/bun-ws']?.outdated.map((d) => d.name).sort()).toEqual(['bun-member-dep', 'bun-root-dep'])
    expect(snap.byRepo['acme/pnpm-ws']?.outdated.map((d) => d.name).sort()).toEqual(['pnpm-member-dep'])
    expect(snap.byRepo['acme/uv-ws']?.outdated.map((d) => d.name).sort()).toEqual(['py-member-dep', 'py-root-dep'])
    // Workspace member link must not be flagged as unchecked
    expect(snap.byRepo['acme/uv-ws']?.unchecked).toEqual([])
  })
})

describe('#69: npm outdated --json exit code 1 with outdated packages is ok', () => {
  test('treats exit 1 with package entries as ok, and real npm errors as failed', () => {
    const outdated = interpretNpmOutdatedResult(
      1,
      JSON.stringify({
        'is-number': { current: '6.0.0', wanted: '6.0.0', latest: '7.0.0', location: 'node_modules/is-number' },
      }),
      '',
      'Command failed: npm outdated --json',
    )
    expect(outdated.ok).toBe(true)
    expect(outdated.output).toContain('is-number: 6.0.0 → wanted 6.0.0, latest 7.0.0')
    expect(outdated.output).not.toContain('Command failed')

    const upToDate = interpretNpmOutdatedResult(0, '{}\n', '')
    expect(upToDate.ok).toBe(true)

    const npmJsonErr = interpretNpmOutdatedResult(
      1,
      JSON.stringify({ error: { code: 'ENOTFOUND', summary: 'network error' } }),
      '',
      'Command failed: npm outdated --json',
    )
    expect(npmJsonErr.ok).toBe(false)

    const crash = interpretNpmOutdatedResult(1, '', 'npm ERR! something broke', 'Command failed')
    expect(crash.ok).toBe(false)
  })
})

describe('workspace members that differ from each other', () => {
  /** A workspace folder with the given files, `latest` for every package, and package managers that only print */
  async function setup(files: Record<string, unknown>) {
    const tmp = await makeTempDir()
    process.env.REPODECK_CACHE_DIR = path.join(tmp, 'cache')
    process.env.REPODECK_ROOT = path.join(tmp, 'ws')
    await saveAccounts([])
    for (const [file, content] of Object.entries(files)) {
      const full = path.join(tmp, 'ws', file)
      await fs.mkdir(path.dirname(full), { recursive: true })
      await fs.writeFile(full, typeof content === 'string' ? content : JSON.stringify(content))
    }
    for (const repo of await fs.readdir(path.join(tmp, 'ws'))) {
      await initGitRepo(path.join(tmp, 'ws', repo), `acme/${repo}`)
    }
    await fs.mkdir(path.join(tmp, 'bin'))
    for (const bin of ['npm', 'bun', 'pnpm', 'uv']) {
      await fs.writeFile(path.join(tmp, 'bin', bin), '#!/bin/sh\necho "$@"\n', { mode: 0o755 })
    }
    process.env.PATH = `${path.join(tmp, 'bin')}:${origPath}`
    globalThis.fetch = (async (input: string | URL | Request) =>
      String(input).includes('pypi.org')
        ? Response.json({ info: { version: '3.0.0' } })
        : Response.json({ version: '3.0.0' })) as unknown as typeof fetch
    return (await collectOutdatedDepsSnapshot({ force: true })).byRepo
  }

  const member = (name: string, more: object) => ({ name, ...more })
  const dep = { dependencies: { lib: '*' } }
  const bump = async (repo: string, ecosystem: 'npm' | 'pypi', group?: 'runtime' | 'dev') =>
    (
      await runDepUpdate({
        repoKey: `acme/${repo}`,
        ecosystem,
        mode: 'latest',
        packageName: 'lib',
        targetVersion: '3.0.0',
        group,
      })
    ).cmd

  test('`**` finds members at every depth, and excludes too', async () => {
    const byRepo = await setup({
      'deep/package.json': { name: 'deep', workspaces: ['apps/**', '!**/test'] },
      'deep/apps/web/package.json': member('web', { dependencies: { shallow: '1' } }),
      'deep/apps/web/plugins/x/package.json': member('x', { dependencies: { nested: '1' } }),
      'deep/apps/web/node_modules/y/package.json': member('y', { dependencies: { installed: '1' } }),
      'deep/apps/web/test/package.json': member('t', { dependencies: { excluded: '1' } }),
      'deep/yarn.lock': '',
    })
    const unchecked = byRepo['acme/deep']!.unchecked
    expect(unchecked.map((u) => u.name).sort()).toEqual(['nested', 'shallow'])
    expect(unchecked[0]!.error).toBe('yarn.lock is not read')
  })

  test('the oldest version of the members is compared, as runtime dependency if it is one anywhere', async () => {
    const files = (repo: string) => ({
      [`${repo}/package.json`]: { name: repo, workspaces: ['packages/*'], devDependencies: { lib: '*' } },
      [`${repo}/packages/a/package.json`]: member('@x/a', dep),
      [`${repo}/packages/b/package.json`]: member('@x/b', dep),
    })
    const byRepo = await setup({
      ...files('npm-ws'),
      'npm-ws/package-lock.json': {
        packages: { 'node_modules/lib': { version: '3.0.0' }, 'packages/b/node_modules/lib': { version: '1.0.0' } },
      },
      ...files('bun-ws'),
      'bun-ws/bun.lock': {
        workspaces: { '': { name: 'bun-ws' }, 'packages/a': { name: '@x/a' }, 'packages/b': { name: '@x/b' } },
        packages: { lib: ['lib@3.0.0'], '@x/b/lib': ['lib@1.0.0'] },
      },
      ...files('pnpm-ws'),
      'pnpm-ws/pnpm-lock.yaml': `importers:
  .: { devDependencies: { lib: { version: 3.0.0 } } }
  packages/a: { dependencies: { lib: { version: 3.0.0 } } }
  packages/b: { dependencies: { lib: { version: 1.0.0(react@18.0.0) } } }
`,
    })
    for (const repo of ['npm-ws', 'bun-ws', 'pnpm-ws']) {
      const outdated = byRepo[`acme/${repo}`]!.outdated
      expect(outdated.map((d) => [repo, d.name, d.locked, d.group])).toEqual([[repo, 'lib', '1.0.0', 'runtime']])
    }
  })

  test('an update changes the manifests that have the package, not the one of the root', async () => {
    await setup({
      'npm-ws/package.json': { name: 'npm-ws', workspaces: ['packages/*'] },
      'npm-ws/packages/a/package.json': member('@x/a', dep),
      'npm-ws/packages/b/package.json': member('@x/b', { devDependencies: { lib: '*' } }),
      'npm-ws/packages/c/package.json': member('@x/c', {}),
      'npm-ws/package-lock.json': { packages: { 'node_modules/lib': { version: '1.0.0' } } },
      'bun-ws/package.json': { name: 'bun-ws', workspaces: ['packages/*'] },
      'bun-ws/packages/a/package.json': member('@x/a', dep),
      'bun-ws/bun.lock': { packages: { lib: ['lib@1.0.0'] } },
      'pnpm-ws/package.json': { name: 'pnpm-ws' },
      'pnpm-ws/pnpm-workspace.yaml': 'packages: ["packages/*"]',
      'pnpm-ws/packages/a/package.json': member('@x/a', dep),
      'pnpm-ws/pnpm-lock.yaml': 'importers: { packages/a: { dependencies: { lib: { version: 1.0.0 } } } }',
      'uv-ws/pyproject.toml': '[project]\nname = "uv-ws"\n[tool.uv.workspace]\nmembers = ["packages/*"]\n',
      'uv-ws/packages/a/pyproject.toml': '[project]\nname = "a"\ndependencies = ["lib"]\n',
      'uv-ws/packages/b/pyproject.toml': '[project]\nname = "b"\n[dependency-groups]\ndocs = ["lib"]\n',
      'uv-ws/uv.lock': '[[package]]\nname = "lib"\nversion = "1.0.0"\n',
      'single/package.json': { name: 'single', devDependencies: { lib: '*' } },
      'single/package-lock.json': { packages: { 'node_modules/lib': { version: '1.0.0' } } },
    })
    expect(await bump('npm-ws', 'npm', 'runtime')).toBe(
      'npm install --workspace=packages/a --workspace=packages/b lib@3.0.0',
    )
    expect(await bump('bun-ws', 'npm', 'runtime')).toBe('bun update -r --latest lib')
    expect(await bump('pnpm-ws', 'npm', 'runtime')).toBe('pnpm update -r --latest lib')
    expect(await bump('uv-ws', 'pypi', 'runtime')).toBe(
      'uv add --package=a lib>=3.0.0 && uv add --package=b --group docs lib>=3.0.0',
    )
    expect(await bump('single', 'npm', 'dev')).toBe('npm install --save-dev lib@3.0.0')
    expect((await runSolverDryRun({ repoKey: 'acme/pnpm-ws', ecosystem: 'npm' })).cmd).toBe('pnpm outdated -r --json')
    expect((await runSolverDryRun({ repoKey: 'acme/bun-ws', ecosystem: 'npm' })).cmd).toBe('bun outdated -r')
  })

  test('npm lists a package once for each member that has it', () => {
    const entry = (dependent: string, current: string) => ({ current, wanted: current, latest: '7.0.0', dependent })
    const res = interpretNpmOutdatedResult(
      1,
      JSON.stringify({ 'is-number': [entry('core', '6.0.0'), entry('ui', '5.0.0')] }),
      '',
    )
    expect(res).toEqual({
      ok: true,
      output:
        'is-number (core): 6.0.0 → wanted 6.0.0, latest 7.0.0\nis-number (ui): 5.0.0 → wanted 5.0.0, latest 7.0.0',
    })
  })
})
