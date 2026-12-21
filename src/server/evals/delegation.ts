import { appendFileSync } from 'node:fs'
import fs from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import {
  DELEGATION_SERVER_NAME,
  type EvalAgent,
  type EvalDelegate,
  type EvalDelegateStatus,
  type EvalRun,
  type EvalServer,
  type EvalTask,
  type EvalUsage,
} from '../../lib/eval-schema'
import { type AgentOutcome, runAgent } from './agent'
import { repodeckScript, scriptRuntime } from './plan'

/**
 * Delegation for evals (docs/evals.md, Delegation): a task with `delegation` gives the performer
 * RepoDeck's own MCP server next to the one under test, with `delegate` and `wait_delegates`. Each
 * delegate is a sub-session of the same agent (same variant, model and options) with the same
 * server and folder, and its brief as the only prompt; it gets no delegation itself (depth 1).
 * The harnesses' own subagents differ by vendor (or are off, as for Antigravity over ACP), so
 * this is the one way every agent type delegates alike.
 *
 * The sub-sessions run in the runner's process (`DelegationHost`); the agent reaches it through
 * `scripts/eval-delegate-relay.ts`, a stdio MCP server that only relays to a Unix socket. So the
 * run owns its subagents: it stops them when it ends and records them without another process.
 */

/** Where a run keeps its subagents' logs, beside `log.jsonl` (compaction deletes it). */
export const DELEGATES_DIR = 'delegates'
/**
 * The longest `wait_delegates` blocks: harness tool-call timeouts are short (Codex: about 60 s),
 * and a client that finishes a tool call before it honours a cancelled turn must still be done
 * within the 30 s `runAgent` gives it.
 */
export const WAIT_MAX_S = 25
/** A label is a few words on one line (it heads results, the judge's summary and the run panel) */
const MAX_LABEL = 80

export interface DelegationLimits {
  max: number
  concurrency: number
}

/** A sub-session's outcome, and whether its prompt went out (one that never got there cost nothing). */
export interface SubOutcome {
  outcome: AgentOutcome
  prompted: boolean
}

/**
 * Runs one sub-session. `stop`: the run ends, end the turn as a limit does (cancel, keep its
 * usage); before its prompt went out, end it at once.
 */
export type SubRunner = (job: { id: string; brief: string }, stop: AbortSignal) => Promise<SubOutcome>

interface Delegate {
  id: string
  label?: string
  brief: string
  turn: number
  queuedAt: string
  startedAt?: string
  endedAt?: string
  status: EvalDelegateStatus
  sub?: SubOutcome
  stop: AbortController
  done: Promise<void>
  finish: () => void
  /** Its result went to the performer */
  reported: boolean
  startMs?: number
}

interface ToolResult {
  text: string
  isError?: boolean
}

/** One MCP connection: its waits in progress by request id, so a cancellation can end one. */
export interface DelegationSession {
  waits: Map<string | number, AbortController>
}

/** A reply, and what to do once it was sent: a result counts as given only then. */
interface Response {
  reply: Record<string, unknown>
  sent?: () => void
}

type JsonRpcId = string | number | null

const PROTOCOL_VERSIONS = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']

const ZERO_USAGE: EvalUsage = { input_tokens: 0, output_tokens: 0, cached_read_tokens: 0, cached_write_tokens: 0 }

function statusOf(stopped: string): EvalDelegateStatus {
  if (stopped === 'done') return 'done'
  if (stopped === 'error') return 'error'
  return 'stopped'
}

/** One line without control characters, at most MAX_LABEL long; undefined when empty. */
function cleanLabel(label: unknown): string | undefined {
  if (typeof label !== 'string') return undefined
  // oxlint-disable-next-line no-control-regex -- control characters are what goes
  const line = label.replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim()
  return line ? line.slice(0, MAX_LABEL).trim() : undefined
}

function seconds(ms: number): string {
  return `${Math.round(ms / 1000)} s`
}

/** The performer's side of delegation: its tools, the queue and the limits, and the records. */
export class DelegationHost {
  private readonly delegates: Delegate[] = []
  private stopping = false
  private readonly stopped: Promise<void>
  private markStopped!: () => void

  constructor(
    private readonly options: {
      limits: DelegationLimits
      run: SubRunner
      /** The performer's current request (0-based) */
      turn?: () => number
      /** For tests: the longest wait in ms (default WAIT_MAX_S) */
      waitMaxMs?: number
      /** Interrupts the run (Ctrl-C): nothing more starts, queued subagents are cancelled */
      signal?: AbortSignal
    },
  ) {
    this.stopped = new Promise((resolve) => {
      this.markStopped = resolve
    })
    const { signal } = options
    if (signal?.aborted) this.halt()
    else signal?.addEventListener('abort', () => this.halt(), { once: true })
  }

