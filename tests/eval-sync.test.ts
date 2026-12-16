import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { stringify } from 'yaml'
import { experimentOverview } from '../src/lib/eval-overview'
import { redactCommandLine, syncFolderName, syncRunPath } from '../src/lib/eval-sync'
import { saveAccounts } from '../src/server/accounts'
import { getEvalExperimentResults } from '../src/server/eval-results'
import { getSyncedArtifact, getSyncedResults, getSyncedRunDetail, listSyncedExperiments } from '../src/server/eval-synced'
import { planExperiment } from '../src/server/evals/plan'
import { runExperiment } from '../src/server/evals/run'
import { rsyncArgs, summarizeRsync, syncExperiments } from '../src/server/evals/sync'
import { invalidateRepoPathIndex } from '../src/server/workspaces'

const FIXTURES = path.join(import.meta.dir, 'fixtures')
const SERVER = { command: process.execPath, args: [path.join(FIXTURES, 'fake-mcp-server.mjs'), '9.9'] }
const CHECK = { type: 'run_command', command: 'test -s "$EVAL_WORKDIR/answer.txt"', description: 'wrote it' }
const AGENT = { type: 'acp', command: process.execPath, args: [path.join(FIXTURES, 'fake-acp-agent.mjs'), '--api-key', 'sk-123'] }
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
    stringify({ experiment_id: 'e', server_name: 'fake', tasks: ['t'], servers: [{ id: 'v1', ...SERVER }], variants: [{ variant_id: 'a', agent: AGENT }] }),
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
    const snapshot = await fs.readFile(path.join(target, 'acme_app', 'exp.yaml', 'snapshot.json'), 'utf8')
    expect(snapshot).not.toContain('sk-123')
    expect(snapshot).toContain('--api-key ***')

    // A second sync sends only the snapshot (its time changed)
    lines.length = 0
    await syncExperiments([], { target, onLine: (l) => lines.push(l) })
    expect(lines.some((l) => l.includes('acme_app/exp.yaml: sent 1 files'))).toBe(true)

    // The server reads it
    process.env.REPODECK_MIRROR = '1'
    process.env.REPODECK_EVALS_DIR = target
    const [ref] = await listSyncedExperiments()
    expect(ref).toMatchObject({ repoKey: 'acme/app', file: 'evals/exp.yaml', experimentId: 'e' })
    expect(ref!.syncedAt).toBeString()
    const remote = await getSyncedResults('acme/app', 'evals/exp.yaml')
    expect(remote.runs).toEqual(local.runs)
    expect(experimentOverview(remote).rows).toEqual(experimentOverview(local).rows)
    expect(remote.variants[0]!.label).toContain('--api-key ***')

    const detail = await getSyncedRunDetail('acme/app', 'evals/exp.yaml', key)
    expect(detail.digest.status).toBe('passed')
    expect(detail.run?.tool_calls.length).toBeGreaterThan(0)
    expect(detail.prompts).toEqual(['one'])

    expect(await getSyncedArtifact('acme/app', 'evals/exp.yaml', key, 'final.png')).toMatchObject({ type: 'image/png', bytes: 70 })
    for (const name of ['../digest.json', 'run.json', '..', 'a/b.png']) {
      expect(await getSyncedArtifact('acme/app', 'evals/exp.yaml', key, name)).toBeNull()
    }
    await expect(getSyncedRunDetail('acme/app', 'evals/exp.yaml', { ...key, repeat: 2 })).rejects.toThrow('No such run')
    await expect(getSyncedRunDetail('acme/app', 'evals/../exp.yaml', key)).rejects.toThrow('not been synced')
    await expect(getSyncedRunDetail('acme/app', 'evals/exp.yaml', { ...key, taskId: '..' })).rejects.toThrow('No such run')
  })

  test('a dry run sends nothing; a file outside the workspace is refused', async () => {
    const { code } = await syncExperiments([path.join(evals, 'exp.yaml')], { target, dryRun: true })
    expect(code).toBe(0)
    expect(await fs.stat(path.join(target, 'acme_app')).catch(() => null)).toBeNull()
    await expect(syncExperiments([path.join(root, 'elsewhere.yaml')], { target })).rejects.toThrow('not in a repo of the workspace')
    await expect(syncExperiments([path.join(evals, 't', 'task.yaml')], { target })).rejects.toThrow('not an experiment file')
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
    expect(redactCommandLine('agentpool serve-acp ./a.yaml --token=abc --agent x --api-key k', '/home/me')).toBe(
      'agentpool serve-acp ./a.yaml --token=*** --agent x --api-key ***',
    )
    expect(redactCommandLine('bun /home/me/a.ts', '/home/me')).toBe('bun ~/a.ts')
  })

  test('rsync arguments and its summary', () => {
    expect(() => rsyncArgs('/s', '-e evil')).toThrow('not a sync target')
    const partial = rsyncArgs('/s', 'host:/x', { folders: ['r/e.yaml'], dryRun: true })
    expect(partial.slice(-3)).toEqual(['--relative', '/s/./r/e.yaml', 'host:/x/'])
    expect(partial).toContain('--dry-run')
    const { folders, other } = summarizeRsync(['cd+++++++++ 40 r/e.yaml/', '>f+++++++++ 100 r/e.yaml/snapshot.json', '*deleting   0 r/e.yaml/runs/x', 'rsync: oops'])
    expect(folders.get('r/e.yaml')).toEqual({ sent: 1, bytes: 100, deleted: 1 })
    expect(other).toEqual(['rsync: oops'])
  })
})
