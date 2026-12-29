import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { stringify } from 'yaml'
import type { EvalRun } from '../src/lib/eval-schema'
import { planExperiment, selectRuns } from '../src/server/evals/plan'
import {
  adaptiveDecisions,
  experimentItems,
  readItems,
  readRun,
  runExperiment,
  runState,
} from '../src/server/evals/run'

const FIXTURES = path.join(import.meta.dir, 'fixtures')
const SERVER = { command: process.execPath, args: [path.join(FIXTURES, 'fake-mcp-server.mjs'), '9.9'] }
const CHECK = { type: 'run_command', command: 'test -s "$EVAL_WORKDIR/answer.txt"', description: 'wrote it' }

let dir: string
let file: string
let key: string | undefined

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'evals-test-'))
  file = path.join(dir, 'exp.yaml')
  key = process.env.ANTHROPIC_API_KEY
  process.env.ANTHROPIC_API_KEY = 'secret'
})
afterEach(async () => {
  if (key === undefined) delete process.env.ANTHROPIC_API_KEY
  else process.env.ANTHROPIC_API_KEY = key
  await fs.rm(dir, { recursive: true, force: true })
})

async function write(task: Record<string, unknown>, experiment: Record<string, unknown> = {}) {
  await fs.mkdir(path.join(dir, 't'), { recursive: true })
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
      variants: [
        {
          variant_id: 'a',
          agent: { type: 'acp', command: process.execPath, args: [path.join(FIXTURES, 'fake-acp-agent.mjs')] },
        },
      ],
      ...experiment,
    }),
  )
}

/** Runs the experiment; the runs it did (not the ones it kept), in order. */
async function run(options: { regrade?: boolean } = {}): Promise<EvalRun[]> {
  const done: EvalRun[] = []
  await runExperiment(await planExperiment(file), { ...options, onDone: (_p, r) => done.push(r) })
  return done
}

describe('a run', () => {
  test('records the conversation, the server and the checks', async () => {
    await fs.mkdir(path.join(dir, 't', 'start'), { recursive: true })
    await fs.writeFile(path.join(dir, 't', 'start', 'given.txt'), 'x')
    await write({ turns: ['two'], start: 'start' })
    const [r] = await run()
    expect(r).toMatchObject({
      status: 'passed',
      stopped: 'done',
      server: { name: 'fake', version: '9.9', tools: ['add', 'sub'] },
      agent: { type: 'acp', name: 'fake', version: '1.2.3' },
      turns: [
        { prompt: 'one', answer: 'did one' },
        { prompt: 'two', answer: 'did two' },
      ],
      usage: { input_tokens: 20, output_tokens: 14 },
      cost_usd: null,
      checks: [{ name: 'wrote it', pass: true }],
    })
    expect(r!.tool_calls.map((c) => [c.turn, c.name, c.input, c.output, c.status])).toEqual([
      [0, 'mcp__fake__add', { a: 1, b: 2 }, '3', 'completed'],
      [1, 'mcp__fake__add', { a: 1, b: 2 }, '3', 'completed'],
    ])
    const work = path.join(dir, 'results/e/t/v1/a/1/work')
    expect((await fs.readdir(work)).sort()).toEqual(['answer.txt', 'given.txt', 'session.json'])
    const { params, key: seenKey } = JSON.parse(await fs.readFile(path.join(work, 'session.json'), 'utf8'))
    expect(seenKey).toBeNull()
    expect(params.mcpServers).toMatchObject([{ name: 'fake', command: SERVER.command, args: SERVER.args }])
    expect(params.cwd.startsWith(dir)).toBe(false)
  })

  test('tokens reported per model call (token_usage): cached ones apart, the old usage not counted again', async () => {
    await write({ initial_prompt: 'per-call' })
    const [r] = await run()
    expect(r).toMatchObject({ status: 'passed', stopped: 'done' })
    // Two calls of 100 input (60 read from, 30 written to the cache) and 7 output
    expect(r!.usage).toEqual({ input_tokens: 20, output_tokens: 14, cached_read_tokens: 120, cached_write_tokens: 60 })
  })

  test('only a total: no usage for the run, and the model counts as used', async () => {
    await write({ initial_prompt: 'total-only' })
    const [r] = await run()
    expect(r).toMatchObject({ status: 'passed', stopped: 'done', usage: null })
  })

  test('stops at the limits, which is no error', async () => {
    await write({ initial_prompt: 'hang', turns: ['never'], run_limits: { turn_timeout: 0.3 } })
    expect((await run())[0]).toMatchObject({ status: 'failed', stopped: 'turn_timeout', turns: [{ prompt: 'hang' }] })
    await fs.rm(path.join(dir, 'results'), { recursive: true })
    await write({ initial_prompt: 'loop', run_limits: { max_tool_calls: 3 } })
    expect((await run())[0]).toMatchObject({ status: 'failed', stopped: 'max_tool_calls' })
  })
})

