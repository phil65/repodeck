import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { stringify } from 'yaml'
import { artifactCaption, artifactType, isArtifactName } from '../src/lib/eval-artifacts'
import { evalTaskSchema } from '../src/lib/eval-schema'
import { saveAccounts } from '../src/server/accounts'
import { getEvalArtifact } from '../src/server/eval-results'
import { compactRun, readDigest } from '../src/server/evals/digest'
import { planExperiment } from '../src/server/evals/plan'
import { describeArtifacts, makeArtifacts } from '../src/server/evals/post-run'
import { artifactSelection, readRun, runExperiment } from '../src/server/evals/run'
import { invalidateRepoPathIndex } from '../src/server/workspaces'

const FIXTURES = path.join(import.meta.dir, 'fixtures')
const SERVER = { command: process.execPath, args: [path.join(FIXTURES, 'fake-mcp-server.mjs'), '9.9'] }
const CHECK = { type: 'run_command', command: 'test -s "$EVAL_WORKDIR/answer.txt"', description: 'wrote it' }
const AGENT = { type: 'acp', command: process.execPath, args: [path.join(FIXTURES, 'fake-acp-agent.mjs')] }
/** A 1x1 PNG */
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
/** Writes the PNG and what it was given, in the task folder */
const MAKE = `import fs from 'node:fs'
const { EVAL_RUN, EVAL_WORKDIR, EVAL_ARTIFACTS } = process.env
fs.writeFileSync(EVAL_ARTIFACTS + '/final.png', Buffer.from('${PNG}', 'base64'))
fs.writeFileSync(EVAL_ARTIFACTS + '/env.json', JSON.stringify({ cwd: process.cwd(), EVAL_RUN, EVAL_WORKDIR, run: fs.existsSync(EVAL_RUN), answer: fs.existsSync(EVAL_WORKDIR + '/answer.txt') }))
`
const MAKE_HOOK = { command: `${process.execPath} make.mjs`, description: 'picture' }

const KEYS = ['REPODECK_CACHE_DIR', 'REPODECK_ROOT'] as const
const saved = KEYS.map((k) => [k, process.env[k]] as const)
let root: string
let dir: string
let file: string

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'evals-post-run-'))
  dir = path.join(root, 'ws', 'app', 'evals')
  await fs.mkdir(path.join(dir, 't'), { recursive: true })
  await fs.writeFile(path.join(dir, 't', 'make.mjs'), MAKE)
  file = path.join(dir, 'exp.yaml')
})
afterEach(async () => {
  for (const [k, v] of saved) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  invalidateRepoPathIndex()
  await fs.rm(root, { recursive: true, force: true })
})

async function write(task: Record<string, unknown>) {
  await fs.writeFile(
    path.join(dir, 't', 'task.yaml'),
    stringify({ task_id: 't', description: 'd', initial_prompt: 'one', success_criteria: [CHECK], ...task }),
  )
  await fs.writeFile(
    file,
    stringify({
      experiment_id: 'e',
      server_name: 'fake',
      tasks: ['t'],
      servers: [{ id: 'v1', ...SERVER }],
      variants: [{ variant_id: 'a', agent: AGENT }],
    }),
  )
}

const runDir = () => path.join(dir, 'results/e/t/v1/a/1')

async function run(options: { regrade?: boolean } = {}) {
  const outcomes: { artifacts: string[]; error: string | null }[] = []
  await runExperiment(await planExperiment(file), {
    ...options,
    onArtifacts: (_p, o) => outcomes.push({ artifacts: o.artifacts.map((a) => a.name), error: o.error }),
  })
  return outcomes
}

