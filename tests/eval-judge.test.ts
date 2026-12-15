import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { stringify } from 'yaml'
import {
  answerFromText,
  beatsTypical,
  checkAnswer,
  fitPlackettLuce,
  planBatches,
  seedOf,
} from '../src/lib/eval-judge'
import { type EvalDigest, evalTaskSchema } from '../src/lib/eval-schema'
import { compactCandidates, compactRuns, runExperiment } from '../src/server/evals/run'
import { judgmentsFile, judgePlan, judgeSetup, readJudgments, runJudging, runSummary } from '../src/server/evals/judge'
import { planExperiment } from '../src/server/evals/plan'

describe('batches', () => {
  const runs = Array.from({ length: 10 }, (_, i) => `r${i}`)
  const appearances = (batches: string[][]) => {
    const n = new Map<string, number>()
    for (const b of batches) for (const r of b) n.set(r, (n.get(r) ?? 0) + 1)
    return n
  }

  test('every run in `rounds` batches, with other companions, all linked', () => {
    const batches = planBatches(runs, [], { size: 2, rounds: 2, seed: 1 })
    expect(batches).toHaveLength(10)
    expect([...appearances(batches).values()]).toEqual(Array(10).fill(2))
    const pairs = batches.map((b) => [...b].sort().join())
    expect(new Set(pairs).size).toBe(pairs.length)
    // One linked group: the rankings say how every run stands against every other
    const group = new Set([runs[0]])
    for (let changed = true; changed; ) {
      changed = false
      for (const b of batches) {
        if (b.some((r) => group.has(r)) && b.some((r) => !group.has(r))) {
          for (const r of b) group.add(r)
          changed = true
        }
      }
    }
    expect(group.size).toBe(10)
  })

  test('seeded: the same input gives the same batches; positions are spread', () => {
    const a = planBatches(runs, [], { size: 3, rounds: 2, seed: seedOf('gearbox') })
    expect(planBatches(runs, [], { size: 3, rounds: 2, seed: seedOf('gearbox') })).toEqual(a)
    expect(planBatches(runs, [], { size: 3, rounds: 2, seed: seedOf('engine') })).not.toEqual(a)
    for (const n of appearances(a).values()) expect(n).toBeGreaterThanOrEqual(2)
    expect(a.every((b) => b.length === 3 && new Set(b).size === 3)).toBe(true)
    // Nobody is first in both its batches when it can be avoided
    const first = a.map((b) => b[0])
    expect(new Set(first).size).toBeGreaterThan(first.length / 2)
  })

  test('new runs get their batches with judged ones; judged runs get no more', () => {
    const old = planBatches(runs.slice(0, 8), [], { size: 2, rounds: 2, seed: 7 })
    const more = planBatches(runs, old, { size: 2, rounds: 2, seed: 7 })
    expect(more.length).toBeLessThanOrEqual(3)
    expect(appearances(more).get('r8')).toBe(2)
    expect(appearances(more).get('r9')).toBe(2)
    expect(planBatches(runs, [...old, ...more], { size: 2, rounds: 2, seed: 7 })).toEqual([])
  })

  test('fewer runs than the batch size: one batch of all; one run: nothing', () => {
    expect(planBatches(['a', 'b', 'c'], [], { size: 5, rounds: 1, seed: 1 })).toHaveLength(1)
    expect(planBatches(['a'], [], { size: 2, rounds: 2, seed: 1 })).toEqual([])
  })
})