describe('what broke is an error, not a failed task', () => {
  test('the agent exits', async () => {
    await write({ initial_prompt: 'crash' })
    const [r] = await run()
    expect(r).toMatchObject({ status: 'error', stopped: 'error', checks: [] })
    expect(r!.error).toContain('out of cheese')
  })

  test('the model was not used (quota, login)', async () => {
    await write({ initial_prompt: 'quota' })
    const [r] = await run()
    expect(r!.status).toBe('error')
    expect(r!.error).toContain('did quota')
  })

  test('the agent is not installed, or lacks the model', async () => {
    await write({}, { variants: [{ variant_id: 'a', agent: { type: 'acp', command: 'no-such-agent' } }] })
    expect((await run())[0]!.status).toBe('error')
    const agent = {
      type: 'acp',
      command: process.execPath,
      args: [path.join(FIXTURES, 'fake-acp-agent.mjs')],
      model: 'x',
    }
    await write({}, { variants: [{ variant_id: 'a', agent }] })
    expect((await run())[0]!.error).toContain('has no model "x"')
  })

  test('the MCP server does not start: no agent is started', async () => {
    await write(
      {},
      { servers: [{ id: 'v1', command: process.execPath, args: ['-e', 'console.error("boom"); process.exit(1)'] }] },
    )
    const [r] = await run()
    expect(r!.status).toBe('error')
    expect(r!.error).toContain('boom')
    expect((await fs.readdir(path.join(dir, 'results/e/t/v1/a/1'))).sort()).toEqual(['digest.json', 'run.json'])
  })

  test('the check crashes or prints no JSON', async () => {
    for (const criterion of [
      { ...CHECK, command: 'echo oops >&2; exit 2' },
      { ...CHECK, command: 'echo oops', json: true },
      { ...CHECK, command: 'sleep 5', timeout: 0.2 },
    ]) {
      await write({ success_criteria: [criterion] })
      expect((await run())[0]).toMatchObject({ status: 'error', stopped: 'done' })
    }
  })
})

