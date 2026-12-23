import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { stringify } from 'yaml'
import { fileTree, flowStats } from '../src/lib/eval-digest'
import { digestMetrics, runMetrics } from '../src/lib/eval-metrics'
import { type EvalRun, evalDigestSchema, evalRunSchema } from '../src/lib/eval-schema'
import { compactRun, describeCall, makeDigest, readDigest, shellFiles, workDirOf } from '../src/server/evals/digest'
import { planExperiment } from '../src/server/evals/plan'
import { compactCandidates, compactRuns, readItems, runExperiment } from '../src/server/evals/run'

const FIXTURES = path.join(import.meta.dir, 'fixtures')
const W = '/tmp/mcp-eval-Xq7Lm2'

async function fixtureRun(): Promise<EvalRun> {
  return evalRunSchema.parse(JSON.parse(await fs.readFile(path.join(FIXTURES, 'eval-run-files.json'), 'utf8')))
}

describe('files of a call', () => {
  test("Claude Code's file tools, relative to the run folder", () => {
    const of = (name: string, input: unknown) => describeCall({ name, input }, W).files
    expect(of('Read', { file_path: `${W}/src/a.ts` })).toEqual([{ path: 'src/a.ts', op: 'read' }])
    expect(of('Edit', { file_path: `${W}/a.ts`, old_string: 'x', new_string: 'y' })).toEqual([
      { path: 'a.ts', op: 'edit' },
    ])
    expect(of('MultiEdit', { file_path: `${W}/a.ts`, edits: [] })).toEqual([{ path: 'a.ts', op: 'edit' }])
    expect(of('Write', { file_path: '/etc/hosts', content: '' })).toEqual([{ path: '/etc/hosts', op: 'write' }])
    expect(of('NotebookEdit', { notebook_path: `${W}/n.ipynb` })).toEqual([{ path: 'n.ipynb', op: 'edit' }])
    expect(of('Grep', { pattern: 'x' })).toEqual([{ path: '.', op: 'search' }])
    expect(of('Glob', { pattern: 'src/**/*.ts', path: W })).toEqual([{ path: 'src', op: 'list' }])
    expect(of('mcp__formcad__build_recipe', { recipe: {} })).toBeUndefined()
    // An MCP server's own grep or shell tool is not the agent's
    expect(describeCall({ name: 'mcp__docs__grep', input: { pattern: 'x' } }, W)).toEqual({ summary: 'pattern: x' })
    expect(describeCall({ name: 'mcp__ci__run_command', input: { command: 'rm -rf x' } }, W).shell).toBeUndefined()
    // In the run folder, however it starts
    expect(of('Read', { file_path: `${W}/..env` })).toEqual([{ path: '..env', op: 'read' }])
    expect(of('Read', { file_path: `${W}/../other/a` })).toEqual([{ path: '/tmp/other/a', op: 'read' }])
  })

  test('another agent: ACP locations by the kind of the call', () => {
    expect(describeCall({ name: 'read_file', input: {}, kind: 'read', locations: [`${W}/a.md`] }, W).files).toEqual([
      { path: 'a.md', op: 'read' },
    ])
  })

  test('shell commands as shlens reads them', () => {
    expect(shellFiles("rg -l foo src | xargs sed -i 's/foo/bar/g'", W)).toEqual({
      summary: 'search for `foo`, replace `foo`',
      files: [
        { path: 'src', op: 'search' },
        { path: 'src', op: 'edit' },
      ],
    })
    expect(shellFiles("cat a.json | jq '.x'", W).files).toEqual([{ path: 'a.json', op: 'read' }])
    expect(shellFiles('rm build/*.log', W).files).toEqual([{ path: 'build/*.log', op: 'delete' }])
    expect(shellFiles('mv a.txt b/c.txt', W).files).toEqual([
      { path: 'a.txt', op: 'delete' },
      { path: 'b/c.txt', op: 'write' },
    ])
    expect(shellFiles("find src -name '*.py' -exec rm {} +", W).files).toEqual([
      { path: 'src', op: 'list' },
      { path: 'src/**/*.py', op: 'delete' },
    ])
    expect(shellFiles('ls', W).files).toEqual([{ path: '.', op: 'list' }])
    const bash = describeCall({ name: 'Bash', input: { command: 'jq . a.json > b.json' } }, W)
    expect(bash).toMatchObject({
      shell: true,
      files: [
        { path: 'a.json', op: 'read' },
        { path: 'b.json', op: 'write' },
      ],
    })
  })

  test('the run folder of an older run comes from its paths', async () => {
    expect(workDirOf(await fixtureRun())).toBe(W)
    expect(workDirOf({ tool_calls: [], work_dir: '/x' })).toBe('/x')
  })
})

