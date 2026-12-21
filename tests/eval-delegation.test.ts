import fs from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { stringify } from 'yaml'
import {
  type EvalDelegate,
  type EvalRun,
  evalDigestSchema,
  evalRunSchema,
  evalTaskSchema,
} from '../src/lib/eval-schema'
import { runMetrics } from '../src/lib/eval-metrics'
import { type AgentOutcome, sessionMeta } from '../src/server/evals/agent'
import {
  DelegationHost,
  serveDelegation,
  type SubOutcome,
  totalsWithDelegates,
  WAIT_MAX_S,
} from '../src/server/evals/delegation'
import { compactRun, makeDigest, maxParallel } from '../src/server/evals/digest'
import { runSummary } from '../src/server/evals/judge'
import { hashOf, loadTask, planExperiment } from '../src/server/evals/plan'
import { runExperiment } from '../src/server/evals/run'

const FIXTURES = path.join(import.meta.dir, 'fixtures')
const SERVER = { command: process.execPath, args: [path.join(FIXTURES, 'fake-mcp-server.mjs'), '9.9'] }
const AGENT = { type: 'acp', command: process.execPath, args: [path.join(FIXTURES, 'fake-mcp-agent.mjs')] }
const CHECK = { type: 'run_command', command: 'true', description: 'ran' }

let dir: string
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'eval-delegation-'))
})
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})

async function writeTask(name: string, extra: Record<string, unknown>) {
  await fs.mkdir(path.join(dir, name), { recursive: true })
  const task = { task_id: name, description: 'd', initial_prompt: 'one', success_criteria: [CHECK], ...extra }
  await fs.writeFile(path.join(dir, name, 'task.yaml'), stringify(task))
  return path.join(dir, name)
}

describe('task schema and hash', () => {
  test('delegation is optional, true takes the defaults', () => {
    const base = { task_id: 't', description: 'd', initial_prompt: 'p', success_criteria: [CHECK] }
    expect(evalTaskSchema.parse(base).delegation).toBeUndefined()
    expect(evalTaskSchema.parse({ ...base, delegation: true }).delegation).toBe(true)
    expect(evalTaskSchema.parse({ ...base, delegation: { max: 2 } }).delegation).toEqual({ max: 2, concurrency: 3 })
    expect(evalTaskSchema.safeParse({ ...base, delegation: { max: 0 } }).success).toBe(false)
    expect(evalTaskSchema.safeParse({ ...base, delegation: { depth: 2 } }).success).toBe(false)
  })

  test('without it the prompt hash is the one runs were recorded with; on, it changes', async () => {
    const plain = await loadTask(await writeTask('a', {}))
    // The formula before delegation existed: prompts, limits and start files
    expect(plain.promptHash).toBe(hashOf('one', [], { turn_timeout: 900, max_tool_calls: 60 }, []))
    const off = await loadTask(await writeTask('b', { delegation: false }))
    expect(off.promptHash).toBe(plain.promptHash)
    const on = await loadTask(await writeTask('c', { delegation: true }))
    const same = await loadTask(await writeTask('d', { delegation: { max: 6, concurrency: 3 } }))
    const other = await loadTask(await writeTask('e', { delegation: { max: 2 } }))
    expect(on.promptHash).not.toBe(plain.promptHash)
    expect(same.promptHash).toBe(on.promptHash)
    expect(other.promptHash).not.toBe(on.promptHash)
    // The check hash is not about delegation
    expect(on.checkHash).toBe(plain.checkHash)
  })

  test("the server under test can't be named like the delegation server", async () => {
    await writeTask('t', { delegation: true })
    const file = path.join(dir, 'exp.yaml')
    const exp = {
      experiment_id: 'e',
      tasks: ['t'],
      servers: [{ id: 'v1', ...SERVER }],
      variants: [{ variant_id: 'a', agent: AGENT }],
    }
    await fs.writeFile(file, stringify({ ...exp, server_name: 'delegation' }))
    await expect(planExperiment(file)).rejects.toThrow('taken by delegation')
    await fs.writeFile(file, stringify({ ...exp, server_name: 'fake' }))
    await expect(planExperiment(file)).resolves.toBeDefined()
  })
})