  /** Nothing more starts: queued subagents are cancelled, running ones asked to stop. */
  private halt(): void {
    this.stopping = true
    for (const d of this.delegates) {
      if (d.status === 'queued') {
        d.status = 'cancelled'
        d.endedAt = new Date().toISOString()
        d.finish()
      } else if (d.status === 'running') {
        d.stop.abort()
      }
    }
  }

  private get running(): number {
    return this.delegates.filter((d) => d.status === 'running').length
  }

  private left(): string {
    const { max } = this.options.limits
    return `Subagents left to start: ${max - this.delegates.length} of ${max}.`
  }

  /** Starts queued delegates while there is room. */
  private pump(): void {
    if (this.stopping) return
    for (const d of this.delegates) {
      if (this.running >= this.options.limits.concurrency) return
      if (d.status === 'queued') this.start(d)
    }
  }

  private start(d: Delegate): void {
    d.status = 'running'
    d.startedAt = new Date().toISOString()
    d.startMs = performance.now()
    void this.options
      .run({ id: d.id, brief: d.brief }, d.stop.signal)
      .catch((err: unknown): SubOutcome => ({
        prompted: false,
        outcome: {
          stopped: 'error',
          error: err instanceof Error ? err.message : String(err),
          duration_ms: 0,
          agent: { type: 'unknown' },
          turns: [],
          tool_calls: [],
          usage: null,
          cost_usd: null,
        },
      }))
      .then((sub) => {
        d.sub = sub
        d.endedAt = new Date().toISOString()
        // Cancelled only if our stop ended it: one done (or at a limit) on its own meanwhile keeps that
        const ours = d.stop.signal.aborted && (sub.outcome.stopped === 'cancelled' || sub.outcome.stopped === 'error')
        d.status = ours ? 'cancelled' : statusOf(sub.outcome.stopped)
        d.finish()
        this.pump()
      })
  }

  delegate(brief: unknown, label: unknown): ToolResult {
    if (this.stopping) return { text: 'The run is ending: no more subagents.', isError: true }
    if (typeof brief !== 'string' || !brief.trim())
      return { text: 'brief is required: what the subagent should do.', isError: true }
    const { max, concurrency } = this.options.limits
    if (this.delegates.length >= max) {
      return {
        text: `No more subagents: this task allows ${max}, all of them started. Do the rest yourself.`,
        isError: true,
      }
    }
    let finish!: () => void
    const done = new Promise<void>((resolve) => {
      finish = resolve
    })
    const clean = cleanLabel(label)
    const d: Delegate = {
      id: `d${this.delegates.length + 1}`,
      ...(clean ? { label: clean } : {}),
      brief,
      turn: this.options.turn?.() ?? 0,
      queuedAt: new Date().toISOString(),
      status: 'queued',
      stop: new AbortController(),
      done,
      finish,
      reported: false,
    }
    this.delegates.push(d)
    this.pump()
    const how =
      d.status === 'running'
        ? `Started ${d.id}: it works in the background.`
        : `Queued ${d.id}: ${concurrency} subagents are working (at most ${concurrency} at once); it starts when one is done.`
    return { text: `${how} wait_delegates gives its result. ${this.left()}` }
  }

  /** `wait_delegates` for a caller that has the answer at once: its results count as given. */
  async wait(ids: unknown, timeoutS: unknown): Promise<ToolResult> {
    const result = (await this.waitFor(ids, timeoutS))!
    result.deliver?.()
    return result
  }