describe('answers', () => {
  test('every letter once, best first', () => {
    expect(checkAnswer({ ranking: ['b', 'run-A'], reasons: { A: 'x', 'run-B': 'y', C: 'z' } }, ['A', 'B'])).toEqual({
      ranking: ['B', 'A'],
      reasons: { A: 'x', B: 'y' },
    })
    expect(checkAnswer({ ranking: ['A', 'A'] }, ['A', 'B'])).toMatchObject({ error: expect.stringContaining('more than once') })
    expect(checkAnswer({ ranking: ['A'] }, ['A', 'B'])).toMatchObject({ error: expect.stringContaining('misses B') })
    expect(checkAnswer({ ranking: ['A', 'C'] }, ['A', 'B'])).toMatchObject({ error: expect.stringContaining('"C"') })
    expect(checkAnswer('A > B', ['A', 'B'])).toHaveProperty('error')
  })

  test('JSON in a text answer', () => {
    expect(answerFromText('So:\n```json\n{"ranking": ["A","B"]}\n```')).toEqual({ ranking: ['A', 'B'] })
    expect(answerFromText('the result {"ranking": ["B","A"], "reasons": {"A": "{x}"}} done')).toEqual({ ranking: ['B', 'A'], reasons: { A: '{x}' } })
    expect(answerFromText('no json here')).toBeNull()
    // Braces after the answer, an upper-case fence
    expect(answerFromText('{"ranking": ["B","A"], "reasons": {"B": "x"}} note: {foo} and {bar}')).toEqual({ ranking: ['B', 'A'], reasons: { B: 'x' } })
    expect(answerFromText('```JSON\n{"ranking": ["A"]}\n```')).toEqual({ ranking: ['A'] })
    expect(answerFromText('{"ranking": ["A"], "reasons": {"A": "a } in a string"}}')).toEqual({ ranking: ['A'], reasons: { A: 'a } in a string' } })
  })
})

test('an input named summary.md clashes with the run summary', () => {
  const base = { task_id: 't', description: 'd', initial_prompt: 'p', success_criteria: [{ type: 'run_command', command: 'true', description: 'x' }] }
  expect(evalTaskSchema.safeParse({ ...base, judge: { rubric: 'r', inputs: ['summary.md'] } }).success).toBe(false)
  expect(evalTaskSchema.safeParse({ ...base, judge: { rubric: 'r', inputs: ['summary.md'], include_summary: false } }).success).toBe(true)
})

describe('scores', () => {
  test('pairs: Bradley-Terry, finite for a run that always wins, centred', () => {
    const s = fitPlackettLuce([
      ['a', 'b'],
      ['a', 'c'],
      ['b', 'c'],
      ['b', 'c'],
    ])
    expect(s.get('a')!.rank).toBe(1)
    expect(s.get('b')!.rank).toBe(2)
    expect(s.get('c')!.rank).toBe(3)
    expect(Number.isFinite(s.get('a')!.score)).toBe(true)
    expect([...s.values()].reduce((a, v) => a + v.score, 0)).toBeCloseTo(0, 9)
    expect(s.get('b')).toMatchObject({ wins: 2, comparisons: 3, batches: 3 })
  })

  test('rankings of several: a consistent order comes out, deterministic', () => {
    const rankings = [
      ['a', 'b', 'c'],
      ['b', 'c', 'd'],
      ['a', 'c', 'd'],
      ['a', 'b', 'd'],
    ]
    const s = fitPlackettLuce(rankings)
    expect(['a', 'b', 'c', 'd'].map((r) => s.get(r)!.rank)).toEqual([1, 2, 3, 4])
    expect(fitPlackettLuce(rankings)).toEqual(s)
    expect(beatsTypical(0)).toBe(0.5)
  })

  test('two runs that never met but tied with the same third are equal', () => {
    const s = fitPlackettLuce([
      ['a', 'x'],
      ['b', 'x'],
    ])
    expect(s.get('a')!.score).toBeCloseTo(s.get('b')!.score, 9)
    expect(s.get('a')!.rank).toBe(1)
    expect(s.get('b')!.rank).toBe(1)
  })
})