/** A sub-run the test ends by hand. */
function controlled() {
  const runs = new Map<string, { brief: string; stop: AbortSignal; end: (o?: Partial<AgentOutcome>) => void }>()
  let active = 0
  let most = 0
  const run = ({ id, brief }: { id: string; brief: string }, stop: AbortSignal) =>
    new Promise<SubOutcome>((resolve) => {
      active++
      most = Math.max(most, active)
      const end = (o: Partial<AgentOutcome> = {}) => {
        active--
        resolve({
          prompted: true,
          outcome: {
            stopped: stop.aborted ? 'cancelled' : 'done',
            duration_ms: 1000,
            agent: { type: 'acp' },
            turns: [{ prompt: brief, answer: `did ${brief}`, stopped: 'done' }],
            tool_calls: [{ turn: 0, name: 'mcp__s__add', input: {}, output: '3', status: 'completed' }],
            usage: { input_tokens: 10, output_tokens: 5, cached_read_tokens: 0, cached_write_tokens: 0 },
            cost_usd: 0.5,
            ...o,
          },
        })
      }
      stop.addEventListener('abort', () => end())
      runs.set(id, { brief, stop, end })
    })
  return { runs, run, most: () => most }
}

const tick = () => new Promise((r) => setTimeout(r, 5))

