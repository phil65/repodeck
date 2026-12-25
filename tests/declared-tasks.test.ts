import { afterEach, beforeEach, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { TaskRunRecord } from '../src/lib/manifest-schema'
import { newerTaskRun } from '../src/lib/utils'
import { saveAccounts } from '../src/server/accounts'
import { tailOf } from '../src/server/command-output'
import { runShell } from '../src/server/evals/check'
import { executeDeclaredTask } from '../src/server/watchers'

const KEYS = ['REPODECK_CACHE_DIR', 'REPODECK_ROOT', 'REPODECK_MIRROR', 'PATH']
const origEnv = KEYS.map((key) => [key, process.env[key]] as const)
let tmp = ''
let repo = ''

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'repodeck-tasks-'))
  process.env.REPODECK_CACHE_DIR = path.join(tmp, 'cache')
  process.env.REPODECK_ROOT = path.join(tmp, 'ws')
  delete process.env.REPODECK_MIRROR
  repo = path.join(tmp, 'ws', 'app')
  await fs.mkdir(repo, { recursive: true })
  execFileSync('git', ['init', '-q'], { cwd: repo })
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/app.git'], { cwd: repo })
  await saveAccounts([])
})

afterEach(async () => {
  for (const [key, value] of origEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  await fs.rm(tmp, { recursive: true, force: true })
})

/** Declares a task `t` with this command. */
const declare = (cmd: string, timeout = 20) =>
  fs.writeFile(
    path.join(repo, '.repodeck.toml'),
    `[[tasks]]\nid = "t"\nname = "T"\ntimeout = ${timeout}\ncmd = '''${cmd}'''\n`,
  )

const run = () => executeDeclaredTask({ repoKey: 'acme/app', taskId: 't' })

async function fileContent(name: string): Promise<string> {
  for (;;) {
    const text = await fs.readFile(path.join(repo, name), 'utf8').catch(() => '')
    if (text) return text
    await Bun.sleep(10)
  }
}

test('a task that is running is not started a second time', async () => {
  await declare('echo x > started; while [ ! -e go ]; do sleep 0.05; done; echo done')
  const first = run()
  await fileContent('started')
  await expect(run()).rejects.toThrow('Task "t" is already running in acme/app')
  await fs.writeFile(path.join(repo, 'go'), '')
  expect(await first).toMatchObject({ ok: true, output: 'done' })
  expect(await run()).toMatchObject({ ok: true })
})

test('the later result of a task counts', () => {
  const result = (ranAt: string): TaskRunRecord => ({
    repoKey: 'acme/app',
    taskId: 't',
    ranAt,
    ok: true,
    exitCode: 0,
    durationMs: 1,
    output: '',
  })
  const [older, newer] = [result('2026-01-01T10:00:00.000Z'), result('2026-01-01T11:00:00.000Z')]
  expect(newerTaskRun(older, newer)).toBe(newer)
  expect(newerTaskRun(newer, older)).toBe(newer)
  expect(newerTaskRun(undefined, older)).toBe(older)
  expect(newerTaskRun(undefined, null)).toBeNull()
})

/** A command that leaves a process behind which has its output open for longer than any time limit here. */
const LEAVES_PROCESS = 'sleep 300 & echo $! > pid; echo done'

const endLeftover = async (dir: string) => process.kill(Number(await fs.readFile(path.join(dir, 'pid'), 'utf8')))

test('a task ends with its command, also when it leaves a process behind', async () => {
  await declare(LEAVES_PROCESS)
  const result = await run()
  await endLeftover(repo)
  expect(result).toMatchObject({ ok: true, exitCode: 0, output: 'done' })
})

test('a check of the evals ends with its command, also when it leaves a process behind', async () => {
  const result = await runShell(LEAVES_PROCESS, { cwd: tmp, env: {}, timeoutS: 20 })
  await endLeftover(tmp).catch(() => {})
  expect(result).toMatchObject({ code: 0, stdout: 'done\n', timedOut: false })
})

test('long output keeps its end and says how much is missing', async () => {
  await declare('yes | head -c 5000000; echo; echo "3 tests failed"')
  const { output } = await run()
  // `yes` prints two characters per line, 8,000 characters are kept
  expect(output.split('\n')[0]).toBe('[... 4,992,016 characters of output left out]')
  expect(output.endsWith('y\n\n3 tests failed')).toBe(true)

  expect(tailOf('short\n', 10)).toBe('short')
  expect(tailOf('0123456789abc', 10)).toBe('[... 3 characters of output left out]\n3456789abc')
})
