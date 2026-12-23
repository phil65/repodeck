import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { stringify } from 'yaml'
import { experimentOverview, overviewCell } from '../src/lib/eval-overview'
import type { EvalRunSummary } from '../src/lib/eval-results-types'
import {
  isSyncTarget,
  scrubText,
  syncAgentLabel,
  syncFolderName,
  syncJudgeLabel,
  syncRunPath,
} from '../src/lib/eval-sync'
import { saveAccounts } from '../src/server/accounts'
import { getEvalExperimentResults } from '../src/server/eval-results'
import * as editor from '../src/server/eval-editor'
import {
  getSyncedArtifact,
  getSyncedOverview,
  getSyncedResults,
  getSyncedRunDetail,
  listSyncedExperiments,
} from '../src/server/eval-synced'
import { planExperiment } from '../src/server/evals/plan'
import { runExperiment } from '../src/server/evals/run'
import { rsyncArgs, stagingDir, summarizeRsync, syncExperiments } from '../src/server/evals/sync'
import { invalidateRepoPathIndex } from '../src/server/workspaces'

const FIXTURES = path.join(import.meta.dir, 'fixtures')
const SERVER = { command: process.execPath, args: [path.join(FIXTURES, 'fake-mcp-server.mjs'), '9.9'] }
const CHECK = { type: 'run_command', command: 'test -s "$EVAL_WORKDIR/answer.txt"', description: 'wrote it' }
const AGENT = {
  type: 'acp',
  command: process.execPath,
  args: [path.join(FIXTURES, 'fake-acp-agent.mjs'), '--api-key', 'sk-123'],
}
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
const MAKE = `import fs from 'node:fs'
fs.writeFileSync(process.env.EVAL_ARTIFACTS + '/final.png', Buffer.from('${PNG}', 'base64'))
`

const KEYS = ['REPODECK_CACHE_DIR', 'REPODECK_ROOT', 'REPODECK_MIRROR', 'REPODECK_EVALS_DIR'] as const
const saved = KEYS.map((k) => [k, process.env[k]] as const)
let root: string
let evals: string
let target: string

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'evals-sync-'))
  const repo = path.join(root, 'ws', 'app')
  evals = path.join(repo, 'evals')
  target = path.join(root, 'server-evals')
  await fs.mkdir(path.join(evals, 't'), { recursive: true })
  await fs.writeFile(path.join(evals, 't', 'make.mjs'), MAKE)
  await fs.writeFile(
    path.join(evals, 't', 'task.yaml'),
    stringify({
      task_id: 't',
      description: 'd',
      initial_prompt: 'one',
      success_criteria: [CHECK],
      post_run: [{ command: `${process.execPath} make.mjs`, description: 'picture' }],
    }),
  )
  await fs.writeFile(
    path.join(evals, 'exp.yaml'),
    stringify({
      experiment_id: 'e',
      server_name: 'fake',
      tasks: ['t'],
      servers: [{ id: 'v1', ...SERVER }],
      variants: [{ variant_id: 'a', agent: AGENT }],
    }),
  )
  execFileSync('git', ['init', '-q'], { cwd: repo })
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/app.git'], { cwd: repo })
  process.env.REPODECK_CACHE_DIR = path.join(root, 'cache')
  process.env.REPODECK_ROOT = path.join(root, 'ws')
  delete process.env.REPODECK_MIRROR
  await saveAccounts([])
  invalidateRepoPathIndex()
})
afterEach(async () => {
  for (const [k, v] of saved) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  invalidateRepoPathIndex()
  await fs.rm(root, { recursive: true, force: true })
})

const key = { taskId: 't', serverId: 'v1', variantId: 'a', repeat: 1 }
const runFolder = (base: string) => path.join(base, 'acme_app', 'exp.yaml', 'runs', 't', 'v1', 'a', '1')

