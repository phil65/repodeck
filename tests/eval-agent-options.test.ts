import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { stringify } from 'yaml'
import { probeStdioAcpConfigOptions } from '../src/server/acp-stdio'
import { planExperiment } from '../src/server/evals/plan'
import { runExperiment } from '../src/server/evals/run'

const FIXTURES = path.join(import.meta.dir, 'fixtures')
const SERVER = { command: process.execPath, args: [path.join(FIXTURES, 'fake-mcp-server.mjs'), '9.9'] }
const CHECK = { type: 'run_command', command: 'test -s "$EVAL_WORKDIR/answer.txt"', description: 'wrote it' }

const OPTIONS_AGENT_SCRIPT = `
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'

const mode = process.env.TEST_ACP_MODE || 'v2-options'
const traceFile = process.env.TEST_TRACE_FILE || ''
const record = (entry) => {
  if (traceFile) fs.appendFileSync(traceFile, JSON.stringify(entry) + '\\n')
}

let cwd = ''
let currentModel = 'alpha'
let currentEffort = 'medium'
let currentFast = false

const makeV2Options = () => [
  {
    configId: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue: currentModel,
    options: [
      { value: 'alpha', name: 'Alpha', description: 'Fast model' },
      { value: 'beta', name: 'Beta', description: 'Strong model' },
    ],
  },
  {
    configId: 'reasoning_effort',
    name: 'Reasoning effort',
    category: 'thought_level',
    type: 'select',
    currentValue: currentEffort,
    options: [
      { value: 'low', name: 'Low' },
      { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' },
    ],
  },
  {
    configId: 'fast',
    name: 'Fast mode',
    category: 'speed',
    type: 'boolean',
    currentValue: currentFast,
  },
]

const makeV1Options = () => [
  {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue: currentModel,
    options: [
      { value: 'neon', name: 'Gemini Neon' },
      { value: 'helium', name: 'Gemini Helium' },
    ],
  },
  {
    id: 'thought_level',
    name: 'Thinking Level',
    category: 'thought_level',
    type: 'select',
    currentValue: currentEffort,
    options: [
      { value: 'low', name: 'Low' },
      { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' },
      { value: 'xhigh', name: 'Extra' },
    ],
  },
]

const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\\n')

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return
  const { id, method, params } = JSON.parse(line)
  record({ method, params })
  if (method === 'initialize') {
    if (mode === 'v2-options') {
      send({
        id,
        result: {
          protocolVersion: 2,
          info: { name: 'mock-v2', title: 'Mock V2', version: '2.0.0' },
          capabilities: { session: { options: {}, close: {} } },
        },
      })
    } else {
      send({
        id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: 'mock-v1', version: '1.0.0' },
          agentCapabilities: { sessionCapabilities: { close: {} } },
        },
      })
    }
    return
  }
  if (method === 'session/options' && mode === 'v2-options') {
    send({ id, result: { configOptions: makeV2Options() } })
    return
  }
  if (method === 'session/new') {
    cwd = params.cwd
    if (mode === 'v2-options') {
      send({ id, result: { sessionId: 's1', configOptions: makeV2Options() } })
    } else {
      send({ id, result: { sessionId: 's1', configOptions: makeV1Options() } })
    }
    return
  }
  if (method === 'session/set_config_option') {
    const configId = params.configId ?? params.optionId
    const value = params.value
    if (configId === 'model') currentModel = value
    if (configId === 'reasoning_effort' || configId === 'thought_level') currentEffort = value
    if (configId === 'fast') currentFast = value
    send({ id, result: { configOptions: mode === 'v2-options' ? makeV2Options() : makeV1Options() } })
    return
  }
  if (method === 'session/close') {
    send({ id, result: {} })
    return
  }
  if (method === 'session/prompt') {
    fs.writeFileSync(path.join(cwd, 'answer.txt'), JSON.stringify({ currentModel, currentEffort, currentFast }))
    if (mode === 'v2-options') {
      send({ id, result: { messageId: 'm1' } })
      send({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } })
      send({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn', usage: { totalTokens: 10, inputTokens: 6, outputTokens: 4 } } } })
    } else {
      send({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } })
      send({ id, result: { stopReason: 'end_turn', usage: { totalTokens: 10, inputTokens: 6, outputTokens: 4 } } })
    }
    return
  }
  if (id !== undefined) send({ id, error: { code: -32601, message: 'no ' + method } })
})
`

let dir: string
let agentPath: string

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'eval-agent-opts-'))
  agentPath = path.join(dir, 'options-agent.mjs')
  await fs.writeFile(agentPath, OPTIONS_AGENT_SCRIPT)
})

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})

