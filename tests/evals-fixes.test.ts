import { afterEach, describe, expect, test } from 'bun:test'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { stringify } from 'yaml'
import { runMetrics } from '../src/lib/eval-metrics'
import type { EvalRun } from '../src/lib/eval-schema'
import { runCriterion } from '../src/server/evals/check'
import { planExperiment } from '../src/server/evals/plan'
import { readItems, runExperiment } from '../src/server/evals/run'

const tempDirs: string[] = []
const FAKE_MCP = path.resolve('tests/fixtures/fake-mcp-server.mjs')

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'repodeck-eval-fixes-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

async function writeFakeAgent(dir: string): Promise<string> {
  const agentPath = path.join(dir, 'agent.mjs')
  await fs.writeFile(
    agentPath,
    `import fs from 'node:fs'
import readline from 'node:readline'
let cwd = ''
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n')
readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  const { id, method, params } = JSON.parse(line)
  if (method === 'initialize') send({ id, result: { protocolVersion: 1, agentCapabilities: {} } })
  else if (method === 'session/new') {
    cwd = params.cwd
    send({ id, result: { sessionId: 's1' } })
  } else if (method === 'session/prompt') {
    const text = params.prompt.map((b) => b.text).join('')
    let usage = { totalTokens: 17, inputTokens: 10, outputTokens: 7 }
    if (text === 'edit-link') {
      fs.appendFileSync(cwd + '/latest.txt', 'edited by agent\\n')
    } else if (text === 'make-link') {
      fs.mkdirSync(cwd + '/v2')
      fs.writeFileSync(cwd + '/v2/app.txt', 'app')
      fs.symlinkSync('v2', cwd + '/current')
    } else if (text === 'slow-run') {
      await new Promise((r) => setTimeout(r, 400))
    } else if (text === 'no-usage') {
      usage = undefined
    } else if (text.startsWith('big ')) {
      const n = Number(text.slice(4))
      for (const update of [
        { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'read', status: 'in_progress', rawInput: {} },
        {
          sessionUpdate: 'tool_call_update',
          toolCallId: 't1',
          status: 'completed',
          content: [{ type: 'content', content: { type: 'text', text: 'x'.repeat(n) } }],
        },
      ]) {
        send({ method: 'session/update', params: { sessionId: 's1', update } })
      }
    } else if (text === 'stubborn') {
      process.on('SIGTERM', () => {})
      setInterval(() => {}, 1000)
      fs.writeFileSync(cwd + '/pid', String(process.pid))
    }
    send({ id, result: { stopReason: 'end_turn', usage } })
  }
})
`,
    'utf8',
  )
  return agentPath
}

async function setupExperiment(
  root: string,
  name: string,
  agentPath: string,
  task: Record<string, unknown>,
  experiment: Record<string, unknown> = {},
): Promise<string> {
  const dir = path.join(root, name)
  await fs.mkdir(path.join(dir, 't'), { recursive: true })
  await fs.writeFile(
    path.join(dir, 't', 'task.yaml'),
    stringify({
      task_id: 't',
      description: 'test task',
      initial_prompt: 'go',
      success_criteria: [{ type: 'run_command', command: 'true', description: 'ok' }],
      ...task,
    }),
    'utf8',
  )
  await fs.writeFile(
    path.join(dir, 'e.yaml'),
    stringify({
      experiment_id: 'e',
      server_name: 'fake',
      tasks: ['t'],
      servers: [{ id: 'v1', command: process.execPath, args: [FAKE_MCP, '1'] }],
      variants: [{ variant_id: 'a', agent: { type: 'acp', command: process.execPath, args: [agentPath] } }],
      ...experiment,
    }),
    'utf8',
  )
  return dir
}

describe('#75: evals preserve relative symlinks in start and work dirs', () => {
  test('agent writing through a relative symlink in start/ does not modify the task start file', async () => {
    const tmp = await makeTempDir()
    const agent = await writeFakeAgent(tmp)
    const dir = await setupExperiment(tmp, 'start-link', agent, { initial_prompt: 'edit-link', start: 'start' })
    await fs.mkdir(path.join(dir, 't', 'start'))
    await fs.writeFile(path.join(dir, 't', 'start', 'notes.txt'), 'original\n', 'utf8')
    await fs.symlink('notes.txt', path.join(dir, 't', 'start', 'latest.txt'))

    const plan = await planExperiment(path.join(dir, 'e.yaml'))
    await runExperiment(plan)

    expect(await fs.readFile(path.join(dir, 't', 'start', 'notes.txt'), 'utf8')).toBe('original\n')
    const items = await readItems(await planExperiment(path.join(dir, 'e.yaml')))
    expect(items.map((i) => i.state)).toEqual(['done'])
  })

  test('relative symlink created by agent stays relative in results/work and survives regrade', async () => {
    const tmp = await makeTempDir()
    const agent = await writeFakeAgent(tmp)
    const dir = await setupExperiment(tmp, 'work-link', agent, {
      initial_prompt: 'make-link',
      success_criteria: [
        { type: 'run_command', command: 'test "$(cat "$EVAL_WORKDIR/current/app.txt")" = "app"', description: 'link' },
      ],
    })

    const plan = await planExperiment(path.join(dir, 'e.yaml'))
    const first: string[] = []
    await runExperiment(plan, { onDone: (_p, r) => first.push(r.status) })
    expect(first).toEqual(['passed'])

    const savedLink = await fs.readlink(path.join(dir, 'results', 'e', 't', 'v1', 'a', '1', 'work', 'current'))
    expect(savedLink).toBe('v2')

    const regraded: string[] = []
    await runExperiment(await planExperiment(path.join(dir, 'e.yaml')), {
      regrade: true,
      onDone: (_p, r) => regraded.push(r.status),
    })
    expect(regraded).toEqual(['passed'])
  })
})