  /**
   * `wait_delegates`; null when `cancel` ended it (the request was cancelled). `deliver` marks the
   * results given: call it once the answer reached the performer, or they are given again.
   */
  private async waitFor(
    ids: unknown,
    timeoutS: unknown,
    cancel?: AbortSignal,
  ): Promise<(ToolResult & { deliver?: () => void }) | null> {
    let targets: Delegate[]
    if (ids !== undefined && ids !== null) {
      if (!Array.isArray(ids) || !ids.every((i) => typeof i === 'string')) {
        return { text: 'ids must be a list of subagent ids (d1, d2, ...).', isError: true }
      }
      const unknown = ids.filter((i) => !this.delegates.some((d) => d.id === i))
      if (unknown.length) {
        const known = this.delegates.map((d) => d.id).join(', ') || 'none yet'
        return { text: `No subagent ${unknown.join(', ')} (started: ${known}).`, isError: true }
      }
      targets = this.delegates.filter((d) => ids.includes(d.id))
    } else {
      targets = this.delegates.filter((d) => !d.reported)
    }
    if (targets.length === 0) {
      return {
        text: this.delegates.length
          ? 'Nothing to wait for: you have every result already.'
          : 'Nothing to wait for: no subagent started yet (delegate starts one).',
      }
    }
    const maxMs = this.options.waitMaxMs ?? WAIT_MAX_S * 1000
    const asked = typeof timeoutS === 'number' && Number.isFinite(timeoutS) ? timeoutS * 1000 : maxMs
    const ms = Math.min(Math.max(asked, 0), maxMs)
    let timer: ReturnType<typeof setTimeout> | undefined
    let onCancel: (() => void) | undefined
    await Promise.race([
      Promise.all(targets.map((d) => d.done)),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms)
        onCancel = () => resolve()
        cancel?.addEventListener('abort', onCancel, { once: true })
      }),
      this.stopped,
    ])
    clearTimeout(timer)
    if (onCancel) cancel?.removeEventListener('abort', onCancel)
    if (cancel?.aborted) return null
    const finished = targets.filter((d) => d.status !== 'running' && d.status !== 'queued')
    const open = targets.filter((d) => d.status === 'running' || d.status === 'queued')
    const parts: string[] = []
    for (const d of finished) {
      const o = d.sub?.outcome
      const calls = o?.tool_calls.length ?? 0
      const head = `## ${d.id}${d.label ? ` (${d.label})` : ''}: ${d.status}${d.status === 'stopped' && o ? ` (${o.stopped})` : ''}, ${calls} tool calls, ${seconds(o?.duration_ms ?? 0)}`
      const answer = o?.turns.at(-1)?.answer.trim()
      const body = [
        answer || '(no answer)',
        ...(o?.error && d.status !== 'cancelled' ? [`Error: ${o.error.slice(0, 1000)}`] : []),
      ]
      parts.push([head, ...body].join('\n'))
    }
    const lines: string[] = []
    if (parts.length) lines.push(parts.join('\n\n'))
    if (open.length) {
      const now = performance.now()
      const what = open.map((d) =>
        d.status === 'queued' ? `${d.id} (queued)` : `${d.id} (working for ${seconds(now - (d.startMs ?? now))})`,
      )
      lines.push(`Still working: ${what.join(', ')}. Call wait_delegates again to wait for them.`)
    }
    lines.push(this.left())
    return {
      text: lines.join('\n\n'),
      deliver: () => {
        for (const d of finished) d.reported = true
      },
    }
  }

  /** The tools, with the task's limits in their descriptions. */
  tools() {
    const { max, concurrency } = this.options.limits
    return [
      {
        name: 'delegate',
        title: 'Delegate a subtask',
        description: `Starts a subagent on a subtask and returns its id at once; it works in the background while you go on. The subagent is the same model with the same tools and the same workspace (it sees the files you and the others write), but it sees nothing of this conversation: only your brief, so put everything it needs in it. Its final message is its result: wait_delegates gives it to you. Up to ${max} subagents for this task, ${concurrency} at a time (more wait in a queue); they can't delegate further.`,
        inputSchema: {
          type: 'object',
          properties: {
            brief: {
              type: 'string',
              description:
                'Everything the subagent needs: the goal, what to read or make and where, constraints, and what its final message should report.',
            },
            label: { type: 'string', description: 'A few words to tell it apart in results' },
          },
          required: ['brief'],
        },
      },
      {
        name: 'wait_delegates',
        title: 'Wait for subagents',
        description: `Waits for subagents started with delegate: returns when all of them have finished (or those named in ids), at the latest after timeout_s seconds (at most ${WAIT_MAX_S}). Gives each finished one's final message once (again if you name it in ids) and lists those still working: call it again to keep waiting. Subagents still working when you end your turn for good are stopped.`,
        inputSchema: {
          type: 'object',
          properties: {
            ids: {
              type: 'array',
              items: { type: 'string' },
              description: "Subagent ids to wait for (default: all whose result you haven't had)",
            },
            timeout_s: {
              type: 'number',
              minimum: 0,
              maximum: WAIT_MAX_S,
              description: `Longest wait in seconds (default and at most ${WAIT_MAX_S}); 0 only looks`,
            },
          },
        },
      },
    ]
  }

  /** A connection's state: see `respond`. */
  session(): DelegationSession {
    return { waits: new Map() }
  }

  /**
   * One MCP JSON-RPC message, answered at once (in process: results count as given); null for
   * notifications, answers and cancelled requests.
   */
  async handle(message: unknown, session = this.session()): Promise<Record<string, unknown> | null> {
    const response = await this.respond(message, session)
    response?.sent?.()
    return response?.reply ?? null
  }

  /**
   * One MCP JSON-RPC message of a connection; null for notifications, answers and requests the
   * client cancelled (`notifications/cancelled`). Call `sent` once the reply is written.
   */
  async respond(message: unknown, session: DelegationSession): Promise<Response | null> {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      return { reply: { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } } }
    }
    const { id, method, params } = message as { id?: JsonRpcId; method?: unknown; params?: Record<string, unknown> }
    if (method === 'notifications/cancelled') {
      const requestId = params?.requestId
      if (typeof requestId === 'string' || typeof requestId === 'number') session.waits.get(requestId)?.abort()
      return null
    }
    // An answer to a request of ours (we send none), or a notification
    if (typeof method !== 'string' || id === undefined || id === null) return null
    const reply = (r: Record<string, unknown>, sent?: () => void): Response => ({ reply: r, ...(sent ? { sent } : {}) })
    const ok = (result: unknown) => reply({ jsonrpc: '2.0', id, result })
    const fail = (code: number, text: string) => reply({ jsonrpc: '2.0', id, error: { code, message: text } })
    switch (method) {
      case 'initialize': {
        const asked = params?.protocolVersion
        return ok({
          protocolVersion: typeof asked === 'string' && PROTOCOL_VERSIONS.includes(asked) ? asked : '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'repodeck-delegation', version: '1' },
          instructions:
            'Delegate subtasks to subagents: the same model with the same tools and workspace. A subagent sees only your brief; its final message comes back through wait_delegates.',
        })
      }
      case 'ping':
        return ok({})
      case 'tools/list':
        return ok({ tools: this.tools() })
      case 'tools/call': {
        const args = (params?.arguments ?? {}) as Record<string, unknown>
        let result: (ToolResult & { deliver?: () => void }) | null
        if (params?.name === 'delegate') result = this.delegate(args.brief, args.label)
        else if (params?.name === 'wait_delegates') {
          const cancel = new AbortController()
          session.waits.set(id, cancel)
          try {
            result = await this.waitFor(args.ids, args.timeout_s, cancel.signal)
          } finally {
            session.waits.delete(id)
          }
          if (!result) return null
        } else return fail(-32602, `Unknown tool: ${String(params?.name)}`)
        const content = { content: [{ type: 'text', text: result.text }], ...(result.isError ? { isError: true } : {}) }
        return reply({ jsonrpc: '2.0', id, result: content }, result.deliver)
      }
      default:
        return fail(-32601, `Method not found: ${method}`)
    }
  }

  /**
   * The run ends: queued subagents are cancelled, running ones stopped (their turn cancelled, as
   * a limit does) and waited for. Waits in `wait_delegates` return.
   */
  async stop(): Promise<void> {
    this.halt()
    await Promise.all(this.delegates.map((d) => d.done))
    this.markStopped()
  }

  /** The subagents as a run records them. */
  records(): EvalDelegate[] {
    return this.delegates.map((d): EvalDelegate => {
      const o = d.sub?.outcome
      // Never prompted: no model call, so nothing spent (not unknown)
      const spent = d.sub?.prompted ?? false
      return {
        id: d.id,
        ...(d.label ? { label: d.label } : {}),
        brief: d.brief,
        turn: d.turn,
        queued_at: d.queuedAt,
        ...(d.startedAt ? { started_at: d.startedAt } : {}),
        ...(d.endedAt ? { ended_at: d.endedAt } : {}),
        status: d.status,
        ...(o ? { stopped: o.stopped } : {}),
        ...(o?.error ? { error: o.error } : {}),
        final_text: o?.turns.at(-1)?.answer ?? '',
        duration_ms: o?.duration_ms ?? 0,
        tool_calls: o?.tool_calls ?? [],
        usage: spent ? (o?.usage ?? null) : ZERO_USAGE,
        cost_usd: spent ? (o?.cost_usd ?? null) : 0,
      }
    })
  }
}

