import fs from 'node:fs'
import path from 'node:path'
import {
  AcpClient,
  approveAllPermissions,
  rejectAllPermissions,
  type CollectedToolCall,
  type ContentBlock,
  type NewSessionResponse,
  type SessionConfigOption,
  type SessionUpdate,
  type Usage,
} from 'acp-web'
import { createStdioTransport } from 'acp-web/stdio'
import type { EvalAgent, EvalRun, EvalServer, EvalUsage } from '../../lib/eval-schema'

/** What one conversation with the agent gave: the agent's part of an `EvalRun`. */
export type AgentOutcome = Pick<
  EvalRun,
  'stopped' | 'error' | 'duration_ms' | 'agent' | 'turns' | 'tool_calls' | 'usage' | 'cost_usd'
>

/**
 * A turn's ACP usage as a run records it: `input_tokens` counts the cached ones apart.
 *
 * `perSpec`: the turn's usage is the sum of its `token_usage` updates, where `inputTokens`
 * includes the cached tokens (ACP token usage), so they are taken out here. The older
 * end-of-turn `usage` never said, and stays as the agent gave it.
 *
 * null: the split into input and output is missing (only the total is required) or, summed
 * over calls that didn't all give one, doesn't cover the total.
 */
export function evalUsage(u: Usage, perSpec: boolean): EvalUsage | null {
  if (u.inputTokens == null || u.outputTokens == null) return null
  const cachedRead = u.cachedReadTokens ?? 0
  const cachedWrite = u.cachedWriteTokens ?? 0
  if (!perSpec) {
    return {
      input_tokens: u.inputTokens,
      output_tokens: u.outputTokens,
      cached_read_tokens: cachedRead,
      cached_write_tokens: cachedWrite,
    }
  }
  if (u.inputTokens + u.outputTokens < u.totalTokens) return null
  return {
    input_tokens: Math.max(0, u.inputTokens - cachedRead - cachedWrite),
    output_tokens: u.outputTokens,
    cached_read_tokens: cachedRead,
    cached_write_tokens: cachedWrite,
  }
}

/** An image for the first prompt, sent only to an agent that takes images in prompts. */
export interface PromptImage {
  /** Named in a text block before it (`run-A/final.png`) */
  name: string
  mimeType: string
  /** Base64 */
  data: string
}

export interface AgentJob {
  agent: EvalAgent
  workDir: string
  /** The MCP server under test; null: none (the judge) */
  server: EvalServer | null
  serverName: string
  /** More MCP servers by name, next to the one under test (RepoDeck's delegation server) */
  extraServers?: readonly { name: string; server: EvalServer }[]
  prompts: readonly string[]
  /** Attached to the first prompt if the agent advertises image prompts (logged as `images`) */
  images?: readonly PromptImage[]
  /**
   * After the last prompt: another request in the same conversation (the judge's retry), or null
   * to end. Not called after a turn that stopped early.
   */
  followUp?: (answer: string) => Promise<string | null> | string | null
  limits: { turn_timeout: number; max_tool_calls: number }
  log: (entry: Record<string, unknown>) => void
  signal?: AbortSignal
  /**
   * Ends the conversation as a limit does (`cancelled`): a turn in progress is cancelled and its
   * answer and usage kept; before a turn, the agent is closed at once. `signal` interrupts.
   */
  stopSignal?: AbortSignal
}

/** For the agent to start, take the MCP server and the model. */
const START_TIMEOUT_MS = 120_000

/** What a run keeps of one tool's output; the log has the same cut. */
const MAX_OUTPUT_CHARS = 20_000

/**
 * Never handed to an agent: the API key would replace the Claude login and be billed, and the
 * others tell Claude Code it runs inside another session (evals may be started from one).
 */
