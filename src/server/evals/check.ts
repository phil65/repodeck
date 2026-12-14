import { spawn } from 'node:child_process'
import { z } from 'zod'
import { killGroup } from './kill-group'
import { type EvalCheck, type EvalCriterion, evalCheckSchema } from '../../lib/eval-schema'

const outputSchema = z.object({ checks: z.array(evalCheckSchema).min(1) })

interface CheckContext {
  taskDir: string
  runFile: string
  workDir: string
}

function runCommand(criterion: EvalCriterion, ctx: CheckContext) {
  return new Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }>(
    (resolve, reject) => {
      const child = spawn(criterion.command, {
        cwd: ctx.taskDir,
        shell: true,
        detached: true, // its own process group, so a time limit also ends what the shell started
        env: { ...process.env, EVAL_RUN: ctx.runFile, EVAL_WORKDIR: ctx.workDir },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let stdout = ''
      let stderr = ''
      let timedOut = false
      child.stdout.on('data', (c: Buffer) => {
        stdout += c.toString()
      })
      child.stderr.on('data', (c: Buffer) => {
        stderr = (stderr + c.toString()).slice(-4000)
      })
      const timer = setTimeout(() => {
        timedOut = true
        killGroup(child, 'SIGKILL')
      }, criterion.timeout * 1000)
      child.on('error', (err) => {
        clearTimeout(timer)
        reject(err)
      })
      child.on('close', (code) => {
        clearTimeout(timer)
        resolve({ code, stdout, stderr, timedOut })
      })
    },
  )
}

/** Runs one criterion. Throws if the check itself broke: that is no verdict about the agent. */
export async function runCriterion(criterion: EvalCriterion, ctx: CheckContext): Promise<EvalCheck[]> {
  const { code, stdout, stderr, timedOut } = await runCommand(criterion, ctx)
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