/**
 * A run's usage and cost with its subagents'. Unknown (null) when any part is: a cost of null is
 * unknown, not free.
 */
export function totalsWithDelegates(
  own: Pick<EvalRun, 'usage' | 'cost_usd'>,
  delegates: readonly Pick<EvalDelegate, 'usage' | 'cost_usd'>[],
): Pick<EvalRun, 'usage' | 'cost_usd'> {
  let usage = own.usage
  let cost = own.cost_usd
  for (const d of delegates) {
    usage =
      usage && d.usage
        ? {
            input_tokens: usage.input_tokens + d.usage.input_tokens,
            output_tokens: usage.output_tokens + d.usage.output_tokens,
            cached_read_tokens: usage.cached_read_tokens + d.usage.cached_read_tokens,
            cached_write_tokens: usage.cached_write_tokens + d.usage.cached_write_tokens,
          }
        : null
    cost = cost !== null && d.cost_usd !== null ? cost + d.cost_usd : null
  }
  return { usage, cost_usd: cost }
}

/**
 * Serves a host on a Unix socket in a private temp folder; `server` is the stdio MCP server an
 * agent starts for it (the relay). A short path: socket paths are limited to about 100 bytes.
 */
export async function serveDelegation(
  host: DelegationHost,
): Promise<{ server: EvalServer; close: () => Promise<void> }> {
  // Before anything is made that would need cleaning up
  const relay = await repodeckScript('eval-delegate-relay.ts')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-delegate-'))
  const socket = path.join(dir, 'mcp.sock')
  const conns = new Set<net.Socket>()
  const srv = net.createServer((conn) => {
    conns.add(conn)
    const session = host.session()
    conn.on('close', () => {
      conns.delete(conn)
      // Nobody is there to get what these waits would give: their results stay to be given
      for (const wait of session.waits.values()) wait.abort()
    })
    conn.on('error', () => {}) // the agent went away; its close follows
    readline.createInterface({ input: conn, crlfDelay: Number.POSITIVE_INFINITY }).on('line', (line) => {
      if (!line.trim()) return
      void (async () => {
        let response: Response | null
        try {
          response = await host.respond(JSON.parse(line), session)
        } catch (err) {
          const parse = err instanceof SyntaxError
          const error = { code: parse ? -32700 : -32603, message: parse ? 'Parse error' : String(err) }
          response = { reply: { jsonrpc: '2.0', id: null, error } }
        }
        if (!response || conn.destroyed) return
        conn.write(`${JSON.stringify(response.reply)}\n`, (err) => {
          if (!err) response.sent?.()
        })
      })()
    })
  })
  try {
    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject)
      srv.listen(socket, () => resolve())
    })
  } catch (err) {
    srv.close()
    await fs.rm(dir, { recursive: true, force: true })
    throw err
  }
  return {
    server: { id: DELEGATION_SERVER_NAME, command: scriptRuntime(), args: [relay, socket], env: {} },
    close: async () => {
      for (const c of conns) c.destroy()
      await new Promise<void>((resolve) => srv.close(() => resolve()))
      await fs.rm(dir, { recursive: true, force: true })
    },
  }
}