test("a run's summary for the judge names no server, agent, model or version", () => {
  const digest: EvalDigest = {
    format: 1,
    experiment_id: 'exp-secret',
    task_id: 't',
    server_id: 'srv-0.34.0',
    variant_id: 'haiku-variant',
    repeat: 3,
    run_hash: 'h',
    check_hash: 'c',
    status: 'failed',
    stopped: 'done',
    started_at: '2026-01-01T00:00:00Z',
    duration_ms: 1000,
    agent: { type: 'claude-code', name: 'claude-agent-acp', version: '9.9.9', model: 'claude-haiku' },
    server: { name: 'formcad', version: '0.34.0', tools: ['build'], tools_hash: 'x' },
    usage: null,
    cost_usd: null,
    turns: 2,
    checks: { passed: 1, total: 3, failed: [{ name: 'ratio', detail: 'off by 2 %' }] },
    steps: [
      { turn: 0, tool: 'build', ok: true, output_chars: 10, summary: 'recipe: gears' },
      { turn: 1, tool: 'build', ok: false, code: 'VALIDATION_ERROR', error: 'bad step', output_chars: 5 },
    ],
  }
  const text = runSummary('B', digest, 2)
  expect(text).toContain('Checks by code: 1 of 3 passed')
  expect(text).toContain('- failed: ratio: off by 2 %')
  expect(text).toContain('and 1 more failed')
  expect(text).toContain('2. build: failed: [VALIDATION_ERROR] bad step')
  for (const secret of ['srv', '0.34.0', 'haiku', 'claude', 'formcad', 'exp-secret', '9.9.9']) expect(text).not.toContain(secret)
})

// ---------------------------------------------------------------------------------------------
// With the fake ACP agent as the agent under test and as the judge

// Each run and each judge call starts an agent
setDefaultTimeout(60_000)

const FIXTURES = path.join(import.meta.dir, 'fixtures')
const SERVER = { command: process.execPath, args: [path.join(FIXTURES, 'fake-mcp-server.mjs'), '9.9'] }
const AGENT = { type: 'acp', command: process.execPath, args: [path.join(FIXTURES, 'fake-acp-agent.mjs')] }
// final.txt says which run it is: `new-2`; the fake judge ranks by it, highest first (old-2 > old-1 > new-2 > new-1)
const POST_RUN = {
  command: 'd=$(dirname "$EVAL_ARTIFACTS"); r=$(basename "$d"); s=$(basename "$(dirname "$(dirname "$d")")"); echo "$s-$r" > "$EVAL_ARTIFACTS/final.txt"',
  description: 'final',
}

let dir: string
let file: string

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'judge-test-'))
  file = path.join(dir, 'exp.yaml')
})
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})

async function write(options: { rubric?: string; repeats?: number; judge?: Record<string, unknown>; inputs?: string[] } = {}) {
  if (options.repeats === 1) options.judge = { rounds: 1, ...options.judge }
  await fs.mkdir(path.join(dir, 't'), { recursive: true })
  await fs.writeFile(
    path.join(dir, 't', 'task.yaml'),
    stringify({
      task_id: 't',
      description: 'd',
      initial_prompt: 'one',
      success_criteria: [{ type: 'run_command', command: 'true', description: 'ok' }],
      post_run: [POST_RUN],
      judge: { rubric: options.rubric ?? 'Higher is better.', inputs: options.inputs ?? ['final.txt'] },
    }),
  )
  await fs.writeFile(
    file,
    stringify({
      experiment_id: 'e',
      server_name: 'fake',
      tasks: ['t'],
      repeats: options.repeats ?? 2,
      servers: [
        { id: 'old', ...SERVER },
        { id: 'new', ...SERVER },
      ],
      variants: [{ variant_id: 'a', agent: AGENT }],
      judge: { agent: AGENT, batch_size: 2, rounds: 2, ...options.judge },
    }),
  )
}

