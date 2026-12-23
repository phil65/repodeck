import fs from 'node:fs/promises'
import path from 'node:path'
import { ARTIFACTS_WARN_BYTES, formatBytes } from '../../lib/eval-artifacts'
import type { EvalArtifact } from '../../lib/eval-schema'
import { runShell } from './check'
import { ARTIFACTS_DIR, listArtifacts, RUN_FILE, recordArtifacts } from './digest'
import type { PlannedRun } from './plan'

/**
 * A task's `post_run` commands: after a run is graded they make artifacts of it (images,
 * animations, video) in `<run>/artifacts/`, which compaction keeps. They never change the run's
 * status or checks; a failure is recorded in the digest as `artifacts_error`, and what a command
 * wrote before it failed stays.
 */

export interface PostRunOutcome {
  /** What `artifacts/` holds now */
  artifacts: EvalArtifact[]
  /** One line or more per failed command; null: all went through */
  error: string | null
}

/** Whether a run's folder has any artifact yet. */
export async function hasArtifacts(dir: string): Promise<boolean> {
  return ((await listArtifacts(dir))?.length ?? 0) > 0
}

/**
 * Runs the task's post_run commands for a run that has its run file, one after the other, in a
 * fresh `artifacts/` (what an earlier attempt left goes), and records the artifacts in its digest.
 * Interrupted by the signal, it leaves no artifacts and no error, so the run is picked up again.
 * Null: the task has none.
 */
export async function makeArtifacts(planned: PlannedRun, signal?: AbortSignal): Promise<PostRunOutcome | null> {
  const hooks = planned.task.task.post_run
  if (hooks.length === 0) return null
  const folder = path.join(planned.dir, ARTIFACTS_DIR)
  // A link is removed, not followed
  await fs.rm(folder, { recursive: true, force: true })
  await fs.mkdir(folder)
  const env = {
    EVAL_RUN: path.join(planned.dir, RUN_FILE),
    EVAL_WORKDIR: path.join(planned.dir, 'work'),
    EVAL_ARTIFACTS: folder,
  }
  const errors: string[] = []
  for (const hook of hooks) {
    if (signal?.aborted) break
    try {
      const r = await runShell(hook.command, {
        cwd: planned.task.dir,
        env,
        timeoutS: hook.timeout,
        signal,
        stdoutTail: 4000,
      })
      if (r.aborted) break
      const tail = (r.stderr.trim() || r.stdout.trim()).slice(-600)
      const why = r.timedOut
        ? `took longer than ${hook.timeout} s`
        : r.code !== 0
          ? `ended with exit code ${r.code}`
          : null
      if (why) errors.push(`post_run "${hook.description}" ${why}${tail ? `\n${tail}` : ''}`)
    } catch (err) {
      errors.push(`post_run "${hook.description}" did not start: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  if (signal?.aborted) {
    // Half made: nothing stays, the next `eval artifacts` or run makes them again
    await fs.rm(folder, { recursive: true, force: true })
    await recordArtifacts(planned.dir, null)
    return { artifacts: [], error: 'stopped: no artifacts kept' }
  }
  const error = errors.length ? errors.join('\n') : null
  const digest = await recordArtifacts(planned.dir, error)
  return { artifacts: digest?.artifacts ?? [], error }
}

/** What the runner prints after post_run: each artifact with its size, a warning over the soft limit. */
export function describeArtifacts(outcome: PostRunOutcome): string[] {
  const total = outcome.artifacts.reduce((a, f) => a + f.bytes, 0)
  const lines = [
    outcome.artifacts.length
      ? `  artifacts: ${outcome.artifacts.map((f) => `${f.name} ${formatBytes(f.bytes)}`).join(', ')}${outcome.artifacts.length > 1 ? ` (${formatBytes(total)})` : ''}`
      : '  artifacts: none made',
  ]
  if (total > ARTIFACTS_WARN_BYTES) {
    lines.push(
      `  warning: ${formatBytes(total)} of artifacts for one run (over ${formatBytes(ARTIFACTS_WARN_BYTES)}; they are kept for good)`,
    )
  }
  if (outcome.error) lines.push(outcome.error.replace(/^/gm, '    '))
  return lines
}
