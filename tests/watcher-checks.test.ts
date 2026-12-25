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
let repo = ''

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'repodeck-watch-checks-'))
  process.env.REPODECK_CACHE_DIR = path.join(tmp, 'cache')
  process.env.REPODECK_ROOT = path.join(tmp, 'ws')
  process.env.GITHUB_TOKEN = 'test-token'
  repo = await addRepo('app')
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

async function addRepo(name: string): Promise<string> {
  const dir = path.join(tmp, 'ws', name)
  await fs.mkdir(dir, { recursive: true })
  execFileSync('git', ['init', '-q'], { cwd: dir })
  execFileSync('git', ['remote', 'add', 'origin', `https://github.com/acme/${name}.git`], { cwd: dir })
  return dir
}

/** Declares watchers in the repo: the name and the rest of the TOML table. */
const declare = (watchers: Record<string, string>) =>
  fs.writeFile(
    path.join(repo, '.repodeck.toml'),
    Object.entries(watchers)
      .map(([name, rest]) => `[[watch]]\nname = "${name}"\n${rest}\n`)
      .join('\n'),
  )

type Answer = (url: URL) => Response | Promise<Response>

const answerWith = (answer: Answer) => {
  globalThis.fetch = (async (input: string | URL | Request) => answer(new URL(String(input)))) as typeof fetch
}

async function check(answer: Answer) {
  answerWith(answer)
  const snap = await collectWatchersSnapshot({ force: true })
  expect(snap.manifestErrors).toEqual([])
  return Object.fromEntries(snap.watchers.map((w) => [w.name, [w.status, w.summary]]))
}

/** The page of a list that the request asks for, as GitHub answers. */
function page(url: URL, list: unknown[]): Response {
  const size = Number(url.searchParams.get('per_page') ?? 30)
  const number = Number(url.searchParams.get('page') ?? 1)
  return Response.json(list.slice((number - 1) * size, number * size))
}

const release = (tag_name: string, prerelease = false) => ({
  tag_name,
  prerelease,
  draft: false,
  html_url: `https://github.com/up/x/releases/tag/${tag_name}`,
})

const range = <T>(length: number, entry: (i: number) => T) => Array.from({ length }, (_, i) => entry(i))

test('releases and tags are looked for on further pages', async () => {
  await declare({
    release: 'type = "github-release"\nrepo = "up/alphas"\npin = "v1.0.0"',
    tag: 'type = "github-tag"\nrepo = "up/packages"\nprefix = "cli-v"\npin = "cli-v1.0.0"',
    none: 'type = "github-tag"\nrepo = "up/packages"\nprefix = "gone-v"\npin = "gone-v1.0.0"',
    endless: 'type = "github-tag"\nrepo = "up/endless"\nprefix = "cli-v"\npin = "cli-v1.0.0"',
  })
  const alphas = range(130, (i) => release(`v2.1.0-alpha.${130 - i}`, true))
  const others = range(230, (i) => ({ name: `sdk-v${230 - i}` }))
  const result = await check((url) => {
    if (url.pathname.includes('up/alphas')) return page(url, [...alphas, release('v2.0.0')])
    if (url.pathname.includes('up/packages')) return page(url, [...others, { name: 'cli-v2.0.0' }])
    return page(
      url,
      range(10_000, (i) => ({ name: `sdk-v${10_000 - i}` })),
    )
  })
  expect(result).toEqual({
    release: ['drifted', 'Update available: v1.0.0 → v2.0.0'],
    tag: ['drifted', 'New tag: cli-v1.0.0 → cli-v2.0.0'],
    none: ['unknown', 'No matching tags'],
    endless: ['error', 'No matching tag in the first 500'],
  })
})

test('a page that fails is a failed check', async () => {
  await declare({ tag: 'type = "github-tag"\nrepo = "up/x"\nprefix = "cli-v"\npin = "cli-v1.0.0"' })
  const others = range(100, (i) => ({ name: `sdk-v${100 - i}` }))
  const result = await check((url) =>
    url.searchParams.get('page') === '2' ? new Response('', { status: 502 }) : page(url, [...others, ...others]),
  )
  expect(result).toEqual({ tag: ['error', 'Failed to fetch tags (HTTP 502)'] })
})