describe('starting an experiment again', () => {
  test('does only what is missing or broken', async () => {
    await write({})
    expect(await run()).toHaveLength(1)
    expect(await run()).toHaveLength(0)
    await write({}, { repeats: 2 })
    expect((await run()).map((r) => r.repeat)).toEqual([2])
    const broken = path.join(dir, 'results/e/t/v1/a/1')
    await fs.writeFile(path.join(broken, 'run.json'), JSON.stringify({ ...(await readRun(broken)), stopped: 'error' }))
    expect((await run()).map((r) => r.repeat)).toEqual([1])
  })

  test('grades again when a check changed, with the old conversation', async () => {
    await write({})
    const [first] = await run()
    const check = `echo '{"checks":[{"name":"a","pass":true},{"name":"b","pass":false,"detail":"why"}]}'`
    await write({ success_criteria: [{ ...CHECK, command: check, json: true }] })
    const [second] = await run()
    expect(second).toMatchObject({
      status: 'failed',
      started_at: first!.started_at,
      checks: [
        { name: 'a', pass: true },
        { name: 'b', pass: false, detail: 'why' },
      ],
    })
    expect(await run()).toHaveLength(0)
    expect(await run({ regrade: true })).toHaveLength(1)
  })

  test('a local build: ./ is next to the experiment', async () => {
    await fs.copyFile(path.join(FIXTURES, 'fake-mcp-server.mjs'), path.join(dir, 'server.mjs'))
    await write({}, { servers: [{ id: 'v1', command: process.execPath, args: ['./server.mjs', '1.0'] }] })
    expect((await run())[0]).toMatchObject({ status: 'passed', server: { version: '1.0' } })
    await fs.appendFile(path.join(dir, 'server.mjs'), '// changed')
    await expect(run()).rejects.toThrow('another prompt')
  })

  test('an interrupt costs nothing more and is picked up later', async () => {
    const begun = path.join(dir, 'begun')
    await write({ initial_prompt: `hang ${begun}` }, { repeats: 2 })
    const interrupt = new AbortController()
    const done: EvalRun[] = []
    // Only once the agent is in the turn: before that, there is no run to record
    const poll = setInterval(async () => {
      if (await fs.exists(begun)) interrupt.abort()
    }, 20)
    try {
      await runExperiment(await planExperiment(file), { signal: interrupt.signal, onDone: (_p, r) => done.push(r) })
    } finally {
      clearInterval(poll)
    }
    expect(done).toMatchObject([{ status: 'error', error: expect.stringContaining('interrupted') }])
    const aborted = AbortSignal.abort()
    await runExperiment(await planExperiment(file), { signal: aborted, onDone: (_p, r) => done.push(r) })
    expect(done).toHaveLength(1)
  })

  test('refuses to mix runs of another prompt or agent', async () => {
    const manifest = path.join(dir, 'agents.yaml')
    await fs.writeFile(manifest, 'a')
    const args = [path.join(FIXTURES, 'fake-acp-agent.mjs'), manifest]
    const variants = [{ variant_id: 'a', agent: { type: 'acp', command: process.execPath, args } }]
    await write({}, { variants })
    await run()
    await fs.writeFile(manifest, 'b')
    await expect(run()).rejects.toThrow('another prompt, limit, server or agent')
    await fs.writeFile(manifest, 'a')
    await write({ initial_prompt: 'other' }, { variants })
    const plan = await planExperiment(file)
    expect(runState(plan.runs[0]!, await readRun(plan.runs[0]!.dir))).toBe('changed')
  })
})