describe('post_run', () => {
  test('is optional, with a default timeout', () => {
    const base = { task_id: 't', description: 'd', initial_prompt: 'x', success_criteria: [CHECK] }
    expect(evalTaskSchema.parse(base).post_run).toEqual([])
    expect(evalTaskSchema.parse({ ...base, post_run: [{ command: 'x', description: 'y' }] }).post_run[0]!.timeout).toBe(
      300,
    )
    expect(() => evalTaskSchema.parse({ ...base, post_run: [{ command: 'x' }] })).toThrow()
  })

  test('makes artifacts after grading, in the task folder, with the run and its folder', async () => {
    await write({ post_run: [MAKE_HOOK] })
    expect(await run()).toEqual([{ artifacts: ['env.json', 'final.png'], error: null }])
    const env = JSON.parse(await fs.readFile(path.join(runDir(), 'artifacts', 'env.json'), 'utf8'))
    expect(env).toMatchObject({
      cwd: await fs.realpath(path.join(dir, 't')),
      EVAL_RUN: path.join(runDir(), 'run.json'),
      EVAL_WORKDIR: path.join(runDir(), 'work'),
      run: true,
      answer: true,
    })
    const digest = await readDigest(runDir())
    expect(digest?.status).toBe('passed')
    expect(digest?.artifacts).toEqual([
      { name: 'env.json', bytes: expect.any(Number), type: 'application/octet-stream' },
      { name: 'final.png', bytes: Buffer.from(PNG, 'base64').length, type: 'image/png' },
    ])
    expect(digest?.artifacts_error).toBeUndefined()
  })

  test('a failure or timeout keeps what was made and never changes the verdict', async () => {
    await write({
      post_run: [
        { command: 'echo partial > "$EVAL_ARTIFACTS/half.webm"; echo broke >&2; exit 3', description: 'video' },
        { command: 'sleep 5', description: 'slow', timeout: 0.3 },
        MAKE_HOOK,
      ],
    })
    const [outcome] = await run()
    expect(outcome!.artifacts).toEqual(['env.json', 'final.png', 'half.webm'])
    expect(outcome!.error).toContain('post_run "video" ended with exit code 3\nbroke')
    expect(outcome!.error).toContain('post_run "slow" took longer than 0.3 s')
    const digest = await readDigest(runDir())
    expect(digest).toMatchObject({ status: 'passed', checks: { passed: 1, total: 1 } })
    expect(digest?.artifacts_error).toContain('exit code 3')
    expect((await readRun(runDir()))?.status).toBe('passed')
    // Grading again keeps the error and the artifacts, and doesn't run post_run (it has artifacts)
    expect(await run({ regrade: true })).toEqual([])
    expect((await readDigest(runDir()))?.artifacts_error).toContain('exit code 3')
    expect((await readDigest(runDir()))?.artifacts?.length).toBe(3)
  })

  test('an interrupt keeps nothing, so the run is picked up again', async () => {
    await write({})
    await run()
    await write({ post_run: [MAKE_HOOK, { command: 'sleep 5', description: 'slow' }] })
    const planned = (await planExperiment(file)).runs[0]!
    const stop = new AbortController()
    setTimeout(() => stop.abort(), 1000)
    expect(await makeArtifacts(planned, stop.signal)).toEqual({ artifacts: [], error: 'stopped: no artifacts kept' })
    const digest = await readDigest(runDir())
    expect([digest?.artifacts, digest?.artifacts_error]).toEqual([undefined, undefined])
    expect((await artifactSelection(await planExperiment(file))).todo.length).toBe(1)
  })

  test('a lot of output is no problem', async () => {
    await write({})
    await run()
    await write({ post_run: [{ command: 'head -c 30000000 /dev/zero | tr "\\0" x; exit 1', description: 'chatty' }] })
    const outcome = await makeArtifacts((await planExperiment(file)).runs[0]!)
    expect(outcome?.error).toStartWith('post_run "chatty" ended with exit code 1\nxxx')
    expect(outcome!.error!.length).toBeLessThan(700)
  })

  test('is not part of the run or check hash', async () => {
    await write({})
    const before = (await planExperiment(file)).runs[0]!
    await write({ post_run: [MAKE_HOOK] })
    const after = (await planExperiment(file)).runs[0]!
    expect([after.runHash, after.task.checkHash]).toEqual([before.runHash, before.task.checkHash])
  })

  test('a run graded again gets artifacts only when it has none', async () => {
    await write({})
    await run()
    expect((await readDigest(runDir()))?.artifacts).toBeUndefined()
    await write({ post_run: [MAKE_HOOK] })
    expect((await run({ regrade: true })).map((o) => o.artifacts)).toEqual([['env.json', 'final.png']])
    expect(await run({ regrade: true })).toEqual([])
  })

  test('summary: sizes and a warning over 2 MB', () => {
    const big = { artifacts: [{ name: 'a.webp', bytes: 2_500_000, type: 'image/webp' }], error: null }
    expect(describeArtifacts(big)).toEqual(['  artifacts: a.webp 2.5 MB', expect.stringContaining('warning: 2.5 MB')])
    expect(describeArtifacts({ artifacts: [], error: 'post_run "x" ended with exit code 1' })).toEqual([
      '  artifacts: none made',
      '    post_run "x" ended with exit code 1',
    ])
  })
})