describe('a digest', () => {
  test('keeps the flow, the verdict and the cost, not the inputs and outputs', async () => {
    const run = await fixtureRun()
    const d = makeDigest(run)
    expect(evalDigestSchema.parse(d)).toEqual(d)
    expect(d).toMatchObject({ status: 'failed', turns: 2, cost_usd: 0.21, checks: { passed: 1, total: 2 } })
    expect(d.checks.failed).toEqual([
      { name: 'no loadConfig left', detail: 'src/legacy.ts:4 still calls loadConfig second line' },
    ])
    expect(d.steps).toHaveLength(run.tool_calls.length)
    expect(d.steps[15]).toMatchObject({
      tool: 'lint',
      ok: false,
      code: 'LINT_ERROR',
      error: 'src/cli.ts:3 unused import',
    })
    expect(d.steps[10]).toMatchObject({
      tool: 'Bash',
      ok: false,
      shell: true,
      error: 'error: Cannot find module "./lib/old"',
    })
    expect(JSON.stringify(d).length).toBeLessThan(JSON.stringify(run).length / 3)
  })

  test('gives the same metrics as the run file', async () => {
    const run = await fixtureRun()
    expect(digestMetrics(makeDigest(run))).toEqual(runMetrics(run))
  })

  test('small numbers of the flow', async () => {
    const d = makeDigest(await fixtureRun())
    expect(flowStats(d.steps)).toEqual({ files: 11, readBeforeEdit: 5, reReads: 3, failedShell: 1, shell: 6 })
    expect(flowStats([{ ok: true, files: [{ path: 'a', op: 'read' }] }]).readBeforeEdit).toBeNull()
  })

  test('the file tree folds folders with one folder in them', () => {
    const rows = fileTree([
      { files: [{ path: 'src/lib/deep/a.ts', op: 'read' }] },
      {
        files: [
          { path: 'src/lib/deep/b.ts', op: 'edit' },
          { path: '/tmp/x/y.txt', op: 'write' },
        ],
      },
      { files: [{ path: 'src/**/*.py', op: 'delete' }] },
    ])
    expect(rows.map((r) => [r.label, r.depth, r.folder, r.touches])).toEqual([
      ['/tmp/x', 0, true, []],
      ['y.txt', 1, false, [{ step: 1, op: 'write' }]],
      ['src', 0, true, []],
      ['lib/deep', 1, true, []],
      ['a.ts', 2, false, [{ step: 0, op: 'read' }]],
      ['b.ts', 2, false, [{ step: 1, op: 'edit' }]],
      ['**/*.py', 1, false, [{ step: 2, op: 'delete' }]],
    ])
  })
})

describe('on disk', () => {
  let dir: string
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'eval-digest-test-'))
  })
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true })
  })

  test('a run without a digest gets one when read, and a newer run file replaces it', async () => {
    const run = await fixtureRun()
    await fs.writeFile(path.join(dir, 'run.json'), JSON.stringify(run))
    expect((await readDigest(dir))?.status).toBe('failed')
    expect(await fs.readdir(dir)).toContain('digest.json')
    const past = new Date(Date.now() - 60_000)
    await fs.utimes(path.join(dir, 'digest.json'), past, past)
    await fs.writeFile(path.join(dir, 'run.json'), JSON.stringify({ ...run, status: 'passed' }))
    expect((await readDigest(dir))?.status).toBe('passed')
  })

  test('compaction keeps the digest and other folders', async () => {
    await fs.writeFile(path.join(dir, 'run.json'), JSON.stringify(await fixtureRun()))
    await fs.writeFile(path.join(dir, 'log.jsonl'), 'x'.repeat(1000))
    await fs.mkdir(path.join(dir, 'work'))
    await fs.writeFile(path.join(dir, 'work', 'a.txt'), 'y')
    await fs.mkdir(path.join(dir, 'artifacts'))
    const freed = await compactRun(dir)
    expect(freed).toBeGreaterThan(1000)
    expect((await fs.readdir(dir)).sort()).toEqual(['artifacts', 'digest.json'])
    const d = await readDigest(dir)
    expect(d?.compacted_at).toBeString()
    expect(d?.steps).toHaveLength(20)
  })

  test('a digest without its run file counts as compacted', async () => {
    const { compacted_at: _, ...digest } = makeDigest(await fixtureRun())
    await fs.writeFile(path.join(dir, 'digest.json'), JSON.stringify(digest))
    expect((await readDigest(dir))?.compacted_at).toBeString()
  })
})