describe('adaptive repeats', () => {
  const servers = [
    { id: 'v1', ...SERVER },
    { id: 'v2', ...SERVER },
  ]

  async function rounds(): Promise<{ done: EvalRun[]; rounds: number[] }> {
    const done: EvalRun[] = []
    const seen: number[] = []
    await runExperiment(await planExperiment(file), {
      onDone: (_p, r) => done.push(r),
      onRound: (decisions) => seen.push(decisions.filter((d) => d.add).length),
    })
    return { done, rounds: seen }
  }

  const results = async () => {
    const plan = await planExperiment(file)
    return { plan, items: experimentItems(plan, await readItems(plan)) }
  }

  test('settled cells stop at the minimum', async () => {
    // The fake agent reports the same tokens every time, on both servers
    await write({}, { servers, repeats: 3, max_repeats: 8, watch: ['contextTokens'] })
    const { done, rounds: seen } = await rounds()
    expect(done).toHaveLength(6)
    expect(seen).toEqual([0])
  })

  test('unclear cells get one repeat per round on all servers, up to max_repeats', async () => {
    // 2/2 against 2/2 passed says little about the pass rate: it stays unclear
    await write({}, { servers, repeats: 2, max_repeats: 4, watch: ['passes'] })
    const { done, rounds: seen } = await rounds()
    expect(done.map((r) => r.repeat)).toEqual([1, 1, 2, 2, 3, 3, 4, 4])
    expect(seen).toEqual([1, 1, 0])
    // Done is done; the results show all four repeats, nothing missing
    expect((await rounds()).done).toHaveLength(0)
    const { plan, items } = await results()
    expect(items.map((i) => i.planned.repeat).sort()).toEqual([1, 1, 2, 2, 3, 3, 4, 4])
    const decisions = adaptiveDecisions(plan, items)
    expect(decisions).toMatchObject([{ repeats: 4, open: 0, unclear: true, add: false }])
  })

  test('repeats beyond the minimum count, and a broken run of a started round is done again', async () => {
    await write({}, { servers, repeats: 2, max_repeats: 4, watch: ['passes'] })
    await rounds()
    // Fewer repeats now: the existing ones stay part of the experiment
    await write({}, { servers, repeats: 1, max_repeats: 4, watch: ['passes'] })
    expect((await results()).items).toHaveLength(8)
    const broken = path.join(dir, 'results/e/t/v2/a/3')
    await fs.writeFile(path.join(broken, 'run.json'), JSON.stringify({ ...(await readRun(broken)), stopped: 'error' }))
    const { plan, items } = await results()
    expect(items.filter((i) => i.state !== 'done').map((i) => [i.planned.server.id, i.planned.repeat])).toEqual([
      ['v2', 3],
    ])
    expect(adaptiveDecisions(plan, items)).toMatchObject([{ open: 1, add: false }])
    expect((await rounds()).done.map((r) => [r.server_id, r.repeat])).toEqual([['v2', 3]])
  })

  test('max_repeats below repeats is refused', async () => {
    await write({}, { servers, repeats: 3, max_repeats: 2 })
    await expect(planExperiment(file)).rejects.toThrow('max_repeats: Less than repeats')
  })
})

describe('overrides of tool texts', () => {
  const overrides = (content: unknown) => fs.writeFile(path.join(dir, 'texts.yaml'), stringify(content))
  const servers = [{ id: 'v1', ...SERVER, overrides: './texts.yaml' }]

  test('the agent gets the server behind the proxy', async () => {
    await write({})
    const [plain] = await run()
    await fs.rm(path.join(dir, 'results'), { recursive: true })
    await overrides({ instructions: 'Use sub.', tools: { add: { description: 'Sums', params: { a: 'first' } } } })
    await write({}, { servers })
    const [r] = await run()
    expect(r).toMatchObject({ status: 'passed', server: { name: 'fake', tools: ['add', 'sub'] } })
    expect(r!.server.tools_hash).not.toBe(plain!.server.tools_hash)
    expect(r!.run_hash).not.toBe(plain!.run_hash)
    const work = path.join(dir, 'results/e/t/v1/a/1/work')
    const { params } = JSON.parse(await fs.readFile(path.join(work, 'session.json'), 'utf8'))
    expect(params.mcpServers[0].args).toEqual([
      path.resolve(import.meta.dir, '../scripts/mcp-overrides.ts'),
      path.join(dir, 'texts.yaml'),
      '--',
      SERVER.command,
      ...SERVER.args,
    ])
  })

  test('an unknown tool or parameter breaks the server before any agent starts', async () => {
    for (const [texts, name] of [
      [{ tools: { ad: { description: 'x' } } }, '"ad"'],
      [{ tools: { sub: { params: { c: 'x' } } } }, 'tool "sub" has no parameter "c"'],
    ] as const) {
      await fs.rm(path.join(dir, 'results'), { recursive: true, force: true })
      await overrides(texts)
      await write({}, { servers })
      const [r] = await run()
      expect(r).toMatchObject({ status: 'error', stopped: 'error' })
      expect(r!.error).toContain(name)
      expect((await fs.readdir(path.join(dir, 'results/e/t/v1/a/1'))).sort()).toEqual(['digest.json', 'run.json'])
    }
  })

  test('changed texts are another experiment, a comment is not', async () => {
    await overrides({ tools: { add: { description: 'Sums' } } })
    await write({}, { servers })
    await run()
    await fs.appendFile(path.join(dir, 'texts.yaml'), '# a note\n')
    expect(await run()).toHaveLength(0)
    await overrides({ tools: { add: { description: 'Adds' } } })
    await expect(run()).rejects.toThrow('another prompt, limit, server or agent')
  })

  test('a missing file or a typo in it is named before anything runs', async () => {
    await write({}, { servers })
    await expect(planExperiment(file)).rejects.toThrow('no overrides file')
    await overrides({ tools: { add: { descripton: 'x' } } })
    await expect(planExperiment(file)).rejects.toThrow(/texts\.yaml.*descripton/s)
  })
})

