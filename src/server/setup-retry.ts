import { spawn } from 'node:child_process'
import { onCommandEnd, outputTail } from './command-output'
import { readRepoManifest } from './watchers'

const SETUP_TIMEOUT_MS = 5 * 60_000

interface CommandResult {
  ok: boolean
  cmd: string
  output: string
  durationMs: number
}

function runSetup(repoPath: string, setup: string): Promise<{ ok: boolean; output: string }> {
  // The environment RepoDeck runs in is not the one of the repo
  const { VIRTUAL_ENV: _, ...env } = process.env
  const output = outputTail(4000)
  return new Promise((resolve) => {
    const child = spawn('bash', ['-lc', setup], {
      cwd: repoPath,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...env, GIT_TERMINAL_PROMPT: '0', NO_COLOR: '1' },
    })
    let isLate = false
    const timer = setTimeout(() => {
      isLate = true
      try {
        // With what it started
        if (child.pid) process.kill(-child.pid, 'SIGKILL')
      } catch {
        // It has ended
      }
    }, SETUP_TIMEOUT_MS)
    const finish = (ok: boolean, note = '') => {
      clearTimeout(timer)
      resolve({ ok, output: [output.toString(), note].filter(Boolean).join('\n') })
    }
    child.stdout.on('data', (chunk: Buffer) => output.append(chunk.toString('utf8')))
    child.stderr.on('data', (chunk: Buffer) => output.append(chunk.toString('utf8')))
    child.on('error', (err) => finish(false, err.message))
    onCommandEnd(child, (code) => {
      if (isLate) finish(false, `took longer than ${SETUP_TIMEOUT_MS / 60_000} min`)
      else finish(code === 0, code === 0 ? '' : `failed (exit ${code ?? 'by signal'})`)
    })
  })
}

const setupOf = async (repoPath: string) => (await readRepoManifest(repoPath)).manifest?.bump?.setup

/** Names the repo's `setup` under a failed dry-run, which only looks and so must not run it. */
export async function withSetupHint<T extends CommandResult>(repoPath: string, result: T): Promise<T> {
  const setup = result.ok ? undefined : await setupOf(repoPath)
  if (!setup) return result
  return {
    ...result,
    output: `${result.output}\n\nThis repo has a setup, which a dry-run does not run: ${setup}\nAn update runs it if it fails without.`,
  }
}

/**
 * Runs an update in the owner's checkout. If it fails, the repo's `[bump]` `setup` runs and
 * the command gets one more try: the files the setup makes can be missing or be from an older commit.
 * A checkout where the command works is left alone.
 */
export async function withSetupRetry<T extends CommandResult>(repoPath: string, command: () => Promise<T>): Promise<T> {
  const first = await command()
  if (first.ok) return first
  const setup = await setupOf(repoPath)
  if (!setup) return first

  const t0 = Date.now()
  const { ok, output } = await runSetup(repoPath, setup)
  const setupMs = Date.now() - t0
  if (!ok) {
    return {
      ...first,
      durationMs: first.durationMs + setupMs,
      output: `${first.output}\n\n$ ${setup}\n${output}`,
    }
  }
  const second = await command()
  return {
    ...second,
    cmd: `${setup} && ${second.cmd}`,
    durationMs: first.durationMs + setupMs + second.durationMs,
  }
}
