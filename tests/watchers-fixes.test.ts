import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { saveAccounts } from '../src/server/accounts'
import { collectWatchersSnapshot, executeDeclaredTask } from '../src/server/watchers'

const tempDirs: string[] = []
const ENV_KEYS = ['REPODECK_CACHE_DIR', 'REPODECK_ROOT', 'GITHUB_TOKEN', 'GH_TOKEN'] as const
const origEnv = new Map(ENV_KEYS.map((k) => [k, process.env[k]]))
const origFetch = globalThis.fetch

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'repodeck-watch-fixes-'))
  tempDirs.push(dir)
  return dir
}

async function initRepo(dir: string, slug: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true })
  execFileSync('git', ['init', '-q', dir])
  execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', `https://github.com/${slug}.git`])
}

afterEach(async () => {
  globalThis.fetch = origFetch
  for (const k of ENV_KEYS) {
    const v = origEnv.get(k)
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

describe('#63: Copier watcher uses _src_path, handles errors, prefers GitHub over stale clone, handles post-tag commits', () => {
  test('checks each template against its own repo, reports GitHub errors, and handles untagged commits', async () => {
    const tmp = await makeTempDir()
    process.env.REPODECK_CACHE_DIR = path.join(tmp, 'cache')
    const ws = path.join(tmp, 'ws')
    process.env.REPODECK_ROOT = ws
    process.env.GITHUB_TOKEN = 'x'
    await saveAccounts([])

    const makeCopierRepo = async (name: string, src: string, commit: string) => {
      const d = path.join(ws, name)
      await initRepo(d, `acme/${name}`)
      await fs.writeFile(path.join(d, '.copier-answers.yml'), `_commit: ${commit}\n_src_path: ${src}\n`, 'utf8')
    }
    await makeCopierRepo('a-current', 'gh:phil65/copier-phil65', 'v1.9.0')
    await makeCopierRepo('b-other', 'gh:acme/our-template', 'v2.3.0')
    await makeCopierRepo('c-ahead', 'gh:phil65/copier-phil65', 'v1.9.0-3-gabc1234')

    // Stale local clone of copier-phil65 at v1.5.0
    const localTpl = path.join(ws, 'copier-phil65')
    await fs.mkdir(localTpl, { recursive: true })
    const g = (...a: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-C', localTpl, ...a], { stdio: 'ignore' })
    g('init', '-q')
    g('commit', '-q', '--allow-empty', '-m', 'x')
    g('tag', 'v1.5.0')

    // 1. GitHub fails (401) -> must be error, NOT unknown/Template current
    globalThis.fetch = (async () => new Response('{}', { status: 401 })) as unknown as typeof fetch
    const errSnap = await collectWatchersSnapshot({ force: true })
    expect(errSnap.watchers.every((w) => w.status === 'error')).toBe(true)

    // 2. GitHub succeeds -> each template compares against its own repo, ignoring stale local clone
    globalThis.fetch = (async (input: string | URL | Request) => {
      const u = String(input)
      if (u.includes('/phil65/copier-phil65/tags')) return Response.json([{ name: 'v1.9.0' }, { name: 'v1.8.0' }])
      if (u.includes('/acme/our-template/tags')) return Response.json([{ name: 'v2.3.0' }])
      return Response.json([])
    }) as unknown as typeof fetch

    const okSnap = await collectWatchersSnapshot({ force: true })
    const byRepo = Object.fromEntries(okSnap.watchers.map((w) => [w.repoKey, w]))
    expect(byRepo['acme/a-current']?.status).toBe('ok')
    expect(byRepo['acme/b-other']?.status).toBe('ok')
    expect(byRepo['acme/b-other']?.upstreamUrl).toBe('https://github.com/acme/our-template')
    expect(byRepo['acme/c-ahead']?.status).toBe('ok')
  })
})

describe('#67: github-commits detects renamed watched files via previous_filename', () => {
  test('marks watcher drifted when a watched file is renamed out of watched paths', async () => {
    const tmp = await makeTempDir()
    process.env.REPODECK_CACHE_DIR = path.join(tmp, 'cache')
    const d = path.join(tmp, 'ws', 'app')
    process.env.REPODECK_ROOT = path.join(tmp, 'ws')
    process.env.GITHUB_TOKEN = 'x'
    await saveAccounts([])
    await initRepo(d, 'acme/app')
    await fs.writeFile(
      path.join(d, '.repodeck.toml'),
      `schema_version = 1\n\n[[watch]]\nname = "commits"\ntype = "github-commits"\nrepo = "up/x"\nbranch = "main"\npaths = ["src/mcp/core.ts"]\npin = "${'a'.repeat(40)}"\n`,
      'utf8',
    )

    globalThis.fetch = (async () =>
      Response.json({
        ahead_by: 1,
        html_url: 'https://github.com/up/x/compare/a...b',
        commits: [{ sha: 'b'.repeat(40), commit: { message: 'move core.ts' } }],
        files: [{ filename: 'src/core/index.ts', previous_filename: 'src/mcp/core.ts', status: 'renamed' }],
      })) as unknown as typeof fetch

    const snap = await collectWatchersSnapshot({ force: true })
    expect(snap.watchers[0]?.status).toBe('drifted')
    expect(snap.watchers[0]?.details).toEqual(['src/mcp/core.ts → src/core/index.ts'])
  })
})

describe('#74: github-release and github-tag paginate beyond the first page', () => {
  test('finds matching release and tag on page 2', async () => {
    const tmp = await makeTempDir()
    process.env.REPODECK_CACHE_DIR = path.join(tmp, 'cache')
    const d = path.join(tmp, 'ws', 'app')
    process.env.REPODECK_ROOT = path.join(tmp, 'ws')
    process.env.GITHUB_TOKEN = 'x'
    await saveAccounts([])
    await initRepo(d, 'acme/app')
    await fs.writeFile(
      path.join(d, '.repodeck.toml'),
      `schema_version = 1

[[watch]]
name = "release"
type = "github-release"
repo = "up/cli"
prefix = "rust-v"
pin = "0.180.0"

[[watch]]
name = "tag"
type = "github-tag"
repo = "up/cli"
prefix = "cli-v"
pin = "cli-v1.0.0"
`,
      'utf8',
    )

    const releases = [
      ...Array.from({ length: 105 }, (_, i) => ({
        tag_name: `rust-v0.182.0-alpha.${105 - i}`,
        prerelease: true,
        draft: false,
        html_url: '',
      })),
      { tag_name: 'rust-v0.181.0', prerelease: false, draft: false, html_url: 'https://github.com/up/cli/releases/1' },
    ]
    const tags = [...Array.from({ length: 110 }, (_, i) => ({ name: `sdk-v1.${110 - i}.0` })), { name: 'cli-v2.0.0' }]

    globalThis.fetch = (async (input: string | URL | Request) => {
      const u = new URL(String(input))
      const n = Number(u.searchParams.get('per_page') ?? 30)
      const page = Number(u.searchParams.get('page') ?? 1)
      const list = u.pathname.endsWith('/releases') ? releases : u.pathname.endsWith('/tags') ? tags : []
      return Response.json(list.slice((page - 1) * n, page * n))
    }) as unknown as typeof fetch

    const snap = await collectWatchersSnapshot({ force: true })
    const byName = Object.fromEntries(snap.watchers.map((w) => [w.name, w]))
    expect(byName.release?.status).toBe('drifted')
    expect(byName.release?.latest).toBe('rust-v0.181.0')
    expect(byName.tag?.status).toBe('drifted')
    expect(byName.tag?.latest).toBe('cli-v2.0.0')
  })
})

describe('#79: unreadable pin or invalid manual date reports error, never ok', () => {
  test('flags missing pin_toml key, unmatched pin_regex, and invalid calendar date as error', async () => {
    const tmp = await makeTempDir()
    process.env.REPODECK_CACHE_DIR = path.join(tmp, 'cache')
    const d = path.join(tmp, 'ws', 'app')
    process.env.REPODECK_ROOT = path.join(tmp, 'ws')
    process.env.GITHUB_TOKEN = 'x'
    await saveAccounts([])
    await initRepo(d, 'acme/app')
    await fs.writeFile(path.join(d, 'refs.toml'), '[sdk]\ncommit = "aaaaaaa"\n', 'utf8')
    await fs.writeFile(
      path.join(d, '.repodeck.toml'),
      `schema_version = 1

[[watch]]
name = "pr-bad-toml"
type = "github-pr"
repo = "up/sdk"
number = 1
pin_toml = "refs.toml#sdk.comit"

[[watch]]
name = "pr-bad-regex"
type = "github-pr"
repo = "up/sdk"
number = 1
pin_regex = { file = "refs.toml", pattern = 'rev = "(.*)"' }

[[watch]]
name = "manual-bad-date"
type = "manual"
last_checked = "2026-13-01"
cadence = "1d"
`,
      'utf8',
    )

    globalThis.fetch = (async () =>
      Response.json({
        state: 'open',
        merged: false,
        title: 'New API',
        html_url: 'https://github.com/up/sdk/pull/1',
        commits: 9,
        head: { sha: 'fffffff0' },
      })) as unknown as typeof fetch

    const snap = await collectWatchersSnapshot({ force: true })
    const byName = Object.fromEntries(snap.watchers.map((w) => [w.name, w]))
    expect(byName['pr-bad-toml']?.status).toBe('error')
    expect(byName['pr-bad-regex']?.status).toBe('error')
    expect(byName['manual-bad-date']?.status).toBe('error')
  })
})

describe('#80: version-aware watcher comparisons, tag prefix normalization, and BOM stripping', () => {
  test('does not report ahead pins, equivalent versions, prefixed tags, or BOM-identical schemas as drifted', async () => {
    const tmp = await makeTempDir()
    process.env.REPODECK_CACHE_DIR = path.join(tmp, 'cache')
    const d = path.join(tmp, 'ws', 'app')
    process.env.REPODECK_ROOT = path.join(tmp, 'ws')
    process.env.GITHUB_TOKEN = 'x'
    await saveAccounts([])
    await initRepo(d, 'acme/app')
    const SCHEMA = '\uFEFF{ "b": 1, "a": 2 }\n'
    await fs.writeFile(path.join(d, 'schema.json'), SCHEMA, 'utf8')
    await fs.writeFile(
      path.join(d, '.repodeck.toml'),
      `schema_version = 1

[[watch]]
name = "npm-ahead"
type = "npm"
package = "p"
pin = "3.0.0-beta.2"

[[watch]]
name = "npm-older"
type = "npm"
package = "p"
pin = "2.8.0"

[[watch]]
name = "pypi-eq"
type = "pypi"
package = "p"
pin = "2.9"

[[watch]]
name = "crate-ahead"
type = "crate"
package = "p"
pin = "3.0.0-rc.1"

[[watch]]
name = "release-ahead"
type = "github-release"
repo = "up/x"
prefix = "v"
pin = "3.0.0-beta.1"

[[watch]]
name = "tag-no-v"
type = "github-tag"
repo = "up/x"
prefix = "v"
pin = "2.9.0"

[[watch]]
name = "schema-bom"
type = "http-schema"
url = "https://x.test/s.json"
pin_file = "schema.json"
`,
      'utf8',
    )

    globalThis.fetch = (async (input: string | URL | Request) => {
      const u = String(input)
      if (u.includes('npmjs')) return Response.json({ version: '2.9.0' })
      if (u.includes('pypi')) return Response.json({ info: { version: '2.9.0' } })
      if (u.includes('crates.io')) return Response.json({ crate: { max_stable_version: '2.9.0' } })
      if (u.includes('x.test')) return new Response(SCHEMA)
      if (u.includes('/up/x/releases')) {
        return Response.json([
          { tag_name: 'v3.0.0-beta.1', prerelease: true, draft: false, html_url: '' },
          { tag_name: 'v2.9.0', prerelease: false, draft: false, html_url: '' },
        ])
      }
      return Response.json(u.includes('/up/x/tags') ? [{ name: 'v2.9.0' }] : [])
    }) as unknown as typeof fetch

    const snap = await collectWatchersSnapshot({ force: true })
    const byName = Object.fromEntries(snap.watchers.map((w) => [w.name, w.status]))
    expect(byName).toEqual({
      'npm-ahead': 'ok',
      'npm-older': 'drifted',
      'pypi-eq': 'ok',
      'crate-ahead': 'ok',
      'release-ahead': 'ok',
      'tag-no-v': 'ok',
      'schema-bom': 'ok',
    })
  })
})

describe('#85 & #78: race guard for watcher cache and concurrent declared task guard', () => {
  test('slow earlier watcher check does not overwrite newer forced check result', async () => {
    const tmp = await makeTempDir()
    process.env.REPODECK_CACHE_DIR = path.join(tmp, 'cache')
    const d = path.join(tmp, 'ws', 'app')
    process.env.REPODECK_ROOT = path.join(tmp, 'ws')
    process.env.GITHUB_TOKEN = 'x'
    await saveAccounts([])
    await initRepo(d, 'acme/app')
    const setPin = (v: string) =>
      fs.writeFile(
        path.join(d, '.repodeck.toml'),
        `schema_version = 1\n\n[[watch]]\nname = "dep"\ntype = "npm"\npackage = "p"\npin = "${v}"\n`,
        'utf8',
      )

    let firstDelay = 300
    globalThis.fetch = (async (input: string | URL | Request) => {
      if (!String(input).includes('npmjs')) return Response.json([])
      const ms = firstDelay
      firstDelay = 0
      if (ms > 0) await new Promise((r) => setTimeout(r, ms))
      return Response.json({ version: '2.0.0' })
    }) as unknown as typeof fetch

    await setPin('1.0.0')
    const slowBg = collectWatchersSnapshot({})
    await new Promise((r) => setTimeout(r, 80))

    await setPin('2.0.0')
    const forced = await collectWatchersSnapshot({ force: true })
    expect(forced.watchers[0]?.status).toBe('ok')

    await slowBg
    const cached = await collectWatchersSnapshot({})
    expect(cached.watchers[0]?.status).toBe('ok')
  })

  test('executeDeclaredTask refuses running the same task twice concurrently in the same repo', async () => {
    const tmp = await makeTempDir()
    process.env.REPODECK_CACHE_DIR = path.join(tmp, 'cache')
    const d = path.join(tmp, 'ws', 'app')
    process.env.REPODECK_ROOT = path.join(tmp, 'ws')
    await saveAccounts([])
    await initRepo(d, 'acme/app')
    await fs.writeFile(
      path.join(d, '.repodeck.toml'),
      'schema_version = 1\n\n[[tasks]]\nid = "slow"\nname = "Slow"\ncmd = "sleep 0.4"\n',
      'utf8',
    )

    const first = executeDeclaredTask({ repoKey: 'acme/app', taskId: 'slow' })
    await new Promise((r) => setTimeout(r, 50))
    await expect(executeDeclaredTask({ repoKey: 'acme/app', taskId: 'slow' })).rejects.toThrow(/already running/i)
    await first
  })
})
