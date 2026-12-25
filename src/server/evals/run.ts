import { appendFileSync } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { digestMetrics } from '../../lib/eval-metrics'
import { delegationLimits, type EvalDelegate, type EvalDigest, type EvalRun } from '../../lib/eval-schema'
import {
  type AdaptiveConfig,
  type CellState,
  describeDecision,
  type RepeatDecision,
  repeatDecisions,
  type VerdictRun,
} from '../../lib/eval-stats'
import { type AgentOutcome, runAgent } from './agent'
import { CheckAbortedError, runCriterion } from './check'
import { startDelegation, totalsWithDelegates } from './delegation'
import { compactableBytes, compactRun, makeDigest, readDigest, readFullRun, RUN_FILE, writeDigest } from './digest'
import { acquireExperimentLock } from './lock'
import { type ProbedServer, probeMcpServer } from './mcp-probe'
import { type EvalPlan, maxRepeats, type PlannedRun } from './plan'
import { hasArtifacts, makeArtifacts, type PostRunOutcome } from './post-run'

/** What has to happen for a planned run, given what is on disk. */
export type RunState = 'run' | 'grade' | 'done' | 'changed'

const WORK_DIR = 'work'

/** The full run file; null when not run, or compacted (then only its digest is left). */
export const readRun = readFullRun

/** The run file and its digest, which everything but grading and the conversation view reads. */
async function writeRun(dir: string, run: EvalRun): Promise<void> {
  const file = path.join(dir, RUN_FILE)
  await fs.writeFile(`${file}.tmp`, `${JSON.stringify(run, null, 2)}\n`)
  await fs.rename(`${file}.tmp`, file)
  await writeDigest(dir, run)
}

/** What decides a run's state: its digest has it, so does the run file. */
type RunRecord = Pick<EvalDigest, 'stopped' | 'run_hash' | 'status' | 'check_hash'> & { compacted_at?: string }

/**
 * Finished runs stay. A run the runner or agent broke is done again, one whose check changed (or
 * broke) is only graded again, and `changed` means the agent would get something else now. A
 * compacted run has nothing left to grade: it keeps the verdict of the check it had.
 */
export function runState(planned: PlannedRun, run: RunRecord | null): RunState {
  if (!run) return 'run'
  if (run.stopped === 'error') return 'run'
  if (run.run_hash !== planned.runHash) return 'changed'
  if (run.status === 'error' || run.status === 'ungraded') return 'grade'
  return run.check_hash === planned.task.checkHash || run.compacted_at ? 'done' : 'grade'
}

async function grade(planned: PlannedRun, run: EvalRun, signal?: AbortSignal): Promise<EvalRun> {
  const graded: EvalRun = { ...run, check_hash: planned.task.checkHash, checks: [], status: 'ungraded' }
  delete graded.error
  await writeRun(planned.dir, graded)
  const ctx = {
    taskDir: planned.task.dir,
    runFile: path.join(planned.dir, RUN_FILE),
    workDir: path.join(planned.dir, WORK_DIR),
    signal,
  }
  try {
    for (const criterion of planned.task.task.success_criteria) {
      if (signal?.aborted) return graded
      graded.checks.push(...(await runCriterion(criterion, ctx)))
    }
    graded.status = graded.checks.every((c) => c.pass) ? 'passed' : 'failed'
  } catch (err) {
    if (err instanceof CheckAbortedError || signal?.aborted) {
      // Leave ungraded so the next `eval run` grades it without re-running the agent.
      return graded
    }
    graded.status = 'error'
    graded.error = err instanceof Error ? err.message : String(err)
  }
  await writeRun(planned.dir, graded)
  return graded
}

