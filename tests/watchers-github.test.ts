import { afterEach, beforeEach, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { saveAccounts } from '../src/server/accounts'
import { collectWatchersSnapshot } from '../src/server/watchers'

const KEYS = ['REPODECK_CACHE_DIR', 'REPODECK_ROOT', 'GITHUB_TOKEN']
const origFetch = globalThis.fetch
const origEnv = KEYS.map((key) => [key, process.env[key]] as const)
let tmp = ''

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'repodeck-watch-'))
  process.env.REPODECK_CACHE_DIR = path.join(tmp, 'cache')
  process.env.REPODECK_ROOT = path.join(tmp, 'ws')
  process.env.GITHUB_TOKEN = 'test-token'
  const repo = path.join(tmp, 'ws', 'app')
  await fs.mkdir(repo, { recursive: true })
  execFileSync('git', ['init', '-q'], { cwd: repo })
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/app.git'], { cwd: repo })
  const watch = (name: string, pin: string) =>
    `[[watch]]\nname = "${name}"\ntype = "github-tag"\nrepo = "up/${name}"\npin = "${pin}"\n`
  await fs.writeFile(
    path.join(repo, '.repodeck.toml'),
    ['schema_version = 1\n', watch('current', 'v2'), watch('behind', 'v1'), watch('new', 'v2')].join('\n'),
  )
  await saveAccounts([])
})

afterEach(async () => {
  globalThis.fetch = origFetch
  for (const [key, value] of origEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  await fs.rm(tmp, { recursive: true, force: true })
})

async function check(answer: (url: string) => Response) {
  globalThis.fetch = (async (input: string | URL | Request) => answer(String(input))) as typeof fetch
  const snap = await collectWatchersSnapshot({ force: true })
  expect(snap.manifestErrors).toEqual([])
  return Object.fromEntries(snap.watchers.map((w) => [w.name, [w.status, w.summary]]))
}

test('a cached GitHub answer can show drift, but not "up to date"', async () => {
  const before = await check((url) =>
    url.includes('up/new') ? new Response('', { status: 500 }) : Response.json([{ name: 'v2' }]),
  )
  expect(before).toEqual({
    current: ['ok', 'Up to date (v2)'],
    behind: ['drifted', 'New tag: v1 → v2'],
    new: ['error', 'Failed to fetch tags (HTTP 500)'],
  })

  const after = await check(() => new Response('', { status: 401 }))
  expect(after).toEqual({
    current: ['error', 'GitHub check failed (HTTP 401); last known: Up to date (v2)'],
    behind: ['drifted', 'GitHub check failed (HTTP 401); last known: New tag: v1 → v2'],
    new: ['error', 'Failed to fetch tags (HTTP 401)'],
  })
})

test('watchers of the same upstream share a request, and only the used fields are cached', async () => {
  const repo = path.join(tmp, 'ws', 'app')
  const watch = (name: string, pin: string) =>
    `[[watch]]\nname = "${name}"\ntype = "github-release"\nrepo = "up/tool"\npin = "${pin}"\n`
  await fs.writeFile(
    path.join(repo, '.repodeck.toml'),
    ['schema_version = 1\n', watch('one', 'v2'), watch('two', 'v1')].join('\n'),
  )
  const urls: string[] = []
  const release = { tag_name: 'v2', prerelease: false, draft: false, html_url: 'https://github.com/up/tool/v2' }
  const result = await check((url) => {
    urls.push(url)
    return Response.json([{ ...release, body: 'long notes', assets: [{ name: 'tool.tar.gz' }] }])
  })
  expect(result).toEqual({
    one: ['ok', 'Up to date (v2)'],
    two: ['drifted', 'Update available: v1 → v2'],
  })
  expect(urls).toHaveLength(1)
  const cached = await fs.readFile(path.join(tmp, 'cache', 'watch_gh_rel_v2_up_tool.json'), 'utf8')
  expect(JSON.parse(cached).data).toEqual([release])

  // A shared request that fails counts for every watcher
  const failed = await check(() => new Response('', { status: 500 }))
  expect(failed.one).toEqual(['error', 'GitHub check failed (HTTP 500); last known: Up to date (v2)'])
  expect(failed.two).toEqual(['drifted', 'GitHub check failed (HTTP 500); last known: Update available: v1 → v2'])
})

test('a scan leaves the index alone, so that it never holds its lock', async () => {
  const repo = path.join(tmp, 'ws', 'app')
  const file = path.join(repo, 'a.txt')
  await fs.writeFile(file, 'a')
  execFileSync('git', ['add', 'a.txt'], { cwd: repo })
  // A changed file time alone makes a plain `git status` write the index
  await fs.utimes(file, new Date(1e12), new Date(1e12))
  const index = path.join(repo, '.git', 'index')
  const before = await fs.readFile(index)
  await check(() => Response.json([{ name: 'v2' }]))
  expect((await fs.readFile(index)).equals(before)).toBe(true)
})