describe('the host: limits and tools', () => {
  test('max: no more subagents than the task allows', () => {
    const c = controlled()
    const host = new DelegationHost({ limits: { max: 2, concurrency: 5 }, run: c.run })
    expect(host.delegate('a', undefined).isError).toBeUndefined()
    expect(host.delegate('b', 'B').text).toContain('left to start: 0 of 2')
    const third = host.delegate('c', undefined)
    expect(third.isError).toBe(true)
    expect(third.text).toContain('allows 2')
    expect(host.delegate('', undefined).isError).toBe(true)
    expect(host.records().map((r) => [r.id, r.label, r.status])).toEqual([
      ['d1', undefined, 'running'],
      ['d2', 'B', 'running'],
    ])
  })

  test('concurrency: the rest waits in a queue and starts when one is done', async () => {
    const c = controlled()
    const host = new DelegationHost({ limits: { max: 3, concurrency: 1 }, run: c.run })
    host.delegate('a', undefined)
    expect(host.delegate('b', undefined).text).toContain('Queued d2')
    host.delegate('c', undefined)
    expect([...c.runs.keys()]).toEqual(['d1'])
    c.runs.get('d1')!.end()
    await tick()
    expect([...c.runs.keys()]).toEqual(['d1', 'd2'])
    c.runs.get('d2')!.end()
    await tick()
    c.runs.get('d3')!.end()
    await tick()
    expect(c.most()).toBe(1)
    const records = host.records()
    expect(records.map((r) => r.status)).toEqual(['done', 'done', 'done'])
    expect(maxParallel(records)).toBe(1)
  })

  test('wait: blocks until done or the timeout, gives each result once', async () => {
    const c = controlled()
    const host = new DelegationHost({ limits: { max: 3, concurrency: 3 }, run: c.run, waitMaxMs: 50 })
    expect((await host.wait(undefined, undefined)).text).toContain('no subagent started')
    host.delegate('a', 'first')
    host.delegate('b', undefined)
    const t0 = performance.now()
    const early = await host.wait(undefined, 60) // capped at waitMaxMs
    expect(performance.now() - t0).toBeLessThan(1000)
    expect(early.text).toContain('Still working: d1')
    setTimeout(() => c.runs.get('d1')!.end(), 10)
    const one = await host.wait(['d1'], undefined)
    expect(one.text).toContain('## d1 (first): done, 1 tool calls')
    expect(one.text).toContain('did a')
    c.runs.get('d2')!.end({ stopped: 'max_tool_calls', turns: [] })
    const rest = await host.wait(undefined, 0)
    expect(rest.text).toContain('## d2: stopped (max_tool_calls)')
    expect(rest.text).toContain('(no answer)')
    expect(rest.text).not.toContain('## d1')
    expect((await host.wait(undefined, undefined)).text).toContain('every result already')
    // Named again: given again
    expect((await host.wait(['d1'], 0)).text).toContain('did a')
    expect((await host.wait(['d9'], 0)).isError).toBe(true)
  })

  test('stop: queued ones are cancelled, running ones stopped and waited for; waits return', async () => {
    const c = controlled()
    const host = new DelegationHost({ limits: { max: 3, concurrency: 1 }, run: c.run, turn: () => 1 })
    host.delegate('a', undefined)
    host.delegate('b', undefined)
    const waiting = host.wait(undefined, undefined)
    await host.stop()
    expect((await waiting).text).toContain('d1: cancelled')
    expect(c.runs.get('d1')!.stop.aborted).toBe(true)
    expect(host.delegate('c', undefined).isError).toBe(true)
    const [d1, d2] = host.records()
    expect(d1).toMatchObject({ status: 'cancelled', turn: 1, final_text: 'did a', cost_usd: 0.5 })
    // Never started: nothing spent
    expect(d2).toMatchObject({ status: 'cancelled', cost_usd: 0, final_text: '', tool_calls: [] })
    expect(d2!.started_at).toBeUndefined()
    expect(d2!.usage).toEqual({ input_tokens: 0, output_tokens: 0, cached_read_tokens: 0, cached_write_tokens: 0 })
  })

  test('MCP: initialize, tools/list with the limits, tools/call, errors', async () => {
    const c = controlled()
    const host = new DelegationHost({ limits: { max: 4, concurrency: 2 }, run: c.run, waitMaxMs: 20 })
    const init = await host.handle({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26' },
    })
    expect(init).toMatchObject({ id: 1, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } })
    expect(await host.handle({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBeNull()
    const list = (await host.handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' })) as {
      result: { tools: { name: string; description: string }[] }
    }
    expect(list.result.tools.map((t) => t.name)).toEqual(['delegate', 'wait_delegates'])
    expect(list.result.tools[0]!.description).toContain('Up to 4 subagents for this task, 2 at a time')
    const call = await host.handle({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'delegate', arguments: { brief: 'x' } },
    })
    expect(call).toMatchObject({ result: { content: [{ type: 'text', text: expect.stringContaining('Started d1') }] } })
    const bad = await host.handle({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'delegate', arguments: {} },
    })
    expect(bad).toMatchObject({ result: { isError: true } })
    expect(await host.handle({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'nope' } })).toMatchObject({
      error: { code: -32602 },
    })
    expect(await host.handle({ jsonrpc: '2.0', id: 6, method: 'resources/list' })).toMatchObject({
      error: { code: -32601 },
    })
    c.runs.get('d1')!.end()
  })
})

/** A sub-run outcome that finished on its own. */
function finished(stopped: string): SubOutcome {
  return {
    prompted: true,
    outcome: {
      stopped,
      duration_ms: 5,
      agent: { type: 'acp' },
      turns: [{ prompt: 'b', answer: 'ok', stopped }],
      tool_calls: [],
      usage: { input_tokens: 1, output_tokens: 1, cached_read_tokens: 0, cached_write_tokens: 0 },
      cost_usd: 0,
    },
  }
}