async function execute(
  plan: EvalPlan,
  planned: PlannedRun,
  probed: ProbedServer | Error,
  signal?: AbortSignal,
): Promise<EvalRun> {
  const { task, server, agent } = planned
  await fs.rm(planned.dir, { recursive: true, force: true })
  await fs.mkdir(planned.dir, { recursive: true })
  const startedAt = new Date().toISOString()
  // oxlint-disable-next-line prefer-const -- record() reads it before it is set when the probe failed
  let workDir: string | undefined
  const record = (outcome: AgentOutcome): EvalRun => ({
    format: 1,
    experiment_id: plan.experiment.experiment_id,
    task_id: task.task.task_id,
    server_id: server.id,
    variant_id: planned.variantId,
    repeat: planned.repeat,
    run_hash: planned.runHash,
    check_hash: task.checkHash,
    status: outcome.stopped === 'error' ? 'error' : 'ungraded',
    started_at: startedAt,
    ...(workDir ? { work_dir: workDir } : {}),
    server: probed instanceof Error ? { tools: [], tools_hash: '' } : probed,
    checks: [],
    ...outcome,
  })
  if (probed instanceof Error) {
    const run = record({
      stopped: 'error',
      error: probed.message,
      duration_ms: 0,
      agent: { type: agent.type, model: agent.model },
      turns: [],
      tool_calls: [],
      usage: null,
      cost_usd: null,
    })
    await writeRun(planned.dir, run)
    return run
  }

  // Outside the repo and the home folder: no AGENTS.md, task or check above it for the agent to find
  workDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-eval-')))
  const logFile = path.join(planned.dir, 'log.jsonl')
  const serverName = plan.experiment.server_name
  let delegation: Awaited<ReturnType<typeof startDelegation>> | undefined
  try {
    if (task.task.start)
      await fs.cp(path.join(task.dir, task.task.start), workDir, { recursive: true, verbatimSymlinks: true })
    let turn = 0
    const limits = delegationLimits(task.task)
    if (limits) {
      delegation = await startDelegation({
        limits,
        agent,
        server,
        serverName,
        workDir,
        runLimits: task.task.run_limits,
        runDir: planned.dir,
        turn: () => turn,
        signal,
      })
    }
    const t0 = performance.now()
    let outcome = await runAgent({
      agent,
      workDir,
      server,
      serverName,
      ...(delegation ? { extraServers: [delegation.extraServer] } : {}),
      prompts: [task.task.initial_prompt, ...task.task.turns],
      limits: task.task.run_limits,
      log: (entry) => {
        if (entry.type === 'prompt' && typeof entry.turn === 'number') turn = entry.turn
        const ms = Math.round(performance.now() - t0)
        // Sync: in order, and there even if this process ends in the middle of a run
        appendFileSync(logFile, `${JSON.stringify({ ms, ...entry })}\n`)
      },
      signal,
    })
    // Subagents end with the run, before its folder is copied and graded
    let delegates: EvalDelegate[] | undefined
    if (delegation) {
      const close = delegation.close
      delegation = undefined
      delegates = await close()
      outcome = { ...outcome, ...totalsWithDelegates(outcome, delegates) }
    }
    await fs.cp(workDir, path.join(planned.dir, WORK_DIR), { recursive: true, verbatimSymlinks: true })
    const run: EvalRun = { ...record(outcome), ...(delegates ? { delegates } : {}) }
    await writeRun(planned.dir, run)
    return run.status === 'error' || signal?.aborted ? run : await grade(planned, run, signal)
  } finally {
    // Something threw before the performer was done: its subagents end too
    if (delegation) await delegation.close().catch(() => {})
    await fs.rm(workDir, { recursive: true, force: true })
  }
}

/** A planned run and what is on disk for it: its digest (also of a compacted run). */
export interface RunItem {
  planned: PlannedRun
  run: EvalDigest | null
  state: RunState
}

export async function readItems(plan: EvalPlan): Promise<RunItem[]> {
  return Promise.all(
    plan.runs.map(async (planned) => {
      const run = await readDigest(planned.dir)
      return { planned, run, state: runState(planned, run) }
    }),
  )
}

const cellKey = (taskId: string, variantId: string) => `${taskId}\u0000${variantId}`
const itemCell = ({ planned }: RunItem) => cellKey(planned.task.task.task_id, planned.variantId)

/**
 * The runs that are part of the experiment now: every repeat up to `repeats`, and an adaptive
 * repeat of a task and agent on all its servers once one of its runs exists (so a broken or
 * missing one of a started round is done again).
 */
export function experimentItems(plan: EvalPlan, items: readonly RunItem[]): RunItem[] {
  const started = new Set(items.filter((i) => i.run !== null).map((i) => `${itemCell(i)}\u0000${i.planned.repeat}`))
  return items.filter(
    (i) => i.planned.repeat <= plan.experiment.repeats || started.has(`${itemCell(i)}\u0000${i.planned.repeat}`),
  )
}

/** The finished, graded runs, as verdicts read them. */
export function finishedRuns(items: readonly RunItem[]): VerdictRun[] {
  return items.map(verdictRun).filter((r) => r.state !== 'open')
}

/** A run as verdicts read it: `passed` or `failed` when done, else `open`. */
export function verdictRun({ planned, run, state }: RunItem): VerdictRun {
  const finished = run && state === 'done' && (run.status === 'passed' || run.status === 'failed')
  return {
    taskId: planned.task.task.task_id,
    serverId: planned.server.id,
    variantId: planned.variantId,
    repeat: planned.repeat,
    state: finished ? run.status : 'open',
    metrics: finished ? digestMetrics(run) : null,
  }
}

/** Adaptive repeats compare every server with the first one. */
export function adaptiveConfig(plan: EvalPlan): AdaptiveConfig {
  const { experiment } = plan
  return { servers: experiment.servers.map((s) => s.id), watch: experiment.watch, maxRepeats: maxRepeats(experiment) }
}