describe('#76: experiment lock prevents concurrent runExperiment', () => {
  test('rejects a second concurrent run of the same experiment', async () => {
    const tmp = await makeTempDir()
    const agent = await writeFakeAgent(tmp)
    const dir = await setupExperiment(tmp, 'lock', agent, { initial_prompt: 'slow-run' }, { repeats: 2 })
    const plan = await planExperiment(path.join(dir, 'e.yaml'))

    const first = runExperiment(plan)
    await new Promise((r) => setTimeout(r, 80))
    await expect(runExperiment(plan)).rejects.toThrow(/another process|running|lock/i)
    await first
  })
})

describe('#83: eval metrics recover truncated tool output length and drop partial usage', () => {
  test('reports full character count for truncated tool output and null usage when one turn omits usage', async () => {
    const tmp = await makeTempDir()
    const agent = await writeFakeAgent(tmp)
    const bigDir = await setupExperiment(tmp, 'big', agent, { initial_prompt: 'big 35000' })
    const bigDone: EvalRun[] = []
    await runExperiment(await planExperiment(path.join(bigDir, 'e.yaml')), {
      onDone: (_p, r) => bigDone.push(r),
    })
    expect(runMetrics(bigDone[0]).values.toolOutputChars).toBe(35_000)

    const partialDir = await setupExperiment(tmp, 'partial', agent, { turns: ['no-usage'] })
    const partialDone: EvalRun[] = []
    await runExperiment(await planExperiment(path.join(partialDir, 'e.yaml')), {
      onDone: (_p, r) => partialDone.push(r),
    })
    expect(partialDone[0].usage).toBeNull()
  })
})

describe('#87: Python cache folders do not invalidate task checkHash', () => {
  test('ignores __pycache__ and .pytest_cache when computing checkHash', async () => {
    const tmp = await makeTempDir()
    const agent = await writeFakeAgent(tmp)
    const dir = await setupExperiment(tmp, 'pycache', agent, {
      success_criteria: [
        {
          type: 'run_command',
          command: 'mkdir -p __pycache__ .pytest_cache && echo x > __pycache__/common.pyc && echo y > .pytest_cache/v',
          description: 'make caches',
        },
      ],
    })

    const planBefore = await planExperiment(path.join(dir, 'e.yaml'))
    await runExperiment(planBefore)
    const itemsAfter = await readItems(await planExperiment(path.join(dir, 'e.yaml')))
    expect(itemsAfter.map((i) => i.state)).toEqual(['done'])
  })
})

describe('#88: check respects AbortSignal and stubborn agents get SIGKILL', () => {
  test('runCriterion aborts promptly when signal aborts', async () => {
    const tmp = await makeTempDir()
    const ac = new AbortController()
    const t0 = performance.now()
    setTimeout(() => ac.abort(), 150)
    await expect(
      runCriterion(
        { type: 'run_command', command: 'sleep 10', description: 'slow', timeout: 30, json: false },
        { taskDir: tmp, runFile: path.join(tmp, 'run.json'), workDir: tmp, signal: ac.signal },
      ),
    ).rejects.toThrow()
    expect(performance.now() - t0).toBeLessThan(2000)
  })

  test('aborting runExperiment during a slow check leaves the run ungraded so next run grades it', async () => {
    const tmp = await makeTempDir()
    const agent = await writeFakeAgent(tmp)
    const marker = path.join(tmp, 'checking')
    const dir = await setupExperiment(tmp, 'abort-check', agent, {
      success_criteria: [{ type: 'run_command', command: `touch "${marker}"; sleep 10`, description: 'slow' }],
    })

    const ac = new AbortController()
    const running = runExperiment(await planExperiment(path.join(dir, 'e.yaml')), { signal: ac.signal })
    while (true) {
      const exists = await fs
        .access(marker)
        .then(() => true)
        .catch(() => false)
      if (exists) break
      await new Promise((r) => setTimeout(r, 30))
    }
    const t0 = performance.now()
    ac.abort()
    await running
    expect(performance.now() - t0).toBeLessThan(2000)

    const items = await readItems(await planExperiment(path.join(dir, 'e.yaml')))
    expect(items.map((i) => i.run?.status)).toEqual(['ungraded'])
    expect(items.map((i) => i.state)).toEqual(['grade'])
  })

  test('kills a stubborn agent that ignores SIGTERM', async () => {
    const tmp = await makeTempDir()
    const agent = await writeFakeAgent(tmp)
    const dir = await setupExperiment(tmp, 'stubborn', agent, { initial_prompt: 'stubborn' })

    await runExperiment(await planExperiment(path.join(dir, 'e.yaml')))
    const pid = Number(await fs.readFile(path.join(dir, 'results', 'e', 't', 'v1', 'a', '1', 'work', 'pid'), 'utf8'))
    let alive = true
    try {
      process.kill(pid, 0)
    } catch {
      alive = false
    }
    if (alive) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        // Ignore
      }
    }
    expect(alive).toBe(false)
  }, 15_000)
})