describe('compacted runs in an experiment', () => {
  let dir: string
  let file: string
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'eval-compact-test-'))
    file = path.join(dir, 'exp.yaml')
    await fs.mkdir(path.join(dir, 't'))
    await fs.writeFile(
      path.join(dir, 't', 'task.yaml'),
      stringify({
        task_id: 't',
        description: 'd',
        initial_prompt: 'one',
        success_criteria: [
          { type: 'run_command', command: 'test -s "$EVAL_WORKDIR/answer.txt"', description: 'wrote it' },
        ],
      }),
    )
    await fs.writeFile(
      file,
      stringify({
        experiment_id: 'e',
        server_name: 'fake',
        tasks: ['t'],
        servers: [{ id: 'v1', command: process.execPath, args: [path.join(FIXTURES, 'fake-mcp-server.mjs'), '9.9'] }],
        variants: [
          {
            variant_id: 'a',
            agent: { type: 'acp', command: process.execPath, args: [path.join(FIXTURES, 'fake-acp-agent.mjs')] },
          },
        ],
      }),
    )
  })
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true })
  })

  test('count as before, are no candidates again, and are not graded again', async () => {
    await runExperiment(await planExperiment(file))
    const plan = await planExperiment(file)
    expect(await compactCandidates(plan, 14)).toEqual([])
    const candidates = await compactCandidates(plan, 0)
    expect(candidates).toHaveLength(1)
    const before = (await readItems(plan))[0]
    await compactRuns(candidates)
    expect(await compactCandidates(plan, 0)).toEqual([])
    const after = (await readItems(plan))[0]
    expect(after.state).toBe('done')
    expect(after.run).toMatchObject({ ...before.run, compacted_at: expect.any(String) })

    const notes: string[] = []
    const done: unknown[] = []
    await runExperiment(plan, { regrade: true, onNote: (n) => notes.push(n), onDone: (_p, r) => done.push(r) })
    expect(done).toEqual([])
    expect(notes[0]).toContain('skips 1 compacted')

    // A changed check: the compacted run keeps its verdict instead of waiting for a grade
    await fs.writeFile(path.join(dir, 't', 'check-helper.txt'), 'new')
    const changed = await planExperiment(file)
    expect((await readItems(changed))[0].state).toBe('done')
  })

  test('only settled runs of the experiment as it is are candidates', async () => {
    await runExperiment(await planExperiment(file))
    expect(await compactCandidates(await planExperiment(file), 0)).toHaveLength(1)
    // To be graded again after a changed check
    await fs.writeFile(path.join(dir, 't', 'check-helper.txt'), 'new')
    expect(await compactCandidates(await planExperiment(file), 0)).toEqual([])
    await fs.rm(path.join(dir, 't', 'check-helper.txt'))
    // Of an older prompt: the next run refuses, nothing may go before
    const task = path.join(dir, 't', 'task.yaml')
    const text = await fs.readFile(task, 'utf8')
    await fs.writeFile(task, text.replace('initial_prompt: one', 'initial_prompt: two'))
    expect(await compactCandidates(await planExperiment(file), 0)).toEqual([])
    await fs.writeFile(task, text)
    // An unknown start
    const runDir = path.join(dir, 'results', 'e', 't', 'v1', 'a', '1')
    const run = JSON.parse(await fs.readFile(path.join(runDir, 'run.json'), 'utf8'))
    await fs.writeFile(path.join(runDir, 'run.json'), JSON.stringify({ ...run, started_at: 'yesterday' }))
    expect(await compactCandidates(await planExperiment(file), 0)).toEqual([])
  })
})
