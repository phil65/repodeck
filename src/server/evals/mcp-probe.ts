import { spawn } from 'node:child_process'
import readline from 'node:readline'
import type { EvalServer } from '../../lib/eval-schema'
import { killGroup } from './kill-group'
import { hashOf } from './plan'

export interface ProbedServer {
  name?: string
  version?: string
  tools: string[]
  tools_hash: string
}

/** A tool as `tools/list` gives it. */
export interface McpTool {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
  [key: string]: unknown
}

/** What an agent reads of a server: the texts an overrides file can change, and the rest of the tools. */
export interface McpServerTexts {
  name?: string
  version?: string
  instructions?: string
  tools: McpTool[]
}

type Reply = { id?: unknown; result?: Record<string, unknown>; error?: { message?: string } }

/**
 * Starts the MCP server once and reads its version and tools. Without it a server that doesn't
 * start would look like an agent that fails: the agent just has no tools. It also warms `npx` and
 * `uvx` caches, so the first run doesn't wait for a download.
 */
export async function probeMcpServer(
  server: EvalServer,
  cwd: string,
  signal?: AbortSignal,
  timeoutMs = 180_000,
): Promise<ProbedServer> {
  const { name, version, tools } = await readMcpServer(server, cwd, signal, timeoutMs)
  return { name, version, tools: tools.map((t) => t.name), tools_hash: hashOf(tools) }
}

/**
 * Starts the MCP server once and reads its instructions and full tools (name, description,
 * inputSchema, ...): the texts to start from when writing an overrides file. Give it the server
 * as the experiment names it, `./` resolved (`resolveCommand`), not behind the proxy of a plan.
 */
export async function readMcpServer(
  server: EvalServer,
  cwd: string,
  signal?: AbortSignal,
  timeoutMs = 180_000,
): Promise<McpServerTexts> {
  const child = spawn(server.command, server.args, {
    cwd,
    env: { ...process.env, ...server.env },
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: true,
  })
  let stderr = ''
  child.stderr.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-2000)
  })
  child.stdin.on('error', () => {}) // the exit says why
  const waiting = new Map<number, { resolve: (r: Reply) => void; reject: (e: Error) => void }>()
  let dead: Error | undefined
  const fail = (reason: string) => {
    dead ??= new Error(`MCP server "${server.id}" ${reason}${stderr ? `\n${stderr.trim()}` : ''}`)
    for (const w of waiting.values()) w.reject(dead)
    waiting.clear()
  }
  child.on('error', (err) => fail(`can't be started: ${err.message}`))
  child.on('close', (code) => fail(`exited (${code ?? 'signal'})`))
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    let msg: Reply
    try {
      msg = JSON.parse(line) as Reply
    } catch {
      return // log output on stdout
    }
    const w = typeof msg.id === 'number' ? waiting.get(msg.id) : undefined
    if (!w) return
    waiting.delete(msg.id as number)
    w.resolve(msg)
  })
  const timer = setTimeout(() => fail(`gave no answer within ${timeoutMs / 1000} s`), timeoutMs)

  const onAbort = () => fail('was interrupted')
  signal?.addEventListener('abort', onAbort)
  if (signal?.aborted) onAbort()

  let nextId = 1
  const request = async (method: string, params: unknown) => {
    const id = nextId++
    const reply = await new Promise<Reply>((resolve, reject) => {
      if (dead) return reject(dead)
      waiting.set(id, { resolve, reject })
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
    if (reply.error) throw new Error(`MCP server "${server.id}": ${method}: ${reply.error.message}`)
    return reply.result ?? {}
  }

  try {
    const init = await request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'repodeck-evals', version: '1' },
    })
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
    const tools: McpTool[] = []
    let cursor: unknown
    do {
      const page = await request('tools/list', cursor ? { cursor } : {})
      tools.push(...((page.tools as McpTool[] | undefined) ?? []))
      cursor = page.nextCursor
    } while (cursor)
    const info = init.serverInfo as { name?: string; version?: string } | undefined
    return {
      name: info?.name,
      version: info?.version,
      instructions: typeof init.instructions === 'string' ? init.instructions : undefined,
      tools,
    }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
    child.stdin.end()
    killGroup(child, 'SIGTERM')
    const force = setTimeout(() => killGroup(child, 'SIGKILL'), 2000)
    child.once('close', () => clearTimeout(force))
  }
}