/** Each task and agent: verdicts over all its finished runs, and whether it gets another repeat. */
export function adaptiveDecisions(plan: EvalPlan, items: readonly RunItem[]): RepeatDecision[] {
  const current = experimentItems(plan, items)
  const cells = new Map<string, CellState>()
  for (const item of current) {
    const key = itemCell(item)
    const cell = cells.get(key) ?? {
      taskId: item.planned.task.task.task_id,
      variantId: item.planned.variantId,
      repeats: plan.experiment.repeats,
      open: 0,
    }
    cell.repeats = Math.max(cell.repeats, item.planned.repeat)
    if (item.state !== 'done') cell.open++
    cells.set(key, cell)
  }
  return repeatDecisions(finishedRuns(current), [...cells.values()], adaptiveConfig(plan))
}

/** Adaptive repeats in short: what the next round adds, and a line per task and agent. */
export function adaptiveSummary(plan: EvalPlan, items: readonly RunItem[]) {
  const config = adaptiveConfig(plan)
  const decisions = plan.experiment.servers.length > 1 ? adaptiveDecisions(plan, items) : []
  const adding = decisions.filter((d) => d.add)
  return {
    decisions,
    /** Runs the next round starts (once nothing else is open) */
    nextRuns: adding.length * config.servers.length,
    unclear: decisions.filter((d) => d.unclear).length,
    waiting: decisions.filter((d) => d.unclear && d.open > 0).length,
    atMax: decisions.filter((d) => d.unclear && d.open === 0 && !d.add).length,
    lines: decisions.map((d) => describeDecision(d, config)),
  }
}

export interface RunOptions {
  /** Grade finished runs again, for a check that uses code outside its task folder. */
  regrade?: boolean
  signal?: AbortSignal
  onStart?: (planned: PlannedRun, state: RunState) => void
  onDone?: (planned: PlannedRun, run: EvalRun) => void
  /** Something the runner skipped, e.g. compacted runs `regrade` can't grade */
  onNote?: (note: string) => void
  /** Adaptive repeats: what a round decided, before it starts its runs */
  onRound?: (decisions: RepeatDecision[]) => void
  /** A run's post_run commands are done */
  onArtifacts?: (planned: PlannedRun, outcome: PostRunOutcome) => void
}

/**
 * Does what is missing of an experiment, one run at a time: the runs up to `repeats` (and of
 * started adaptive repeats), then with `max_repeats` rounds of one more repeat for each task and
 * agent whose watched verdicts are still unclear, on all its servers, so the comparison stays
 * paired by repeat. Each run is tried once per call: a broken one blocks its cell until the next.
 */
export async function runExperiment(plan: EvalPlan, options: RunOptions = {}): Promise<void> {
  const release = await acquireExperimentLock(plan.resultsDir)
  try {
    const items = await readItems(plan)
    if (options.regrade) {
      let compacted = 0
      for (const item of items) {
        if (item.state !== 'done') continue
        if (item.run?.compacted_at) compacted++
        else item.state = 'grade'
      }
      if (compacted) {
        options.onNote?.(
          `--regrade skips ${compacted} compacted runs: their run files are gone, they keep their verdict`,
        )
      }
    }
    const changed = items.filter((t) => t.state === 'changed')
    if (changed.length > 0) {
      throw new Error(
        `${changed.length} finished runs were made with another prompt, limit, server or agent. Give the experiment a new experiment_id, or move ${plan.resultsDir} away`,
      )
    }
    const probes = new Map<string, ProbedServer | Error>()
    const tried = new Set<RunItem>()
    const doItem = async (item: RunItem) => {
      tried.add(item)
      const { planned, state, run } = item
      options.onStart?.(planned, state)
      let result: EvalRun
      if (state === 'grade' && run) {
        const full = await readFullRun(planned.dir)
        if (!full) {
          // Compacted in the meantime: nothing to grade, it keeps its verdict
          options.onNote?.(`${planned.dir}: compacted, can't be graded again`)
          item.run = await readDigest(planned.dir)
          item.state = runState(planned, item.run)
          return
        }
        result = await grade(planned, full, options.signal)
      } else {
        const { server } = planned
        let probed = probes.get(server.id)
        if (!probed) {
          probed = await probeMcpServer(server, os.tmpdir(), options.signal).catch((err: Error) => err)
          probes.set(server.id, probed)
        }
        if (options.signal?.aborted) return
        result = await execute(plan, planned, probed, options.signal)
      }
      item.run = makeDigest(result)
      item.state = runState(planned, item.run)
      options.onDone?.(planned, result)
      // Artifacts of a graded run: a new run always, a graded-again one only if it has none
      if ((result.status === 'passed' || result.status === 'failed') && !options.signal?.aborted) {
        if (state === 'grade' && (await hasArtifacts(planned.dir))) return
        const outcome = await makeArtifacts(planned, options.signal)
        if (outcome) options.onArtifacts?.(planned, outcome)
      }
    }

    const adaptive = maxRepeats(plan.experiment) > plan.experiment.repeats && plan.experiment.servers.length > 1
    for (;;) {
      // What the experiment has now: the first repeats, started rounds, and grading
      for (const item of experimentItems(plan, items)) {
        if (options.signal?.aborted) return
        if (item.state !== 'done' && !tried.has(item)) await doItem(item)
      }
      if (!adaptive || options.signal?.aborted) return
      const decisions = adaptiveDecisions(plan, items)
      options.onRound?.(decisions)
      const adding = decisions.filter((d) => d.add)
      if (adding.length === 0) return
      for (const d of adding) {
        for (const item of items) {
          if (options.signal?.aborted) return
          const { planned } = item
          if (
            planned.repeat === d.repeats + 1 &&
            itemCell(item) === cellKey(d.taskId, d.variantId) &&
            !tried.has(item)
          ) {
            await doItem(item)
          }
        }
      }
    }
  } finally {
    await release()
  }
}