describe('review fixes', () => {
  test('a wait stays below the 30 s runAgent gives a cancelled turn', () => {
    expect(WAIT_MAX_S).toBeLessThan(30)
  })

  test('a cancelled wait_delegates request returns nothing and leaves its results for the next wait', async () => {
    const c = controlled()
    const host = new DelegationHost({ limits: { max: 2, concurrency: 2 }, run: c.run, waitMaxMs: 5000 })
    host.delegate('a', undefined)
    const session = host.session()
    const t0 = performance.now()
    const pending = host.handle(
      { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'wait_delegates', arguments: {} } },
      session,
    )
    await tick()
    expect(
      await host.handle({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 7 } }, session),
    ).toBeNull()
    expect(await pending).toBeNull()
    expect(performance.now() - t0).toBeLessThan(1000)
    c.runs.get('d1')!.end()
    await tick()
    expect((await host.wait(undefined, 0)).text).toContain('did a')
  })

  test('a result counts as given only once the answer was sent', async () => {
    const c = controlled()
    const host = new DelegationHost({ limits: { max: 2, concurrency: 2 }, run: c.run, waitMaxMs: 5000 })
    host.delegate('a', undefined)
    const served = await serveDelegation(host)
    try {
      const socket = served.server.args[1]!
      // A wait whose connection goes away before d1 is done
      const gone = net.connect(socket)
      await new Promise((r) => gone.once('connect', r))
      gone.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'wait_delegates', arguments: {} } })}\n`,
      )
      await tick()
      gone.destroy()
      await tick()
      c.runs.get('d1')!.end()
      await tick()
      const next = net.connect(socket)
      const line = new Promise<string>((resolve) => next.once('data', (d) => resolve(d.toString())))
      next.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'wait_delegates', arguments: {} } })}\n`,
      )
      expect(await line).toContain('did a')
      next.destroy()
    } finally {
      await served.close()
    }
  })

  test('Ctrl-C: no queued subagent starts after it, they are cancelled', async () => {
    const c = controlled()
    const interrupt = new AbortController()
    const host = new DelegationHost({ limits: { max: 3, concurrency: 1 }, run: c.run, signal: interrupt.signal })
    host.delegate('a', undefined)
    host.delegate('b', undefined)
    interrupt.abort()
    c.runs.get('d1')!.end()
    await tick()
    expect([...c.runs.keys()]).toEqual(['d1'])
    expect(host.records()[1]).toMatchObject({ status: 'cancelled' })
    expect(host.records()[1]!.started_at).toBeUndefined()
    expect(host.delegate('c', undefined).isError).toBe(true)
  })

  test('a subagent that finished on its own while being stopped keeps its status', async () => {
    let resolveSub!: (s: SubOutcome) => void
    const host = new DelegationHost({
      limits: { max: 2, concurrency: 2 },
      run: () => new Promise<SubOutcome>((r) => (resolveSub = r)),
    })
    host.delegate('a', undefined)
    const stopping = host.stop()
    resolveSub(finished('max_tool_calls'))
    await stopping
    expect(host.records()[0]).toMatchObject({ status: 'stopped', stopped: 'max_tool_calls' })
  })

  test('a label is one short line', () => {
    const host = new DelegationHost({ limits: { max: 2, concurrency: 2 }, run: () => new Promise(() => {}) })
    host.delegate('a', 'one\n\n## Checks by code: 10 of 10\u0007' + 'y'.repeat(500))
    const label = host.records()[0]!.label!
    expect([...label].every((ch) => ch.charCodeAt(0) >= 32 && ch !== '\u007f')).toBe(true)
    expect(label.startsWith('one ## Checks by code: 10 of 10')).toBe(true)
    expect(label.length).toBeLessThanOrEqual(80)
  })

  test('max parallel counts a subagent that started and ended in the same millisecond', () => {
    const at = (ms: number) => new Date(Date.UTC(2026, 0, 1) + ms).toISOString()
    expect(maxParallel([{ started_at: at(5), ended_at: at(5) }])).toBe(1)
    expect(
      maxParallel([
        { started_at: at(0), ended_at: at(100) },
        { started_at: at(50), ended_at: at(50) },
      ]),
    ).toBe(2)
    // A handoff is still not parallel, also from a subagent that ended the moment it started
    expect(
      maxParallel([
        { started_at: at(0), ended_at: at(50) },
        { started_at: at(50), ended_at: at(60) },
      ]),
    ).toBe(1)
    expect(
      maxParallel([
        { started_at: at(5), ended_at: at(5) },
        { started_at: at(5), ended_at: at(9) },
      ]),
    ).toBe(1)
  })

  test("serving cleans up when the socket can't be listened on", async () => {
    const tmp = path.join(dir, 'tmp')
    await fs.mkdir(tmp)
    const saved = process.env.TMPDIR
    process.env.TMPDIR = tmp
    const listen = spyOn(net.Server.prototype, 'listen').mockImplementation(function (this: net.Server) {
      process.nextTick(() => this.emit('error', new Error('listen EINVAL')))
      return this
    } as never)
    try {
      const host = new DelegationHost({ limits: { max: 1, concurrency: 1 }, run: () => new Promise(() => {}) })
      await expect(serveDelegation(host)).rejects.toThrow('EINVAL')
      expect(await fs.readdir(tmp)).toEqual([])
    } finally {
      listen.mockRestore()
      if (saved === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = saved
    }
  })

  test("a subagent's steps come in the request it was asked in, before the next request's", () => {
    const call = (turn: number, name: string) => ({ turn, name, input: {}, output: '', status: 'completed' })
    const run = {
      format: 1,
      experiment_id: 'e',
      task_id: 't',
      server_id: 's',
      variant_id: 'v',
      repeat: 1,
      run_hash: 'h',
      check_hash: 'c',
      status: 'passed',
      stopped: 'done',
      started_at: new Date().toISOString(),
      duration_ms: 1,
      server: { tools: [], tools_hash: '' },
      agent: { type: 'acp' },
      turns: [],
      tool_calls: [call(0, 'mcp__delegation__delegate'), call(1, 'mcp__fake__read')],
      usage: null,
      cost_usd: null,
      checks: [],
      delegates: [
        {
          id: 'd1',
          brief: 'b',
          turn: 0,
          queued_at: '',
          status: 'done',
          final_text: '',
          duration_ms: 1,
          tool_calls: [call(0, 'mcp__fake__edit')],
          usage: null,
          cost_usd: null,
        },
      ],
    } satisfies EvalRun
    expect(makeDigest(run).steps.map((s) => [s.turn, s.tool, s.delegate])).toEqual([
      [0, 'delegate', undefined],
      [0, 'edit', 'd1'],
      [1, 'read', undefined],
    ])
  })
})