export interface DelegationJob {
  limits: DelegationLimits
  agent: EvalAgent
  /** The server under test and its name: each subagent starts its own, in the same folder */
  server: EvalServer
  serverName: string
  workDir: string
  /** Each subagent's limits: the task's, for its one request */
  runLimits: EvalTask['run_limits']
  /** The run's folder: logs go to `delegates/<id>.jsonl` */
  runDir: string
  turn: () => number
  /** Interrupts everything (Ctrl-C), like the performer */
  signal?: AbortSignal
}

/**
 * Delegation for one run: the host with sub-sessions through `runAgent`, served for the
 * performer. `close` stops the subagents and returns their records; call it after the performer
 * is done and before the folder is copied or graded.
 */
export async function startDelegation(job: DelegationJob): Promise<{
  extraServer: { name: string; server: EvalServer }
  close: () => Promise<EvalDelegate[]>
}> {
  const logDir = path.join(job.runDir, DELEGATES_DIR)
  await fs.mkdir(logDir, { recursive: true })
  const host = new DelegationHost({
    limits: job.limits,
    turn: job.turn,
    ...(job.signal ? { signal: job.signal } : {}),
    run: async ({ id, brief }, stop) => {
      const file = path.join(logDir, `${id}.jsonl`)
      const t0 = performance.now()
      let prompted = false
      const outcome = await runAgent({
        agent: job.agent,
        workDir: job.workDir,
        server: job.server,
        serverName: job.serverName,
        prompts: [brief],
        limits: job.runLimits,
        log: (entry) => {
          if (entry.type === 'prompt') prompted = true
          appendFileSync(file, `${JSON.stringify({ ms: Math.round(performance.now() - t0), ...entry })}\n`)
        },
        signal: job.signal,
        stopSignal: stop,
      })
      return { outcome, prompted }
    },
  })
  const served = await serveDelegation(host)
  return {
    extraServer: { name: DELEGATION_SERVER_NAME, server: served.server },
    close: async () => {
      try {
        await host.stop()
      } finally {
        await served.close()
      }
      return host.records()
    },
  }
}