describe('eval sync', () => {
  test('sends what the read-only tab needs, and the server shows what the laptop does', async () => {
    await runExperiment(await planExperiment(path.join(evals, 'exp.yaml')))
    const local = await getEvalExperimentResults('acme/app', 'evals/exp.yaml')

    const lines: string[] = []
    const first = await syncExperiments([], { target, onLine: (l) => lines.push(l) })
    expect(first.code).toBe(0)
    expect(first.staged.map((s) => [s.experimentId, s.runs, s.artifacts])).toEqual([['e', 1, 1]])
    expect(lines.some((l) => l.includes('acme_app/exp.yaml: sent 4 files'))).toBe(true)
    // Digest, run file without the local work folder, the artifact: no log, no work folder
    expect((await fs.readdir(runFolder(target))).sort()).toEqual(['artifacts', 'digest.json', 'run.json'])
    const run = JSON.parse(await fs.readFile(path.join(runFolder(target), 'run.json'), 'utf8'))
    expect(run.work_dir).toBeUndefined()
    // No command lines: the agent by its command's name, no arguments; no home folder
    const snapshot = await fs.readFile(path.join(target, 'acme_app', 'exp.yaml', 'snapshot.json'), 'utf8')
    expect(snapshot).not.toContain('sk-123')
    expect(snapshot).not.toContain('--api-key')
    expect(snapshot).not.toContain('fake-acp-agent')

    // A second sync sends only the snapshot (its time changed)
    lines.length = 0
    await syncExperiments([], { target, onLine: (l) => lines.push(l) })
    expect(lines.filter((l) => l.includes('acme_app/exp.yaml: sent'))).toEqual([
      expect.stringContaining('sent 1 files'),
    ])

    // The server reads it
    process.env.REPODECK_MIRROR = '1'
    process.env.REPODECK_EVALS_DIR = target
    const [ref] = await listSyncedExperiments()
    expect(ref).toMatchObject({ repoKey: 'acme/app', file: 'evals/exp.yaml', experimentId: 'e' })
    expect(ref!.syncedAt).toBeString()
    const remote = await getSyncedResults('acme/app', 'evals/exp.yaml')
    expect(remote.runs).toEqual(local.runs)
    expect(experimentOverview(remote).rows).toEqual(experimentOverview(local).rows)
    expect(remote.variants[0]!.label).toBe(path.basename(process.execPath))

    const detail = await getSyncedRunDetail('acme/app', 'evals/exp.yaml', key)
    expect(detail.digest.status).toBe('passed')
    expect(detail.run?.tool_calls.length).toBeGreaterThan(0)
    expect(detail.prompts).toEqual(['one'])

    expect(await getSyncedArtifact('acme/app', 'evals/exp.yaml', key, 'final.png')).toMatchObject({
      type: 'image/png',
      bytes: 70,
    })
    for (const name of ['../digest.json', 'run.json', '..', 'a/b.png']) {
      expect(await getSyncedArtifact('acme/app', 'evals/exp.yaml', key, name)).toBeNull()
    }
    await expect(getSyncedRunDetail('acme/app', 'evals/exp.yaml', { ...key, repeat: 2 })).rejects.toThrow('No such run')
    await expect(getSyncedRunDetail('acme/app', 'evals/../exp.yaml', key)).rejects.toThrow('not been synced')
    await expect(getSyncedRunDetail('acme/app', 'evals/exp.yaml', { ...key, taskId: '..' })).rejects.toThrow(
      'No such run',
    )
  })

  test('a dry run sends nothing; a file outside the workspace is refused', async () => {
    const { code } = await syncExperiments([path.join(evals, 'exp.yaml')], { target, dryRun: true })
    expect(code).toBe(0)
    expect(await fs.stat(path.join(target, 'acme_app')).catch(() => null)).toBeNull()
    await expect(syncExperiments([path.join(root, 'elsewhere.yaml')], { target })).rejects.toThrow(
      'not in a repo of the workspace',
    )
    await expect(syncExperiments([path.join(evals, 't', 'task.yaml')], { target })).rejects.toThrow(
      'not an experiment file',
    )
  })

  test('a full sync keeps an experiment it cannot read, and refuses to run with none found', async () => {
    await syncExperiments([], { target })
    const sent = path.join(target, 'acme_app', 'exp.yaml', 'snapshot.json')
    // A second experiment, so the full sync has something to send
    await fs.writeFile(path.join(evals, 'two.yaml'), await fs.readFile(path.join(evals, 'exp.yaml'), 'utf8'))
    await fs.writeFile(path.join(evals, 'exp.yaml'), 'experiment_id: e\ntasks: [nope\n')
    invalidateRepoPathIndex()
    const lines: string[] = []
    await syncExperiments([], { target, onLine: (l) => lines.push(l) })
    expect(await fs.stat(sent).catch(() => null)).not.toBeNull()
    expect(lines).toContain("kept acme/app evals/exp.yaml: can't be read now")
    // Its file deleted: then it goes
    await fs.rm(path.join(evals, 'exp.yaml'))
    await syncExperiments([], { target })
    expect(await fs.stat(sent).catch(() => null)).toBeNull()
    // No repos found (a wrong REPODECK_ROOT): nothing is sent, nothing deleted
    process.env.REPODECK_ROOT = path.join(root, 'empty')
    await fs.mkdir(process.env.REPODECK_ROOT)
    invalidateRepoPathIndex()
    await expect(syncExperiments([], { target })).rejects.toThrow('found no experiment')
    expect(await fs.stat(path.join(target, 'acme_app', 'two.yaml', 'snapshot.json')).catch(() => null)).not.toBeNull()
  })

  test('one sync at a time; a lock of a process that is gone is taken over', async () => {
    const lock = `${stagingDir()}.lock`
    await fs.mkdir(path.dirname(lock), { recursive: true })
    await fs.writeFile(lock, String(process.pid))
    await expect(syncExperiments([], { target })).rejects.toThrow('another eval sync is running')
    await fs.writeFile(lock, '2147483646')
    expect((await syncExperiments([], { target })).code).toBe(0)
    expect(await fs.stat(lock).catch(() => null)).toBeNull()
  })

  test('--digests-only sends no run files', async () => {
    await runExperiment(await planExperiment(path.join(evals, 'exp.yaml')))
    await syncExperiments([], { target, digestsOnly: true })
    expect((await fs.readdir(runFolder(target))).sort()).toEqual(['artifacts', 'digest.json'])
  })

  test('the server: a snapshot of another shape is left out, the others show', async () => {
    await syncExperiments([], { target })
    await fs.mkdir(path.join(target, 'acme_old', 'x.yaml'), { recursive: true })
    await fs.writeFile(
      path.join(target, 'acme_old', 'x.yaml', 'snapshot.json'),
      JSON.stringify({
        format: 1,
        syncedAt: 'x',
        repoKey: 'acme/old',
        file: 'evals/x.yaml',
        results: { runs: [], servers: [] },
        prompts: {},
        judging: {},
      }),
    )
    process.env.REPODECK_MIRROR = '1'
    process.env.REPODECK_EVALS_DIR = target
    expect((await listSyncedExperiments()).map((r) => r.repoKey)).toEqual(['acme/app'])
    expect((await getSyncedOverview()).map((e) => [e.ref.repoKey, e.problem])).toEqual([['acme/app', null]])
  })

  test('the server refuses editing, running, judging and starting servers', async () => {
    process.env.REPODECK_MIRROR = '1'
    const refused = 'local RepoDeck only'
    await expect(editor.listEvalRepos()).rejects.toThrow(refused)
    await expect(editor.getEvalEditorData('acme/app', 'evals/exp.yaml')).rejects.toThrow(refused)
    await expect(editor.saveEvalExperiment('acme/app', {}, null)).rejects.toThrow(refused)
    await expect(editor.getEvalServerTexts('acme/app', 'evals/exp.yaml', 'v1')).rejects.toThrow(refused)
    await expect(editor.saveEvalOverrides('acme/app', 'evals/exp.yaml', 'v1', {})).rejects.toThrow(refused)
    await expect(editor.startEvalJob('acme/app', 'evals/exp.yaml')).rejects.toThrow(refused)
    expect(() => editor.getEvalJobStatus('acme/app', 'evals/exp.yaml')).toThrow(refused)
    expect(() => editor.stopEvalJob('acme/app', 'evals/exp.yaml')).toThrow(refused)
  })

  test('a full sync removes experiments gone here; a partial one leaves the others', async () => {
    await syncExperiments([], { target })
    // Another experiment on the server, not in the staging folder
    await fs.mkdir(path.join(target, 'acme_other', 'x.yaml'), { recursive: true })
    await syncExperiments([path.join(evals, 'exp.yaml')], { target })
    expect(await fs.stat(path.join(target, 'acme_other')).catch(() => null)).not.toBeNull()
    await syncExperiments([], { target })
    expect(await fs.stat(path.join(target, 'acme_other')).catch(() => null)).toBeNull()
  })
})

