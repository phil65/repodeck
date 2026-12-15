#!/usr/bin/env bun
/**
 * A stdio MCP server in front of another one, for evals of changed tool texts (docs/evals.md):
 *
 *   bun scripts/mcp-overrides.ts <overrides.yaml> -- <command> [args...]
 *
 * Every message goes through unchanged, except the answers to the client's `initialize` (the
 * instructions) and `tools/list` (tool and parameter descriptions). An overridden tool or parameter
 * the server lacks ends the proxy with an error on stderr, so a typo can't silently do nothing.
 */
import { spawn } from 'node:child_process'
import os from 'node:os'
import readline from 'node:readline'
import type { EvalOverrides } from '../src/lib/eval-schema'
import { killGroup } from '../src/server/evals/kill-group'
import { loadOverrides, missingTools, overrideInitialize, overrideTools } from '../src/server/evals/overrides'

type Message = Record<string, unknown>
type Tracked = 'initialize' | 'tools/list'

const PREFIX = 'mcp-overrides:'

/** Leaves once stdout and stderr have drained. */
function exit(code: number, message?: string): void {
  if (message) process.stderr.write(`${PREFIX} ${message}\n`)
  process.stdout.write('', () => process.stderr.write('', () => process.exit(code)))
}

const argv = process.argv.slice(2)
if (argv.length < 3 || argv[1] !== '--') {
  process.stderr.write('usage: mcp-overrides <overrides.yaml> -- <command> [args...]\n')
  process.exit(2)
}
const [file, , command, ...args] = argv as [string, string, string, ...string[]]

let overrides: EvalOverrides
try {
  overrides = await loadOverrides(file)
} catch (err) {
  process.stderr.write(`${PREFIX} ${err instanceof Error ? err.message : String(err)}\n`)
  process.exit(1)
}

const child = spawn(command, args, {
  stdio: ['pipe', 'pipe', 'inherit'],
  // Its own process group: npx and uvx start the real server as a grandchild
  detached: true,
})
let stopping = false
let failed = false
child.on('error', (err) => {
  failed = true
  exit(1, `can't start ${command}: ${err.message}`)
})
child.on('close', (code, signal) => {
  if (failed) return
  exit(code ?? 128 + (signal ? (os.constants.signals[signal] ?? 0) : 0))
})
child.stdin.on('error', () => {}) // its exit says why
process.on('exit', () => killGroup(child, 'SIGKILL'))

/** Ends the server and what it started; the proxy follows when it is gone. */
function stop(graceMs: number) {
  if (stopping) {
    // Asked again (a signal after stdin closed): don't wait for the grace period
    if (graceMs === 0) killGroup(child, 'SIGTERM')
    return
  }
  stopping = true
  child.stdin.end()
  const term = setTimeout(() => killGroup(child, 'SIGTERM'), graceMs)
  const kill = setTimeout(() => killGroup(child, 'SIGKILL'), graceMs + 2000)
  child.once('close', () => {
    clearTimeout(term)
    clearTimeout(kill)
  })
}
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(signal, () => stop(0))

function fatal(message: string): void {
  failed = true
  killGroup(child, 'SIGKILL')
  exit(1, message)
}

/** Client requests whose answers get changed, by JSON of their id. */
const tracked = new Map<string, Tracked>()
/**
 * Every tool name listed in this session. Checked at the end of each list: pages of lists that
 * overlap (a client that starts again) can't make a tool look missing.
 */
const listed = new Set<string>()

const isObject = (v: unknown): v is Message => typeof v === 'object' && v !== null && !Array.isArray(v)

function track(msg: unknown) {
  if (!isObject(msg) || msg.id === undefined || msg.id === null || typeof msg.method !== 'string') return
  const key = JSON.stringify(msg.id)
  if (msg.method === 'initialize' || msg.method === 'tools/list') tracked.set(key, msg.method)
  // A reused id (after a cancelled request) is another request now
  else tracked.delete(key)
}

/** The changed answer, or the same object if it is no answer to a tracked request. */
function rewrite(msg: unknown): unknown {
  if (!isObject(msg) || 'method' in msg || msg.id === undefined) return msg
  const key = JSON.stringify(msg.id)
  const kind = tracked.get(key)
  if (!kind) return msg
  tracked.delete(key)
  if (!isObject(msg.result)) return msg // an error answer
  if (kind === 'initialize') return { ...msg, result: overrideInitialize(msg.result, overrides) }
  const tools = Array.isArray(msg.result.tools) ? msg.result.tools : []
  for (const tool of tools) if (isObject(tool) && typeof tool.name === 'string') listed.add(tool.name)
  const changed = overrideTools(tools, overrides)
  if (!msg.result.nextCursor) {
    const missing = missingTools(overrides, listed)
    if (missing.length > 0) {
      throw new Error(`the server has no tool ${missing.map((n) => `"${n}"`).join(', ')}`)
    }
  }
  return { ...msg, result: { ...msg.result, tools: changed } }
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return
  try {
    const msg: unknown = JSON.parse(line)
    if (Array.isArray(msg)) msg.forEach(track)
    else track(msg)
  } catch {
    // Not JSON: the server answers that itself
  }
  child.stdin.write(`${line}\n`)
})
process.stdin.on('end', () => stop(1000))

readline.createInterface({ input: child.stdout }).on('line', (line) => {
  if (failed) return
  let msg: unknown
  try {
    msg = JSON.parse(line)
  } catch {
    // Log output: stdout carries only protocol messages
    process.stderr.write(`${line}\n`)
    return
  }
  let out: unknown
  try {
    out = Array.isArray(msg) ? msg.map(rewrite) : rewrite(msg)
  } catch (err) {
    fatal(`${file}: ${err instanceof Error ? err.message : String(err)}`)
    return
  }
  const same = Array.isArray(msg) && Array.isArray(out) ? out.every((m, i) => m === msg[i]) : out === msg
  process.stdout.write(same ? `${line}\n` : `${JSON.stringify(out)}\n`)
})