test('the run hash of an experiment without overrides stays as it was', async () => {
  // Hashes of runs made before overrides existed: they must still count as done
  await write(
    {},
    {
      servers: [{ id: 'v1', command: 'npx', args: ['-y', 'some-server@1.0', 'mcp'], env: { A: 'b' } }],
      variants: [
        { variant_id: 'a', agent: { type: 'claude-code', model: 'haiku' } },
        { variant_id: 'b', agent: { type: 'acp', command: 'agent', args: ['serve'] } },
      ],
    },
  )
  await fs.writeFile(
    path.join(dir, 't', 'task.yaml'),
    stringify({
      task_id: 't',
      description: 'd',
      initial_prompt: 'one',
      success_criteria: [{ type: 'run_command', command: 'true', description: 'c' }],
    }),
  )
  const plan = await planExperiment(file)
  expect(plan.runs.map((r) => r.runHash)).toEqual(['921cfd786ffbffaa', '0a3e2162d5461324'])
})

describe('agents.yaml beside the experiments', () => {
  const agents = {
    haiku: { type: 'claude-code', model: 'haiku' },
    codex: { type: 'acp', command: 'codex-acp', model: 'gpt' },
  }
  const share = () => fs.writeFile(path.join(dir, 'agents.yaml'), stringify({ agents }))

  test('named agents run as described ones do; without variants it is all of them', async () => {
    await share()
    await write({}, { variants: [{ variant_id: 'codex', agent: agents.codex }] })
    const described = await planExperiment(file)
    await write({}, { variants: ['codex'] })
    const named = await planExperiment(file)
    expect(named.runs).toEqual(described.runs)
    await write({}, { variants: undefined })
    const all = await planExperiment(file)
    expect(all.runs.map((r) => r.variantId)).toEqual(['haiku', 'codex'])
    expect(all.runs[1].runHash).toBe(described.runs[0].runHash)
  })

  test('an unknown name, or no agents at all, is said', async () => {
    await write({}, { variants: undefined })
    await expect(planExperiment(file)).rejects.toThrow('no variants')
    await share()
    await write({}, { variants: ['opus'] })
    await expect(planExperiment(file)).rejects.toThrow('"opus" is not in agents.yaml')
  })

  test('a plan can be cut down to some agents and tasks', async () => {
    await share()
    await write({}, { variants: undefined, repeats: 2 })
    const plan = await planExperiment(file)
    const some = selectRuns(plan, { agents: ['codex'], tasks: ['t'] })
    expect(some.runs.map((r) => [r.variantId, r.repeat])).toEqual([
      ['codex', 1],
      ['codex', 2],
    ])
    expect(some.experiment.variants.map((v) => v.variant_id)).toEqual(['codex'])
    expect(selectRuns(plan, {}).runs).toEqual(plan.runs)
    expect(() => selectRuns(plan, { agents: ['gpt'] })).toThrow('no agent "gpt" here: there are haiku, codex')
    expect(() => selectRuns(plan, { tasks: ['x'] })).toThrow('no task "x"')
  })
})

test('a typo in a file is named', async () => {
  await write({ run_limits: { max_tool_call: 3 } })
  await expect(planExperiment(file)).rejects.toThrow(/run_limits.*max_tool_call/s)
  await write(
    {},
    {
      servers: [
        { id: 'v1', ...SERVER },
        { id: 'v1', ...SERVER },
      ],
    },
  )
  await expect(planExperiment(file)).rejects.toThrow('"v1" is there twice')
})
