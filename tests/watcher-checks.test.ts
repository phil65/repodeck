import { afterEach, beforeEach, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { saveAccounts } from '../src/server/accounts'
import { versionOrder } from '../src/lib/versions'
import { collectWatchersSnapshot, readCachedWatchersSnapshot } from '../src/server/watchers'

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

const openPr = {
  state: 'open',
  merged: false,
  title: 'Add x',
  html_url: 'https://github.com/up/x/pull/1',
  commits: 2,
  head: { sha: 'b'.repeat(40) },
}

test('a declared pin without a value is an error, not "no pin"', async () => {
  await fs.writeFile(path.join(repo, 'refs.toml'), '[sdk]\ncommit = "aaaaaaa"\n')
  await fs.writeFile(path.join(repo, 'VERSION'), '# nothing yet\n')
  const pr = 'type = "github-pr"\nrepo = "up/x"\nnumber = 1\n'
  await declare({
    unpinned: pr,
    key: `${pr}pin_toml = "refs.toml#sdk.comit"`,
    regex: `${pr}pin_regex = { file = "refs.toml", pattern = "rev = (.*)" }`,
    file: `${pr}pin_file = "VERSION"`,
    npm: 'type = "npm"\npackage = "x"\npin_toml = "refs.toml#nope"',
  })
  const result = await check((url) => Response.json(url.pathname.includes('/pulls/') ? openPr : { version: '1.0.0' }))
  expect(result).toEqual({
    unpinned: ['ok', 'OPEN (bbbbbbb) · 2 commits · Add x'],
    key: ['error', 'No value at refs.toml#sdk.comit'],
    regex: ['error', 'The pattern of pin_regex matches nothing in refs.toml'],
    file: ['error', 'No value in VERSION'],
    npm: ['error', 'No value at refs.toml#nope'],
  })
})

test('a date that does not exist is a manifest error', async () => {
  await declare({ api: 'type = "manual"\nlast_checked = "2026-13-01"' })
  const snap = await collectWatchersSnapshot({ force: true })
  expect(snap.manifestErrors.map((e) => e.message)).toEqual(['watch.0.last_checked: Use a date as YYYY-MM-DD'])
})

test('a pin that is newer, or the same version written differently, is no drift', async () => {
  const schema = '\uFEFF{ "b": 1 }\n'
  await fs.writeFile(path.join(repo, 'schema.json'), schema)
  const pkg = (type: string, pin: string) => `type = "${type}"\npackage = "x"\npin = "${pin}"`
  const gh = (type: string, pin: string) => `type = "github-${type}"\nrepo = "up/x"\nprefix = "v"\npin = "${pin}"`
  await declare({
    npmBehind: pkg('npm', '2.8.0'),
    npmBeta: pkg('npm', '3.0.0-beta.2'),
    npmSame: pkg('npm', 'v2.9.0'),
    npmRange: pkg('npm', '^2.9.0'),
    pypiSame: pkg('pypi', '2.9'),
    crateAhead: pkg('crate', '2.10.0'),
    releaseAhead: gh('release', 'v3.0.0-beta.1'),
    releaseFixForOldLine: gh('release', 'v2.8.0'),
    tagNoPrefix: gh('tag', '2.9.0'),
    tagBehind: gh('tag', '2.8.0'),
    schema: 'type = "http-schema"\nurl = "https://up.test/schema.json"\npin_file = "schema.json"',
  })
  const result = await check((url) => {
    if (url.pathname.endsWith('/releases')) return page(url, [release('v1.9.9'), release('v2.9.0')])
    if (url.pathname.endsWith('/tags')) return page(url, [{ name: 'v2.9.0' }, { name: 'v2.8.0' }])
    if (url.hostname === 'pypi.org') return Response.json({ info: { version: '2.9.0' } })
    if (url.hostname === 'crates.io') return Response.json({ crate: { max_stable_version: '2.9.0' } })
    if (url.hostname === 'up.test') return new Response(schema)
    return Response.json({ version: '2.9.0' })
  })
  expect(result).toMatchObject({
    npmBehind: ['drifted', 'npm 2.8.0 → 2.9.0'],
    npmBeta: ['ok', 'npm 2.9.0 (the pin 3.0.0-beta.2 is ahead)'],
    npmSame: ['ok', 'npm 2.9.0'],
    npmRange: ['drifted', 'npm ^2.9.0 → 2.9.0'],
    pypiSame: ['ok', 'PyPI 2.9.0'],
    crateAhead: ['ok', 'crate 2.9.0 (the pin 2.10.0 is ahead)'],
    releaseAhead: ['ok', 'Latest release is v1.9.9 (the pin v3.0.0-beta.1 is ahead)'],
    releaseFixForOldLine: ['drifted', 'Update available: v2.8.0 → v2.9.0'],
    tagNoPrefix: ['ok', 'Up to date (v2.9.0)'],
    tagBehind: ['drifted', 'New tag: v2.8.0 → v2.9.0'],
    schema: ['ok', expect.stringContaining('Matches pinned hash')],
  })
})

test('the order of two versions is null when it can not be told', () => {
  expect(versionOrder('1.0.0-rc9', '1.0.0-rc10', 'npm')).toBeLessThan(0)
  expect(versionOrder('1.0.0-next.3', '1.0.0-next.10', 'npm')).toBeLessThan(0)
  expect(versionOrder('1.0.0-canary-ff', '1.0.0', 'npm')).toBeLessThan(0)
  expect(versionOrder('0.9.0', '0.9.0+spec-1.1.0', 'crates')).toBe(0)
  expect(versionOrder('19.3.0-canary-ff-20260101', '19.3.0-canary-ab-20260201', 'npm')).toBeNull()
  expect(versionOrder('v1.35.0+k3s2', 'v1.35.0+k3s1')).toBeNull()
  expect(versionOrder('main', '1.0.0')).toBeNull()
})

const answers = async (dir: string, srcPath: string | null, commit: string) =>
  fs.writeFile(
    path.join(dir, '.copier-answers.yml'),
    `_commit: ${commit}\n${srcPath === null ? '' : `_src_path: ${srcPath}\n`}name: x\n`,
  )

async function checkTemplates(answer: Answer) {
  answerWith(answer)
  const snap = await collectWatchersSnapshot({ force: true })
  return Object.fromEntries(
    snap.watchers.map((w) => [w.repoKey.split('/')[1], { status: w.status, summary: w.summary, diffUrl: w.diffUrl }]),
  )
}

const templateTags: Answer = (url) =>
  url.pathname === '/repos/acme/our-template/tags'
    ? page(url, [{ name: 'v2.10.0-rc1' }, { name: 'v2.9.0' }, { name: 'v2.10.0' }])
    : page(url, [{ name: 'v1.9.0' }])

test('Copier templates are compared with their own tags', async () => {
  await answers(repo, 'gh:acme/our-template', 'v2.10.0')
  await answers(await addRepo('ssh'), 'git@github.com:acme/our-template.git', 'v2.9.0')
  await answers(await addRepo('https'), "'https://github.com/phil65/copier-phil65.git'", 'v1.9.0')
  await answers(await addRepo('commit'), 'gh:acme/our-template', 'v2.10.0-3-gabc1234')
  await answers(await addRepo('old-commit'), 'gh:acme/our-template', 'v2.9.0-3-gabc1234')
  await answers(await addRepo('gitlab'), 'https://gitlab.com/acme/our-template.git', 'v1.0.0')
  await answers(await addRepo('no-source'), null, 'v1.0.0')

  const compare = 'https://github.com/acme/our-template/compare'
  expect(await checkTemplates(templateTags)).toEqual({
    app: { status: 'ok', summary: 'Template current (v2.10.0)', diffUrl: null },
    ssh: { status: 'drifted', summary: 'Template behind: v2.9.0 → v2.10.0', diffUrl: `${compare}/v2.9.0...v2.10.0` },
    https: { status: 'ok', summary: 'Template current (v1.9.0)', diffUrl: null },
    commit: { status: 'ok', summary: 'Template current (v2.10.0-3-gabc1234)', diffUrl: null },
    'old-commit': {
      status: 'drifted',
      summary: 'Template behind: v2.9.0-3-gabc1234 → v2.10.0',
      diffUrl: `${compare}/abc1234...v2.10.0`,
    },
    gitlab: { status: 'unknown', summary: 'Not checked: the template is not on GitHub', diffUrl: null },
    'no-source': { status: 'unknown', summary: 'Not checked: no _src_path in the answers', diffUrl: null },
  })
})

test('a failed check of a Copier template is never "current"', async () => {
  await answers(repo, 'gh:acme/our-template', 'v2.10.0')
  await answers(await addRepo('unseen'), 'gh:acme/other-template', 'v1.0.0')
  await checkTemplates((url) =>
    url.pathname.includes('other') ? new Response('', { status: 500 }) : templateTags(url),
  )
  const down = () => new Response('', { status: 503 })
  expect(await checkTemplates(down)).toEqual({
    app: {
      status: 'error',
      summary: 'GitHub check failed (HTTP 503); last known: Template current (v2.10.0)',
      diffUrl: null,
    },
    unseen: { status: 'error', summary: 'Failed to fetch the tags of the template (HTTP 503)', diffUrl: null },
  })
})

test('the local clone of a Copier template only counts when GitHub fails', async () => {
  await answers(repo, 'gh:acme/our-template', 'v2.10.0')
  const clone = await addRepo('our-template')
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: clone })
  git('commit', '-q', '--allow-empty', '-m', 'x')
  git('tag', 'v2.11.0')
  expect((await checkTemplates(templateTags)).app?.status).toBe('ok')
  expect((await checkTemplates(() => new Response('', { status: 503 }))).app?.summary).toBe(
    'GitHub check failed (HTTP 503); last known: Template behind: v2.10.0 → v2.11.0',
  )
})