export interface CompactCandidate {
  dir: string
  digest: EvalDigest
  /** What compaction frees */
  bytes: number
}

/**
 * Runs whose bulk can go. Compaction is the one thing here that destroys data, so only what is
 * settled: runs of the experiment as it is now, graded (passed or failed) and `done` (not to be
 * graded again after a changed check, not of an older prompt, server or agent, not broken), not
 * compacted yet, with a known start more than `olderThanDays` ago (0: any). Runs no longer in the
 * experiment are left alone: a server put back in could want them graded again.
 */
export async function compactCandidates(
  plan: EvalPlan,
  olderThanDays: number,
  now = Date.now(),
): Promise<CompactCandidate[]> {
  const cutoff = now - olderThanDays * 86_400_000
  const out: CompactCandidate[] = []
  for (const { planned, run, state } of await readItems(plan)) {
    if (!run || state !== 'done' || run.compacted_at) continue
    if ((run.status !== 'passed' && run.status !== 'failed') || run.stopped === 'error') continue
    const started = Date.parse(run.started_at)
    if (Number.isNaN(started)) continue
    if (olderThanDays > 0 && started > cutoff) continue
    out.push({ dir: planned.dir, digest: run, bytes: await compactableBytes(planned.dir) })
  }
  return out
}

/** Compacts the candidates one by one; a run that can't be compacted is named, the rest go on. */
export async function compactRuns(
  candidates: readonly CompactCandidate[],
): Promise<{ freed: number; failed: string[] }> {
  let freed = 0
  const failed: string[] = []
  for (const c of candidates) {
    try {
      freed += await compactRun(c.dir)
    } catch (err) {
      failed.push(`${c.dir}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  return { freed, failed }
}

export interface ArtifactSelection {
  /** Graded runs with their run file whose task has post_run, and no artifacts yet (or `force`) */
  todo: PlannedRun[]
  /** Already have artifacts (left alone without `force`) */
  done: number
  /** Compacted: no run file to make artifacts from */
  compacted: number
  /** Selected tasks without post_run */
  withoutHooks: string[]
}

/**
 * The runs `eval artifacts` makes artifacts for: finished, graded runs (passed or failed, of the
 * experiment as it is, also ones waiting to be graded again) that still have their run file.
 */
export async function artifactSelection(
  plan: EvalPlan,
  options: { taskId?: string; force?: boolean } = {},
): Promise<ArtifactSelection> {
  const taskIds = [...new Set(plan.runs.map((r) => r.task.task.task_id))]
  if (options.taskId !== undefined && !taskIds.includes(options.taskId)) {
    throw new Error(`no task "${options.taskId}" in this experiment (${taskIds.join(', ')})`)
  }
  const selected = options.taskId === undefined ? taskIds : [options.taskId]
  const out: ArtifactSelection = { todo: [], done: 0, compacted: 0, withoutHooks: [] }
  for (const id of selected) {
    const task = plan.runs.find((r) => r.task.task.task_id === id)?.task
    if (task && task.task.post_run.length === 0) out.withoutHooks.push(id)
  }
  for (const { planned, run, state } of await readItems(plan)) {
    if (!selected.includes(planned.task.task.task_id) || planned.task.task.post_run.length === 0) continue
    if (!run || (run.status !== 'passed' && run.status !== 'failed') || (state !== 'done' && state !== 'grade'))
      continue
    if (run.compacted_at) out.compacted++
    else if (!options.force && (await hasArtifacts(planned.dir))) out.done++
    else out.todo.push(planned)
  }
  return out
}