const UNSET_ENV = ['ANTHROPIC_API_KEY', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ID']

/**
 * A bare command (`bun`) as an absolute path from PATH: ACP's stdio MCP servers name an
 * absolute command, and Codex refuses others ("MCP server command must be an absolute path").
 * Paths and commands not found stay as they are.
 */
export function absoluteCommand(command: string, envPath = process.env.PATH ?? ''): string {
  if (command.includes('/')) return path.resolve(command)
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir) continue
    const candidate = path.join(dir, command)
    try {
      fs.accessSync(candidate, fs.constants.X_OK)
      if (fs.statSync(candidate).isFile()) return candidate
    } catch {
      // Not in this directory
    }
  }
  return command
}

function commandOf(agent: EvalAgent) {
  if (agent.type === 'claude-code') {
    // Auto memory is no setting source: without this, runs with file tools could share a memory
    return { command: 'claude-agent-acp', args: [], env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' } }
  }
  return { command: agent.command, args: agent.args, env: agent.env }
}

/**
 * Claude Code without the user's settings, skills, memory, hooks and MCP servers; another agent
 * with the experiment's `session_meta`. Antigravity loads eagerly only the servers its
 * `eagerMcpServers` names: when the experiment asks for that, `extra` servers (delegation) join
 * them, so they come to the model the same way as the server under test.
 */
export function sessionMeta(agent: EvalAgent, extra: readonly string[] = []) {
  if (agent.type !== 'claude-code') {
    const meta = agent.session_meta
    const antigravity = meta?.antigravity
    if (!extra.length || !antigravity || typeof antigravity !== 'object' || Array.isArray(antigravity)) return meta
    const eager = (antigravity as Record<string, unknown>).eagerMcpServers
    if (!Array.isArray(eager)) return meta
    const added = extra.filter((name) => !eager.includes(name))
    return added.length ? { ...meta, antigravity: { ...antigravity, eagerMcpServers: [...eager, ...added] } } : meta
  }
  return {
    claudeCode: {
      options: {
        tools: agent.tools,
        settingSources: [],
        strictMcpConfig: true,
        persistSession: false,
      },
    },
  }
}

function cut(text: string): string {
  return text.length > MAX_OUTPUT_CHARS ? `${text.slice(0, MAX_OUTPUT_CHARS)}\n[cut, ${text.length} characters]` : text
}

/** For the log: long strings (images) shortened. */
function loggable(update: SessionUpdate): unknown {
  return JSON.parse(JSON.stringify(update, (_k, v) => (typeof v === 'string' ? cut(v) : v))) as unknown
}

function outputText(call: CollectedToolCall): string {
  const blocks = call.content.map((b) => (b.type === 'text' ? b.text : `[${b.type}]`))
  if (blocks.length > 0) return cut(blocks.join('\n'))
  if (call.rawOutput == null) return ''
  return cut(typeof call.rawOutput === 'string' ? call.rawOutput : JSON.stringify(call.rawOutput))
}

async function selectModel(
  client: AcpClient,
  session: NewSessionResponse,
  model: string,
): Promise<SessionConfigOption[]> {
  const options = session.configOptions ?? []
  const values: string[] = []
  for (const option of options) {
    if (option.type !== 'select' || (option.category !== 'model' && option.configId !== 'model')) continue
    const choices = option.options.flatMap((o) => ('options' in o ? o.options : [o]))
    values.push(...choices.map((c) => c.value))
    if (!choices.some((c) => c.value === model)) continue
    if (option.currentValue !== model) {
      const updated = await client.setConfigOption(session.sessionId, option.configId, model)
      return updated.configOptions ?? options
    }
    return options
  }
  throw new Error(`the agent has no model "${model}"${values.length ? ` (it has: ${values.join(', ')})` : ''}`)
}

async function applyConfigOptions(
  client: AcpClient,
  sessionId: string,
  initialOptions: SessionConfigOption[],
  requested: Record<string, string | boolean>,
): Promise<SessionConfigOption[]> {
  let options = initialOptions
  for (const [key, value] of Object.entries(requested)) {
    const option = options.find((o) => o.configId === key) ?? options.find((o) => o.category === key)
    if (!option) {
      const ids = options.map((o) => o.configId)
      throw new Error(`the agent has no config option "${key}"${ids.length ? ` (it has: ${ids.join(', ')})` : ''}`)
    }
    if (option.type === 'boolean') {
      if (typeof value !== 'boolean') {
        throw new Error(`config option "${option.configId}" expects a boolean, got ${JSON.stringify(value)}`)
      }
      if (option.currentValue !== value) {
        const updated = await client.setConfigOption(sessionId, option.configId, value)
        options = updated.configOptions ?? options
      }
    } else {
      if (typeof value !== 'string') {
        throw new Error(`config option "${option.configId}" expects a string, got ${JSON.stringify(value)}`)
      }
      const choices = option.options.flatMap((o) => ('options' in o ? o.options : [o]))
      if (!choices.some((c) => c.value === value)) {
        const valid = choices.map((c) => c.value)
        throw new Error(
          `config option "${option.configId}" has no value "${value}"${valid.length ? ` (it has: ${valid.join(', ')})` : ''}`,
        )
      }
      if (option.currentValue !== value) {
        const updated = await client.setConfigOption(sessionId, option.configId, value)
        options = updated.configOptions ?? options
      }
    }
  }
  return options
}

function inside(dir: string, file: string): boolean {
  const rel = path.relative(dir, path.resolve(dir, file))
  return !rel.startsWith('..') && !path.isAbsolute(rel)
}

/**
 * Holds one conversation with a freshly started ACP agent that has the MCP server under test.
 * Never throws: what broke is in `error`, with `stopped: "error"`.
 */
export async function runAgent(job: AgentJob): Promise<AgentOutcome> {
  const { agent, workDir, limits, log } = job
  const out: AgentOutcome = {
    stopped: 'error',
    duration_ms: 0,
    agent: {
      type: agent.type,
      model: agent.model,
      ...(agent.config_options && Object.keys(agent.config_options).length > 0
        ? { config_options: agent.config_options }
        : {}),
    },
    turns: [],
    tool_calls: [],
    usage: null,
    cost_usd: null,
  }
  const { command, args, env } = commandOf(agent)
  let stderr = ''
  const transport = createStdioTransport({
    command,
    args,
    cwd: workDir,
    env,
    unsetEnv: UNSET_ENV,
    onWarning: () => {},
    onStderr: (chunk) => {
      stderr = (stderr + chunk).slice(-4000)
    },
  })
  const client = new AcpClient(transport, {
    // Nobody is there to ask. File tools stay in the run's folder; a command can't be held there.
    onPermissionRequest: (params) => {
      const call = params.subject?.type === 'tool_call' ? params.subject.toolCall : undefined
      const outside = call?.locations?.find((l) => !inside(workDir, l.path))
      if (outside) log({ type: 'permission_rejected', title: params.title, path: outside.path })
      return outside ? rejectAllPermissions(params) : approveAllPermissions(params)
    },
  })
  let closed: ((err: Error) => void) | undefined
  const gone = new Promise<never>((_resolve, reject) => {
    closed = reject
  })
  gone.catch(() => {}) // only matters while something races against it
  void transport.exited.then((code) => closed?.(new Error(`the agent exited (${code ?? 'signal'})`)))
  const onAbort = () => closed?.(new Error('interrupted'))
  job.signal?.addEventListener('abort', onAbort)
  if (job.signal?.aborted) onAbort()
  // While a turn runs: end it as a limit does; else close the agent
  let stopTurn: ((reason: string) => void) | undefined
  const onStop = () => (stopTurn ? stopTurn('cancelled') : closed?.(new Error('cancelled')))
  job.stopSignal?.addEventListener('abort', onStop)
  if (job.stopSignal?.aborted) onStop()
  const alive = <T>(promise: Promise<T>): Promise<T> => Promise.race([promise, gone])

  let startedAt: number | undefined
  let timer = setTimeout(
    () => closed?.(new Error(`the agent was not ready within ${START_TIMEOUT_MS / 1000} s`)),
    START_TIMEOUT_MS,
  )
  try {
    const info = await alive(client.initialize())
    out.agent.name = info.info?.name
    out.agent.version = info.info?.version
    if (agent.system_prompt && !client.agentCapabilities?.session?.systemPrompt) {
      throw new Error('the agent takes no system_prompt')
    }
    const servers = [...(job.server ? [{ name: job.serverName, server: job.server }] : []), ...(job.extraServers ?? [])]
    const session = await alive(
      client.newSession({
        cwd: workDir,
        mcpServers: servers.map(({ name, server }) => ({
          type: 'stdio' as const,
          name,
          command: absoluteCommand(server.command),
          args: server.args,
          env: Object.entries(server.env).map(([key, value]) => ({ name: key, value })),
        })),
        ...(agent.system_prompt
          ? { systemPrompt: { mode: 'override', content: [{ type: 'text', text: agent.system_prompt }] } }
          : {}),
        _meta: sessionMeta(agent, job.extraServers?.map((e) => e.name) ?? []),
      }),
    )
    let currentOptions = session.configOptions ?? []
    if (agent.type === 'claude-code') {
      // "auto" mode has a classifier decide about tool calls, and sometimes it gives no verdict
      const mode = currentOptions.find((o) => o.configId === 'mode')
      if (mode && mode.currentValue !== 'default' && !agent.config_options?.mode) {
        const updated = await alive(client.setConfigOption(session.sessionId, mode.configId, 'default'))
        currentOptions = updated.configOptions ?? currentOptions
      }
    }
    if (agent.model) {
      currentOptions = await alive(selectModel(client, { ...session, configOptions: currentOptions }, agent.model))
    }
    if (agent.config_options && Object.keys(agent.config_options).length > 0) {
      currentOptions = await alive(applyConfigOptions(client, session.sessionId, currentOptions, agent.config_options))
    }
    log({ type: 'session', agent: info.info, commands: session.availableCommands?.map((c) => c.name) })

    clearTimeout(timer)
    startedAt = performance.now()
    const prompts = [...job.prompts]
    const images = client.agentCapabilities?.session?.prompt?.image ? (job.images ?? []) : []
    if (job.images?.length) log({ type: 'images', attached: images.length, offered: job.images.length })
    // A turn whose tokens can't be split leaves the run without usage, not with a part of it
    let usageUnknown = false
    for (let turn = 0; turn < prompts.length; turn++) {
      const prompt = prompts[turn]!
      const content: string | ContentBlock[] =
        turn === 0 && images.length > 0
          ? [
              { type: 'text', text: prompt },
              ...images.flatMap((img): ContentBlock[] => [
                { type: 'text', text: `${img.name}:` },
                { type: 'image', mimeType: img.mimeType, data: img.data },
              ]),
            ]
          : prompt
      let limit: string | undefined
      const stop = (reason: string) => {
        if (limit) return
        limit = reason
        void client.cancel(session.sessionId).catch(() => {})
        // An agent that ignores the cancel doesn't hold up the rest
        clearTimeout(timer)
        timer = setTimeout(() => closed?.(new Error(`still running 30 s after ${reason}`)), 30_000)
      }
      timer = setTimeout(() => stop('turn_timeout'), limits.turn_timeout * 1000)
      stopTurn = stop
      const started = new Map<string, number>()
      const took = new Map<string, number>()
      // Not in the collected calls: what a digest needs to know which files a call touched
      const kinds = new Map<string, string>()
      const locations = new Map<string, Set<string>>()
      let perSpec = false
      log({ type: 'prompt', turn, text: prompt })
      const summary = await alive(
        client.prompt(session.sessionId, content, {
          onUpdate: (update) => {
            if (update.sessionUpdate === 'usage_update') {
              if (update.cost?.currency === 'USD') out.cost_usd = update.cost.amount
            } else if (update.sessionUpdate === 'token_usage') {
              perSpec = true
            } else if (update.sessionUpdate === 'tool_call_update') {
              const id = update.toolCallId
              if (update.kind) kinds.set(id, update.kind)
              for (const l of update.locations ?? []) {
                const set = locations.get(id) ?? new Set<string>()
                set.add(l.path)
                locations.set(id, set)
              }
              const now = performance.now()
              if (!started.has(id)) started.set(id, now)
              if (update.status === 'completed' || update.status === 'failed') {
                took.set(id, Math.round(now - (started.get(id) ?? now)))
              }
              if (started.size > limits.max_tool_calls) stop('max_tool_calls')
            }
            // The answer is logged whole below, the commands with the session
            if (!/_chunk$|^available_commands/.test(update.sessionUpdate))
              log({ type: 'update', turn, update: loggable(update) })
          },
        }),
      )
      clearTimeout(timer)
      stopTurn = undefined
      const stopped = limit ?? (summary.stopReason === 'end_turn' ? 'done' : summary.stopReason)
      log({ type: 'answer', turn, text: summary.text, thoughts: summary.thoughts, stopped, usage: summary.usage })
      out.turns.push({ prompt, answer: summary.text, stopped })
      for (const call of summary.toolCalls) {
        out.tool_calls.push({
          turn,
          name: call.name ?? call.title,
          input: call.rawInput ?? null,
          output: outputText(call),
          status: call.status,
          duration_ms: took.get(call.toolCallId),
          ...(kinds.has(call.toolCallId) ? { kind: kinds.get(call.toolCallId) } : {}),
          ...(locations.has(call.toolCallId) ? { locations: [...(locations.get(call.toolCallId) ?? [])] } : {}),
        })
      }
      if (!usageUnknown) {
        const u = summary.usage ? evalUsage(summary.usage, perSpec) : null
        const sum: EvalUsage = out.usage ?? {
          input_tokens: 0,
          output_tokens: 0,
          cached_read_tokens: 0,
          cached_write_tokens: 0,
        }
        if (u) {
          out.usage = {
            input_tokens: sum.input_tokens + u.input_tokens,
            output_tokens: sum.output_tokens + u.output_tokens,
            cached_read_tokens: sum.cached_read_tokens + u.cached_read_tokens,
            cached_write_tokens: sum.cached_write_tokens + u.cached_write_tokens,
          }
        } else {
          usageUnknown = true
          out.usage = null
        }
      }
      out.stopped = stopped
      if (stopped === 'error') throw new Error(summary.text || 'the agent reports an error')
      // A used up quota or a missing login often comes as a normal answer from an agent that did nothing
      const generated = summary.usage?.outputTokens ?? summary.usage?.totalTokens
      if (stopped === 'done' && summary.toolCalls.length === 0 && generated === 0) {
        throw new Error(`the model was not used: ${summary.text.slice(0, 500) || '(no answer)'}`)
      }
      if (stopped !== 'done') break
      if (turn === prompts.length - 1 && job.followUp) {
        const next = await job.followUp(summary.text)
        if (next) prompts.push(next)
      }
    }
  } catch (err) {
    out.stopped = 'error'
    const message = err instanceof Error ? err.message : String(err)
    out.error = stderr.trim() ? `${message}\n${stderr.trim().slice(-1500)}` : message
    log({ type: 'error', error: out.error })
  } finally {
    clearTimeout(timer)
    job.signal?.removeEventListener('abort', onAbort)
    job.stopSignal?.removeEventListener('abort', onStop)
    if (startedAt !== undefined) out.duration_ms = Math.round(performance.now() - startedAt)
    closed = undefined
    client.dispose()
    const exited = await Promise.race([
      transport.exited.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), 5000)
      }),
    ])
    clearTimeout(timer)
    if (!exited && transport.pid) {
      try {
        process.kill(transport.pid, 'SIGKILL')
      } catch {
        // Process already exited
      }
      await Promise.race([
        transport.exited,
        new Promise((resolve) => {
          timer = setTimeout(resolve, 1000)
        }),
      ])
      clearTimeout(timer)
    }
  }
  return out
}