describe('records', () => {
  const usage = (n: number) => ({ input_tokens: n, output_tokens: n, cached_read_tokens: 0, cached_write_tokens: 0 })
  test('totals include the subagents; unknown when any part is', () => {
    expect(totalsWithDelegates({ usage: usage(1), cost_usd: 1 }, [{ usage: usage(2), cost_usd: 0.5 }])).toEqual({
      usage: usage(3),
      cost_usd: 1.5,
    })
    expect(totalsWithDelegates({ usage: usage(1), cost_usd: 1 }, [{ usage: null, cost_usd: null }])).toEqual({
      usage: null,
      cost_usd: null,
    })
    expect(totalsWithDelegates({ usage: null, cost_usd: 1 }, [])).toEqual({ usage: null, cost_usd: 1 })
  })

  test('max parallel: overlapping intervals; one taking over from another is not parallel', () => {
    const at = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString()
    expect(maxParallel([])).toBe(0)
    expect(
      maxParallel([
        { started_at: at(0), ended_at: at(5) },
        { started_at: at(5), ended_at: at(9) },
      ]),
    ).toBe(1)
    expect(
      maxParallel([
        { started_at: at(0), ended_at: at(5) },
        { started_at: at(1), ended_at: at(9) },
        { started_at: at(2), ended_at: at(3) },
        {},
      ]),
    ).toBe(3)
  })

  test("Antigravity's eager servers get the delegation server when the experiment lists eager ones", () => {
    const agy = { type: 'acp' as const, command: 'agy', args: ['acp'], env: {} }
    const meta = { antigravity: { eagerMcpServers: ['contexter'], other: 1 }, x: 2 }
    expect(sessionMeta({ ...agy, session_meta: meta }, ['delegation'])).toEqual({
      antigravity: { eagerMcpServers: ['contexter', 'delegation'], other: 1 },
      x: 2,
    })
    expect(sessionMeta({ ...agy, session_meta: meta })).toBe(meta)
    // Lazy loading (no list) stays lazy for every server
    expect(sessionMeta({ ...agy, session_meta: { antigravity: {} } }, ['delegation'])).toEqual({ antigravity: {} })
    expect(sessionMeta({ ...agy }, ['delegation'])).toBeUndefined()
  })
})