describe('names', () => {
  test('folders, run paths and labels', () => {
    expect(syncFolderName('phil65/formcad')).toBe('phil65_formcad')
    expect(syncFolderName('../x')).toBe('x')
    expect(syncRunPath(key)).toBe('t/v1/a/1')
    expect(syncRunPath({ ...key, serverId: '..' })).toBeNull()
    expect(syncRunPath({ ...key, repeat: 0 })).toBeNull()
    expect(syncAgentLabel({ type: 'acp', command: '/usr/bin/agentpool', model: 'sonnet' })).toBe('agentpool · sonnet')
    expect(syncAgentLabel({ type: 'claude-code', model: 'haiku' })).toBe('Claude Code · haiku')
    expect(syncJudgeLabel({ name: 'claude-agent-acp', version: '1.0', model: 'haiku' })).toBe(
      'claude-agent-acp 1.0 (haiku)',
    )
    expect(
      scrubText(
        '/home/me/x OPENAI_API_KEY=sk-1 --api-key=sk-2 Authorization: Bearer abc123def456ghi https://u:p@h/x Basic information',
        '/home/me',
      ),
    ).toBe('~/x OPENAI_API_KEY=*** --api-key=*** Authorization: Bearer *** https://***@h/x Basic information')
    // Stays valid JSON: no match takes a quote
    expect(JSON.parse(scrubText(JSON.stringify({ a: 'TOKEN=abc"x', b: '/home/me/y' }), '/home/me'))).toEqual({
      a: 'TOKEN=***"x',
      b: '~/y',
    })
  })

  test('rsync arguments and its summary', () => {
    for (const bad of [
      '-e evil',
      'u@-oProxyCommand=id:/x',
      'host::module',
      'rsync://h/m',
      ' ',
      'relative/dir',
      'h:',
      '',
    ]) {
      expect(isSyncTarget(bad)).toBe(false)
      expect(() => rsyncArgs('/s', bad)).toThrow('not a sync target')
    }
    for (const good of ['phil65-cloud:/opt/repodeck/eval-sync', 'root@h.example:/x', '/tmp/x'])
      expect(isSyncTarget(good)).toBe(true)
    expect(() => rsyncArgs('/s', 'h:/x', { folders: [] })).toThrow('no experiment folder')
    expect(rsyncArgs('/s', 'h:/x')).toContain('-s')
    expect(rsyncArgs('/s', 'h:/x').slice(-3)).toEqual(['--', '/s/', 'h:/x/'])
    const partial = rsyncArgs('/s', 'host:/x', { folders: ['r/e.yaml'], dryRun: true })
    expect(partial.slice(-4)).toEqual(['--relative', '--', '/s/./r/e.yaml', 'host:/x/'])
    expect(partial).toContain('--dry-run')
    const { folders, other } = summarizeRsync([
      'cd+++++++++ 40 r/e.yaml/',
      '>f+++++++++ 100 r/e.yaml/snapshot.json',
      '*deleting   0 r/e.yaml/runs/x',
      'rsync: oops',
    ])
    expect(folders.get('r/e.yaml')).toEqual({ sent: 1, bytes: 100, deleted: 1 })
    expect(other).toEqual(['rsync: oops'])
  })
})

describe('overview', () => {
  test('judge scores count on the graded basis, as the pass rate', () => {
    const run = (state: EvalRunSummary['state'], score: number): EvalRunSummary =>
      ({ state, costUsd: 0.1, judge: { score, rank: 1, of: 2, wins: 1, comparisons: 1, batches: 1 } }) as EvalRunSummary
    const cell = overviewCell([run('passed', 1), run('to-grade', 5)])
    expect([cell.graded, cell.judged, cell.judge]).toEqual([1, 1, 1])
  })
})
