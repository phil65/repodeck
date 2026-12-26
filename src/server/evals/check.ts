import { spawn } from 'node:child_process'
import { z } from 'zod'
import { onCommandEnd } from '../command-output'
import { killGroup } from './kill-group'
import { type EvalCheck, type EvalCriterion, evalCheckSchema } from '../../lib/eval-schema'

const outputSchema = z.object({ checks: z.array(evalCheckSchema).min(1) })

export class CheckAbortedError extends Error {
  constructor(description: string) {
    super(`check "${description}" was interrupted`)
    this.name = 'CheckAbortedError'
  }
}

interface CheckContext {
  taskDir: string
  runFile: string
  workDir: string
  signal?: AbortSignal
}

export interface ShellResult {
  code: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  /** Ended by the signal */
  aborted: boolean
}

/**
 * A shell command in `cwd` with extra environment, in its own process group, so a time limit (or
 * the signal) also ends what the shell started.
 */
export function runShell(
  command: string,
  options: {
    cwd: string
    env: Record<string, string>
    timeoutS: number
    signal?: AbortSignal
    /** Keep only this many last characters of stdout (a check needs all of it: its last line) */
    stdoutTail?: number
  },
): Promise<ShellResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, {
      cwd: options.cwd,
      shell: true,
      detached: true,
      env: { ...process.env, ...options.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let aborted = false
    child.stdout.on('data', (c: Buffer) => {
      stdout += c.toString()
      if (options.stdoutTail !== undefined && stdout.length > options.stdoutTail)
        stdout = stdout.slice(-options.stdoutTail)
    })
    child.stderr.on('data', (c: Buffer) => {
      stderr = (stderr + c.toString()).slice(-4000)
    })
    const timer = setTimeout(() => {
      timedOut = true
      killGroup(child, 'SIGKILL')
    }, options.timeoutS * 1000)
    const onAbort = () => {
      aborted = true
      killGroup(child, 'SIGKILL')
    }
    if (options.signal?.aborted) onAbort()
    else options.signal?.addEventListener('abort', onAbort, { once: true })
    const done = () => {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
    }
    child.on('error', (err) => {
      done()
      reject(err)
    })
    // The time limit is for the command, not for the rest of its output
    child.on('exit', () => clearTimeout(timer))
    onCommandEnd(child, (code) => {
      done()
      resolve({ code, stdout, stderr, timedOut, aborted })
    })
  })
}

const runCommand = (criterion: EvalCriterion, ctx: CheckContext) =>
  runShell(criterion.command, {
    cwd: ctx.taskDir,
    env: { EVAL_RUN: ctx.runFile, EVAL_WORKDIR: ctx.workDir },
    timeoutS: criterion.timeout,
    signal: ctx.signal,
  })

/** Runs one criterion. Throws if the check itself broke: that is no verdict about the agent. */
export async function runCriterion(criterion: EvalCriterion, ctx: CheckContext): Promise<EvalCheck[]> {
  const { code, stdout, stderr, timedOut, aborted } = await runCommand(criterion, ctx)
  if (aborted) throw new CheckAbortedError(criterion.description)
  const tail = (stderr.trim() || stdout.trim()).slice(-1500)
  const broken = (why: string) => new Error(`check "${criterion.description}" ${why}${tail ? `\n${tail}` : ''}`)
  if (timedOut) throw broken(`took longer than ${criterion.timeout} s`)
  if (criterion.json) {
    let parsed: unknown
    try {
      parsed = JSON.parse(stdout.trim().split('\n').at(-1) ?? '')
    } catch {
      throw broken(`printed no JSON (exit code ${code})`)
    }
    const result = outputSchema.safeParse(parsed)
    if (!result.success) throw broken('printed JSON without a list of checks')
    return result.data.checks
  }
  if (code !== 0 && code !== 1) throw broken(`ended with exit code ${code}`)
  return [{ name: criterion.description, pass: code === 0, ...(code ? { detail: tail } : {}) }]
}