describe('judge', () => {
  test('judges blind batches, fits scores, and judges again only what is new', async () => {
    await write()
    await runExperiment(await planExperiment(file))
    let plan = await planExperiment(file)
    const setup = (await judgeSetup(plan))!
    const [t] = await judgePlan(plan, setup)
    expect(t!.runs.size).toBe(4)
    expect(t!.todo).toHaveLength(4)

    await runJudging(plan)
    const j = await readJudgments(plan, 't')
    expect(j.batches.map((b) => b.status)).toEqual(['ok', 'ok', 'ok', 'ok'])
    expect(j.batches[0]!.judge).toMatchObject({ name: 'fake', version: '1.2.3' })
    // The fake judge saw the inputs and summaries, under letters
    const reasons = Object.values(j.batches[0]!.reasons)
    expect(reasons.every((r) => /^value (old|new)-\d; images 0; summary true$/.test(r))).toBe(true)
    const ranks = Object.fromEntries(Object.entries(j.scores).map(([k, s]) => [k, s.rank]))
    expect(ranks).toEqual({ 'old/a/2': 1, 'old/a/1': 2, 'new/a/2': 3, 'new/a/1': 4 })
    expect((await judgePlan(plan, setup))[0]!.todo).toEqual([])

    // A third repeat: only its runs get batches, with judged ones
    await write({ repeats: 3 })
    await runExperiment(await planExperiment(file))
    plan = await planExperiment(file)
    const [later] = await judgePlan(plan, setup)
    expect(later!.todo.length).toBeGreaterThan(0)
    expect(later!.todo.length).toBeLessThanOrEqual(4)
    for (const b of later!.todo) expect(b.some((k) => k.endsWith('/3'))).toBe(true)
    // Compared with judged runs, not only with each other
    expect(later!.todo.some((b) => b.some((k) => !k.endsWith('/3')))).toBe(true)

    // A changed rubric: the old batches are stale, kept, and everything is judged again
    await write({ repeats: 3, rubric: 'Higher is better, really.' })
    plan = await planExperiment(file)
    const [changed] = await judgePlan(plan, setup)
    expect([...changed!.states.values()]).toEqual(['stale', 'stale', 'stale', 'stale'])
    expect(changed!.todo.length).toBe(6)
  })

  test('survives compaction: digests and artifacts are all it needs', async () => {
    await write({ repeats: 1, judge: { rounds: 2 } })
    await runExperiment(await planExperiment(file))
    const plan = await planExperiment(file)
    await compactRuns(await compactCandidates(plan, 0))
    await runJudging(plan)
    const j = await readJudgments(plan, 't')
    expect(await fs.stat(path.join(dir, 'results/e/t/new/a/1/run.json')).catch(() => null)).toBeNull()
    // Two runs in two rounds: the same pair twice, with the letters swapped
    expect(j.batches.map((b) => b.status)).toEqual(['ok', 'ok'])
    expect(new Set(j.batches.map((b) => b.runs.A!.key)).size).toBe(2)
    expect(j.scores['old/a/1']!.rank).toBe(1)
  })

  test('a bad answer is retried once in the same conversation, then the batch fails', async () => {
    await write({ repeats: 1, rubric: 'BAD-ONCE' })
    await runExperiment(await planExperiment(file))
    let plan = await planExperiment(file)
    await runJudging(plan)
    expect((await readJudgments(plan, 't')).batches.map((b) => [b.status, b.attempts])).toEqual([['ok', 2]])

    await write({ repeats: 1, rubric: 'ALWAYS-BAD' })
    plan = await planExperiment(file)
    await runJudging(plan)
    const failed = (await readJudgments(plan, 't')).batches.at(-1)!
    expect(failed).toMatchObject({ status: 'failed', attempts: 2, ranking: [] })
    expect(failed.error).toContain('more than once')
    // A failed batch counts for nothing: the next judge tries again
    expect((await judgePlan(plan, (await judgeSetup(plan))!))[0]!.todo).toHaveLength(1)

    await write({ repeats: 1, rubric: 'IN-TEXT' })
    plan = await planExperiment(file)
    await runJudging(plan)
    expect((await readJudgments(plan, 't')).batches.at(-1)!.status).toBe('ok')
  })

  test('images go along when the judge takes them; runs without an input are skipped', async () => {
    await write({ repeats: 1, inputs: ['final.txt'], judge: { agent: { ...AGENT, env: { FAKE_IMAGES: '1' } } } })
    await runExperiment(await planExperiment(file))
    // A png for one run only: the other is skipped
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
    await fs.writeFile(path.join(dir, 'results/e/t/new/a/1/artifacts/final.png'), png)
    let plan = await planExperiment(file)
    const { recordArtifacts } = await import('../src/server/evals/digest')
    await recordArtifacts(path.join(dir, 'results/e/t/new/a/1'), null)
    await write({ repeats: 1, inputs: ['final.txt', 'final.png'], judge: { agent: { ...AGENT, env: { FAKE_IMAGES: '1' } } } })
    plan = await planExperiment(file)
    const [t] = await judgePlan(plan, (await judgeSetup(plan))!)
    expect(t!.skipped).toEqual([{ key: 'old/a/1', why: 'no final.png' }])
    expect(t!.todo).toEqual([])

    await fs.writeFile(path.join(dir, 'results/e/t/old/a/1/artifacts/final.png'), png)
    await recordArtifacts(path.join(dir, 'results/e/t/old/a/1'), null)
    plan = await planExperiment(file)
    await runJudging(plan)
    const [batch] = (await readJudgments(plan, 't')).batches
    expect(Object.values(batch!.reasons).every((r) => r.includes('images 2'))).toBe(true)
  })

  test('a broken judgments file stops the judge and stays as it was', async () => {
    await write({ repeats: 1 })
    await runExperiment(await planExperiment(file))
    const plan = await planExperiment(file)
    const target = judgmentsFile(plan, 't')
    await fs.mkdir(path.dirname(target), { recursive: true })
    await fs.writeFile(target, '{"format": 1, "batches": [')
    await expect(runJudging(plan)).rejects.toThrow(/is broken.*won't overwrite it/)
    expect(await fs.readFile(target, 'utf8')).toBe('{"format": 1, "batches": [')
    // Unreadable (a folder in its place): not "none yet" either
    await fs.rm(target)
    await fs.mkdir(target)
    await expect(runJudging(plan)).rejects.toThrow(/can't be read/)
  })

  test('a judge stopped by a limit gives no judgment, even with a draft written', async () => {
    await write({ repeats: 1, rubric: 'TOO-MANY' })
    await runExperiment(await planExperiment(file))
    const plan = await planExperiment(file)
    await runJudging(plan)
    const [b] = (await readJudgments(plan, 't')).batches
    expect(b).toMatchObject({ status: 'failed', ranking: [] })
    expect(b!.error).toContain('stopped early (max_tool_calls)')
  })

  test('a missing input fails only its batches; stale scores go when nothing is left to judge', async () => {
    await write()
    await runExperiment(await planExperiment(file))
    let plan = await planExperiment(file)
    // Listed in the digest, gone from disk
    await fs.rm(path.join(dir, 'results/e/t/old/a/1/artifacts/final.txt'))
    await runJudging(plan)
    const j = await readJudgments(plan, 't')
    const withGone = j.batches.filter((b) => Object.values(b.runs).some((r) => r.key === 'old/a/1'))
    expect(withGone.map((b) => [b.status, b.attempts])).toEqual([['failed', 0], ['failed', 0]])
    expect(withGone[0]!.error).toContain('inputs could not be prepared')
    expect(j.batches.filter((b) => b.status === 'ok').length).toBe(2)

    // Every run lacks the new input: all batches stale, nothing to judge, no scores left
    await write({ inputs: ['final.txt', 'nothing.png'] })
    plan = await planExperiment(file)
    await runJudging(plan)
    expect((await readJudgments(plan, 't')).scores).toEqual({})
  })

  test('a task named "judgments" is refused', async () => {
    await write({ repeats: 1 })
    const yaml = await fs.readFile(path.join(dir, 't', 'task.yaml'), 'utf8')
    await fs.writeFile(path.join(dir, 't', 'task.yaml'), yaml.replace('task_id: t', 'task_id: judgments'))
    const plan = await planExperiment(file)
    await expect(judgePlan(plan, await judgeSetup(plan))).rejects.toThrow(/task named "judgments"/)
  })
})
