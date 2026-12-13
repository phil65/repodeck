import { afterEach, beforeEach, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { saveAccounts } from '../src/server/accounts'
import { collectOutdatedDepsSnapshot } from '../src/server/deps'
import { handleMcpJsonRpc } from '../src/server/mcp-server'

const origFetch = globalThis.fetch
const origEnv = { ...process.env }
let tmp = ''

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'repodeck-deps-'))
  process.env.REPODECK_CACHE_DIR = path.join(tmp, 'cache')
  process.env.REPODECK_ROOT = path.join(tmp, 'ws')
  const repo = path.join(tmp, 'ws', 'app')
  await fs.mkdir(repo, { recursive: true })
  execFileSync('git', ['init', '-q'], { cwd: repo })
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/app.git'], { cwd: repo })
  const names = ['old', 'flaky', 'offline', 'private']
  await fs.writeFile(
    path.join(repo, 'pyproject.toml'),
    `[project]\nname = "app"\nversion = "1.0.0"\ndependencies = ${JSON.stringify(names)}\n`,
  )
  await fs.writeFile(
    path.join(repo, 'uv.lock'),
    names.map((n) => `[[package]]\nname = "${n}"\nversion = "1.0.0"\n`).join('\n'),
  )
  await saveAccounts([])
})

afterEach(async () => {
  globalThis.fetch = origFetch
  for (const key of ['REPODECK_CACHE_DIR', 'REPODECK_ROOT']) {
    if (origEnv[key] === undefined) delete process.env[key]
    else process.env[key] = origEnv[key]
  }
  await fs.rm(tmp, { recursive: true, force: true })
})

function mockRegistry(answers: Record<string, () => Response>) {
  globalThis.fetch = (async (input: string | URL | Request) => {
    const name = /pypi\/([^/]+)\/json$/.exec(String(input))?.[1] ?? ''
    return answers[name]!()
  }) as typeof fetch
}

const release = (version: string) => () => Response.json({ info: { version } })
const notFound = () => new Response('', { status: 404 })
const offline = () => {
  throw new Error('network down')
}

test('a failed registry lookup is reported, not shown as up to date', async () => {
  mockRegistry({
    old: release('2.0.0'),
    flaky: () => new Response('', { status: 503 }),
    offline,
    private: notFound,
  })

  const summary = Object.values((await collectOutdatedDepsSnapshot({ force: true })).byRepo)[0]!
  expect(summary.outdated.map((d) => d.name)).toEqual(['old'])
  expect(summary.unchecked.map((d) => [d.name, d.error])).toEqual([
    ['flaky', 'HTTP 503'],
    ['offline', 'network down'],
  ])

  const res = (await handleMcpJsonRpc({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'repodeck_outdated_deps', arguments: {} },
  })) as any
  expect(JSON.parse(res.result.content[0].text).uncheckedCount).toBe(2)
})

test('a cached version still finds outdated deps, but cannot vouch for "up to date"', async () => {
  mockRegistry({
    old: release('2.0.0'),
    flaky: release('1.0.0'),
    offline: release('1.0.0'),
    private: notFound,
  })
  const first = Object.values((await collectOutdatedDepsSnapshot({ force: true })).byRepo)[0]!
  expect(first.unchecked).toEqual([])

  mockRegistry({ old: offline, flaky: offline, offline: release('1.0.0'), private: notFound })
  const second = Object.values((await collectOutdatedDepsSnapshot({ force: true })).byRepo)[0]!
  expect(second.outdated.map((d) => d.name)).toEqual(['old'])
  expect(second.unchecked.map((d) => d.name)).toEqual(['flaky'])
})