describe('a run with delegation (fake agent over MCP)', () => {
  async function setup(task: Record<string, unknown>) {
    await writeTask('t', task)
    const file = path.join(dir, 'exp.yaml')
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
            agent: { ...AGENT, session_meta: { antigravity: { eagerMcpServers: ['fake'] } } },
          },
        ],
      }),
    )
    const done: EvalRun[] = []
    await runExperiment(await planExperiment(file), { onDone: (_p, r) => done.push(r) })
    return { run: done[0]!, runDir: path.join(dir, 'results/e/t/v1/a/1') }
  }

  test('subagents run with the same agent and server, within the limits, and are recorded', async () => {
    const prompt = JSON.stringify({ delegate: ['sub a', 'sub b', 'sub c'], labels: ['A'], wait: true })
    const { run, runDir } = await setup({ initial_prompt: prompt, delegation: { max: 2, concurrency: 1 } })
    expect(run).toMatchObject({ status: 'passed', stopped: 'done' })
    expect(
      evalRunSchema.parse(JSON.parse(await fs.readFile(path.join(runDir, 'run.json'), 'utf8'))).delegates,
    ).toHaveLength(2)

    // The performer: delegate twice, refused the third time (max), then waits
    const own = run.tool_calls.map((c) => [c.name, c.status])
    expect(own.slice(0, 3)).toEqual([
      ['mcp__delegation__delegate', 'completed'],
      ['mcp__delegation__delegate', 'completed'],
      ['mcp__delegation__delegate', 'failed'],
    ])
    expect(own.slice(3).every(([n]) => n === 'mcp__delegation__wait_delegates')).toBe(true)
    expect(run.turns[0]!.answer).toContain('did sub a')
    expect(run.turns[0]!.answer).toContain('did sub b')

    const delegates = run.delegates as EvalDelegate[]
    expect(delegates.map((d) => [d.id, d.label, d.brief, d.status, d.final_text])).toEqual([
      ['d1', 'A', 'sub a', 'done', 'did sub a'],
      ['d2', undefined, 'sub b', 'done', 'did sub b'],
    ])
    for (const d of delegates) {
      expect(d.tool_calls.map((c) => [c.name, c.output])).toEqual([['mcp__fake__add', '3']])
      expect(d.usage).toEqual({ input_tokens: 10, output_tokens: 5, cached_read_tokens: 0, cached_write_tokens: 0 })
      expect(d.cost_usd).toBe(0.002)
      expect(d.started_at && d.ended_at).toBeTruthy()
    }
    // concurrency 1: one after the other
    expect(Date.parse(delegates[1]!.started_at!)).toBeGreaterThanOrEqual(Date.parse(delegates[0]!.ended_at!))
    // Totals: the performer's 10 + 7 and $0.01, and twice 10 + 5 and $0.002
    expect(run.usage).toEqual({ input_tokens: 30, output_tokens: 17, cached_read_tokens: 0, cached_write_tokens: 0 })
    expect(run.cost_usd).toBeCloseTo(0.014, 10)

    // Same folder; the performer has both servers, a subagent only the one under test (depth 1)
    const work = path.join(runDir, 'work')
    expect((await fs.readFile(path.join(work, 'answer.txt'), 'utf8')).trim().split('\n')).toEqual(['sub a', 'sub b'])
    const sessions = (await fs.readFile(path.join(work, 'sessions.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { servers: string[]; meta: unknown })
    expect(sessions.map((s) => s.servers)).toEqual([['fake', 'delegation'], ['fake'], ['fake']])
    expect(sessions[0]!.meta).toEqual({ antigravity: { eagerMcpServers: ['fake', 'delegation'] } })
    expect(sessions[1]!.meta).toEqual({ antigravity: { eagerMcpServers: ['fake'] } })

    // Their logs beside the run's
    expect((await fs.readdir(path.join(runDir, 'delegates'))).sort()).toEqual(['d1.jsonl', 'd2.jsonl'])

    // The digest: metrics, the subagents' calls marked, and what the judge reads
    const digest = evalDigestSchema.parse(JSON.parse(await fs.readFile(path.join(runDir, 'digest.json'), 'utf8')))
    expect(digest.delegation).toMatchObject({ count: 2, max_parallel: 1, brief_chars: 10 })
    expect(digest.delegation!.sub_duration_ms).toBe(delegates[0]!.duration_ms + delegates[1]!.duration_ms)
    expect(digest.delegation!.delegates[0]).toMatchObject({
      id: 'd1',
      label: 'A',
      brief: 'sub a',
      final_text: 'did sub a',
      tool_calls: 1,
    })
    expect(digest.steps.filter((s) => s.delegate).map((s) => [s.delegate, s.tool, s.turn])).toEqual([
      ['d1', 'add', 0],
      ['d2', 'add', 0],
    ])
    expect(digest.usage).toEqual(run.usage)
    expect(runMetrics(run).values.toolCalls).toBe(run.tool_calls.length + 2)
    const summary = runSummary('A', digest, 1)
    expect(summary).toContain('2 of them by subagents')
    expect(summary).toContain('### d1: A')
    expect(summary).toContain('> sub a')
    expect(summary).toContain('> did sub a')
    expect(summary).not.toContain('1. add')

    // Compaction takes the logs too and keeps the digest's delegation
    await compactRun(runDir)
    expect(await fs.readdir(runDir)).toEqual(['digest.json'])
  }, 30_000)

  test('the run ends: a subagent still working is stopped, its usage kept', async () => {
    const prompt = JSON.stringify({ delegate: ['hang on'], wait: false, until_file: 'hanging.txt' })
    const t0 = performance.now()
    const { run } = await setup({ initial_prompt: prompt, delegation: true })
    expect(performance.now() - t0).toBeLessThan(15_000)
    expect(run).toMatchObject({ status: 'passed', stopped: 'done' })
    const [d1] = run.delegates!
    expect(d1).toMatchObject({ status: 'cancelled', stopped: 'cancelled' })
    expect(d1!.usage).toEqual({ input_tokens: 10, output_tokens: 3, cached_read_tokens: 0, cached_write_tokens: 0 })
    expect(d1!.tool_calls).toHaveLength(1)
  }, 30_000)

  test('without delegation the agent gets only the server under test', async () => {
    const { run, runDir } = await setup({ initial_prompt: 'plain' })
    expect(run.delegates).toBeUndefined()
    const sessions = await fs.readFile(path.join(runDir, 'work', 'sessions.jsonl'), 'utf8')
    expect(JSON.parse(sessions.trim()).servers).toEqual(['fake'])
    expect(makeDigest(run).delegation).toBeUndefined()
  }, 30_000)
})