describe('ACP agent config options probe and eval config_options', () => {
  test('probes ACP v2 agent via session/options without creating a session', async () => {
    const traceFile = path.join(dir, 'trace-v2.jsonl')
    const result = await probeStdioAcpConfigOptions({
      command: process.execPath,
      args: [agentPath],
      env: { TEST_ACP_MODE: 'v2-options', TEST_TRACE_FILE: traceFile },
    })

    expect(result.agentName).toBe('Mock V2')
    expect(result.agentVersion).toBe('2.0.0')
    expect(result.protocolVersion).toBe(2)
    expect(result.source).toBe('session/options')
    expect(result.options.map((o) => o.configId)).toEqual(['model', 'reasoning_effort', 'fast'])
    const modelOpt = result.options[0]!
    expect(modelOpt.type).toBe('select')
    if (modelOpt.type === 'select') {
      expect(modelOpt.choices.map((c) => c.value)).toEqual(['alpha', 'beta'])
    }
    const fastOpt = result.options[2]!
    expect(fastOpt.type).toBe('boolean')

    const methods = (await fs.readFile(traceFile, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => (JSON.parse(l) as { method: string }).method)
    expect(methods).toContain('session/options')
    expect(methods).not.toContain('session/new')
  })

  test('falls back to session/new and calls session/close when session/options is not advertised', async () => {
    const traceFile = path.join(dir, 'trace-v1.jsonl')
    const result = await probeStdioAcpConfigOptions({
      command: process.execPath,
      args: [agentPath],
      env: { TEST_ACP_MODE: 'v1-fallback', TEST_TRACE_FILE: traceFile },
    })

    expect(result.agentName).toBe('mock-v1')
    expect(result.source).toBe('session/new')
    expect(result.options.map((o) => o.configId)).toEqual(['model', 'thought_level'])

    const methods = (await fs.readFile(traceFile, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => (JSON.parse(l) as { method: string }).method)
    expect(methods).toContain('session/new')
    expect(methods).toContain('session/close')
  })

  test('eval runner applies model and config_options (select + boolean) and rejects invalid values', async () => {
    await fs.mkdir(path.join(dir, 't'), { recursive: true })
    await fs.writeFile(
      path.join(dir, 't', 'task.yaml'),
      stringify({ task_id: 't', description: 'd', initial_prompt: 'go', success_criteria: [CHECK] }),
    )

    const expFile = path.join(dir, 'exp.yaml')
    await fs.writeFile(
      expFile,
      stringify({
        experiment_id: 'cfg',
        server_name: 'fake',
        tasks: ['t'],
        servers: [{ id: 'v1', ...SERVER }],
        variants: [
          {
            variant_id: 'good',
            agent: {
              type: 'acp',
              command: process.execPath,
              args: [agentPath],
              env: { TEST_ACP_MODE: 'v2-options' },
              model: 'beta',
              config_options: { reasoning_effort: 'high', fast: true },
            },
          },
          {
            variant_id: 'bad-value',
            agent: {
              type: 'acp',
              command: process.execPath,
              args: [agentPath],
              env: { TEST_ACP_MODE: 'v2-options' },
              model: 'beta',
              config_options: { reasoning_effort: 'cosmic' },
            },
          },
        ],
      }),
    )

    const runs: Array<{ variant_id: string; status: string; error?: string; agent: { config_options?: unknown } }> = []
    await runExperiment(await planExperiment(expFile), { onDone: (_p, r) => runs.push(r) })

    const good = runs.find((r) => r.variant_id === 'good')!
    expect(good.status).toBe('passed')
    expect(good.agent.config_options).toEqual({ reasoning_effort: 'high', fast: true })

    const workAnswer = JSON.parse(
      await fs.readFile(path.join(dir, 'results', 'cfg', 't', 'v1', 'good', '1', 'work', 'answer.txt'), 'utf8'),
    )
    expect(workAnswer).toEqual({ currentModel: 'beta', currentEffort: 'high', currentFast: true })

    const bad = runs.find((r) => r.variant_id === 'bad-value')!
    expect(bad.status).toBe('error')
    expect(bad.error).toContain('reasoning_effort')
    expect(bad.error).toContain('cosmic')
  })

  test('eval runner sends session_meta as the _meta of session/new', async () => {
    await fs.mkdir(path.join(dir, 't'), { recursive: true })
    await fs.writeFile(
      path.join(dir, 't', 'task.yaml'),
      stringify({ task_id: 't', description: 'd', initial_prompt: 'go', success_criteria: [CHECK] }),
    )
    const meta = { antigravity: { eagerMcpServers: ['fake'] } }
    const variant = (id: string, extra: Record<string, unknown>) => ({
      variant_id: id,
      agent: {
        type: 'acp',
        command: process.execPath,
        args: [agentPath],
        env: { TEST_ACP_MODE: 'v1-fallback', TEST_TRACE_FILE: path.join(dir, `trace-${id}.jsonl`) },
        ...extra,
      },
    })
    const expFile = path.join(dir, 'exp.yaml')
    await fs.writeFile(
      expFile,
      stringify({
        experiment_id: 'meta',
        server_name: 'fake',
        tasks: ['t'],
        servers: [{ id: 'v1', ...SERVER }],
        variants: [variant('with', { session_meta: meta }), variant('without', {})],
      }),
    )

    const runs: Array<{ variant_id: string; status: string }> = []
    await runExperiment(await planExperiment(expFile), { onDone: (_p, r) => runs.push(r) })
    expect(runs.map((r) => r.status)).toEqual(['passed', 'passed'])

    const sessionNew = async (id: string) =>
      (await fs.readFile(path.join(dir, `trace-${id}.jsonl`), 'utf8'))
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { method: string; params: Record<string, unknown> })
        .find((e) => e.method === 'session/new')!.params
    expect((await sessionNew('with'))._meta).toEqual(meta)
    expect(await sessionNew('without')).not.toHaveProperty('_meta')
  })
})