describe('eval artifacts', () => {
  test('selects graded runs without artifacts, skips compacted ones, --force takes all', async () => {
    await write({})
    await run()
    await write({ post_run: [MAKE_HOOK] })
    let plan = await planExperiment(file)
    let sel = await artifactSelection(plan)
    expect([sel.todo.length, sel.done, sel.compacted]).toEqual([1, 0, 0])
    expect(await makeArtifacts(sel.todo[0]!)).toMatchObject({ error: null })
    sel = await artifactSelection(plan)
    expect([sel.todo.length, sel.done]).toEqual([0, 1])
    expect((await artifactSelection(plan, { force: true })).todo.length).toBe(1)
    await expect(artifactSelection(plan, { taskId: 'nope' })).rejects.toThrow('no task "nope"')

    // Compaction keeps artifacts/ and the digest's list; the run is skipped from now on
    await compactRun(runDir())
    expect(await fs.readdir(path.join(runDir(), 'artifacts'))).toContain('final.png')
    expect((await readDigest(runDir()))?.artifacts?.map((a) => a.name)).toEqual(['env.json', 'final.png'])
    plan = await planExperiment(file)
    sel = await artifactSelection(plan, { force: true })
    expect([sel.todo.length, sel.compacted]).toEqual([0, 1])
  })

  test('tasks without post_run are named', async () => {
    await write({})
    await run()
    expect((await artifactSelection(await planExperiment(file))).withoutHooks).toEqual(['t'])
  })
})

describe('serving an artifact', () => {
  test('only names its digest lists, as plain files of its folder', async () => {
    await write({ post_run: [MAKE_HOOK] })
    await run()
    process.env.REPODECK_CACHE_DIR = path.join(root, 'cache')
    process.env.REPODECK_ROOT = path.join(root, 'ws')
    const repo = path.join(root, 'ws', 'app')
    execFileSync('git', ['init', '-q'], { cwd: repo })
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/app.git'], { cwd: repo })
    await saveAccounts([])
    invalidateRepoPathIndex()
    const key = { taskId: 't', serverId: 'v1', variantId: 'a', repeat: 1 }
    const get = (name: string, k = key) => getEvalArtifact('acme/app', 'evals/exp.yaml', k, name)

    expect(await get('final.png')).toEqual({
      path: path.join(runDir(), 'artifacts', 'final.png'),
      type: 'image/png',
      bytes: 70,
    })
    // A secret beside it, a link to it, paths: none of them
    await fs.writeFile(path.join(runDir(), 'artifacts', 'secret.png'), 'x')
    await fs.symlink('/etc/hostname', path.join(runDir(), 'artifacts', 'link.png'))
    for (const name of ['secret.png', 'link.png', '../run.json', '..', 'a/b.png', '/etc/hostname', '.hidden']) {
      expect(await get(name)).toBeNull()
    }
    // Made again: a fresh folder, what was left in it is gone
    await makeArtifacts((await planExperiment(file)).runs[0]!)
    expect((await fs.readdir(path.join(runDir(), 'artifacts'))).sort()).toEqual(['env.json', 'final.png'])
    expect(await get('secret.png')).toBeNull()
    // A link as the folder itself (to a folder elsewhere with a listed name): nothing is listed or served
    const elsewhere = path.join(root, 'elsewhere')
    await fs.mkdir(elsewhere)
    await fs.writeFile(path.join(elsewhere, 'final.png'), 'not from the run')
    await fs.rename(path.join(runDir(), 'artifacts'), path.join(root, 'moved'))
    await fs.symlink(elsewhere, path.join(runDir(), 'artifacts'))
    expect(await get('final.png')).toBeNull()
    const { listArtifacts } = await import('../src/server/evals/digest')
    expect(await listArtifacts(runDir())).toBeNull()
    // Making them again replaces the link with a folder, and doesn't touch what it pointed to
    await makeArtifacts((await planExperiment(file)).runs[0]!)
    expect((await fs.lstat(path.join(runDir(), 'artifacts'))).isDirectory()).toBe(true)
    expect(await fs.readFile(path.join(elsewhere, 'final.png'), 'utf8')).toBe('not from the run')
    await expect(get('final.png', { ...key, repeat: 2 })).rejects.toThrow('No such run')
    await expect(getEvalArtifact('acme/app', '../exp.yaml', key, 'final.png')).rejects.toThrow('no experiment')
  })

  test('names and types', () => {
    expect(['a.png', 'Build 2.webp', 'x.tar.gz'].every(isArtifactName)).toBe(true)
    expect(['', '.x', 'a/b', 'a\\b', '..', 'a..b', 'x\u0000'].some(isArtifactName)).toBe(false)
    expect([artifactType('A.WEBP'), artifactType('v.mp4'), artifactType('m.svg'), artifactType('x.html')]).toEqual([
      'image/webp',
      'video/mp4',
      'image/svg+xml',
      'application/octet-stream',
    ])
    // Only the list's own keys: no `constructor` or `__proto__` from Object.prototype
    expect([artifactType('a.constructor'), artifactType('a.toString'), artifactType('a.__proto__')]).toEqual([
      'application/octet-stream',
      'application/octet-stream',
      'application/octet-stream',
    ])
    expect(artifactCaption('final_part-2.png')).toBe('final part 2')
  })
})