test('a watched file that was renamed upstream is a change', async () => {
  const commits = (paths: string) =>
    `type = "github-commits"\nrepo = "up/x"\npin = "aaaaaaa"\nbranch = "main"\npaths = ["${paths}"]`
  await declare({ file: commits('docs/spec.md'), folder: commits('schema/'), other: commits('src') })
  answerWith(() =>
    Response.json({
      ahead_by: 2,
      commits: [{ sha: 'b'.repeat(40) }],
      files: [
        { filename: 'docs/protocol.md', status: 'renamed', previous_filename: 'docs/spec.md' },
        { filename: 'v2/a.json', status: 'renamed', previous_filename: 'schema/a.json' },
        { filename: 'lib/copy.ts', status: 'copied', previous_filename: 'src/a.ts' },
      ],
    }),
  )
  const { watchers } = await collectWatchersSnapshot({ force: true })
  expect(Object.fromEntries(watchers.map((w) => [w.name, [w.status, w.details]]))).toEqual({
    file: ['drifted', ['docs/spec.md → docs/protocol.md']],
    folder: ['drifted', ['schema/a.json → v2/a.json']],
    other: ['ok', undefined],
  })
})

test('a slow check does not overwrite the result of one that started later', async () => {
  const pin = (version: string) => declare({ x: `type = "npm"\npackage = "x"\npin = "${version}"` })
  await pin('1.0.0')
  const slow = Promise.withResolvers<void>()
  const asked = Promise.withResolvers<void>()
  answerWith(async () => {
    asked.resolve()
    await slow.promise
    return Response.json({ version: '2.0.0' })
  })
  const older = collectWatchersSnapshot({ force: true })
  await asked.promise

  await pin('2.0.0')
  expect(await check(() => Response.json({ version: '2.0.0' }))).toEqual({ x: ['ok', 'npm 2.0.0'] })
  slow.resolve()
  expect((await older).watchers[0]?.status).toBe('ok')
  expect((await readCachedWatchersSnapshot())?.watchers[0]?.status).toBe('ok')
})
