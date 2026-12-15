import { appendFileSync } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { runMetrics } from '../../lib/eval-metrics'
import { type EvalRun, evalRunSchema } from '../../lib/eval-schema'
import { type AdaptiveConfig, type RepeatDecision, repeatDecisions, type VerdictRun } from '../../lib/eval-stats'
import { type AgentOutcome, runAgent } from './agent'
import { runCriterion } from './check'
import { type ProbedServer, probeMcpServer } from './mcp-probe'
import { type EvalPlan, maxRepeats, type PlannedRun } from './plan'

/** What has to happen for a planned run, given what is on disk. */
export type RunState = 'run' | 'grade' | 'done' | 'changed'

const RUN_FILE = 'run.json'
const WORK_DIR = 'work'

export async function readRun(dir: string): Promise<EvalRun | null> {
  let text: string
  try {
    text = await fs.readFile(path.join(dir, RUN_FILE), 'utf8')
  } catch {
    return null
  }
  return evalRunSchema.parse(JSON.parse(text))
}

async function writeRun(dir: string, run: EvalRun): Promise<void> {
  const file = path.join(dir, RUN_FILE)
  await fs.writeFile(`${file}.tmp`, `${JSON.stringify(run, null, 2)}\n`)
  await fs.rename(`${file}.tmp`, file)
}

/**
 * Finished runs stay. A run the runner or agent broke is done again, one whose check changed (or
 * broke) is only graded again, and `changed` means the agent would get something else now.
 */
export function runState(planned: PlannedRun, run: EvalRun | null): RunState {
  if (!run) return 'run'
  if (run.stopped === 'error') return 'run'
  if (run.run_hash !== planned.runHash) return 'changed'
  if (run.status === 'error' || run.status === 'ungraded') return 'grade'
  return run.check_hash === planned.task.checkHash ? 'done' : 'grade'
}

async function grade(planned: PlannedRun, run: EvalRun): Promise<EvalRun> {
  const graded: EvalRun = { ...run, check_hash: planned.task.checkHash, checks: [], status: 'ungraded' }
  delete graded.error
  await writeRun(planned.dir, graded)
  const ctx = {
    taskDir: planned.task.dir,
    runFile: path.join(planned.dir, RUN_FILE),
    workDir: path.join(planned.dir, WORK_DIR),
  }
  try {
    for (const criterion of planned.task.task.success_criteria) {
      graded.checks.push(...(await runCriterion(criterion, ctx)))
    }
    graded.status = graded.checks.every((c) => c.pass) ? 'passed' : 'failed'
  } catch (err) {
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
  const workDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-eval-')))
  const logFile = path.join(planned.dir, 'log.jsonl')
  try {
    if (task.task.start) await fs.cp(path.join(task.dir, task.task.start), workDir, { recursive: true })
    const t0 = performance.now()
    const outcome = await runAgent({
      agent,
      workDir,
      server,
      serverName: plan.experiment.server_name,
      prompts: [task.task.initial_prompt, ...task.task.turns],
      limits: task.task.run_limits,
      log: (entry) => {
        const ms = Math.round(performance.now() - t0)
        // Sync: in order, and there even if this process ends in the middle of a run
        appendFileSync(logFile, `${JSON.stringify({ ms, ...entry })}\n`)
      },
      signal,
    })
    await fs.cp(workDir, path.join(planned.dir, WORK_DIR), { recursive: true })
    const run = record(outcome)
    await writeRun(planned.dir, run)
    return run.status === 'error' ? run : await grade(planned, run)
  } finally {
    await fs.rm(workDir, { recursive: true, force: true })
  }
}

/** A planned run and what is on disk for it. */
export interface RunItem {
  planned: PlannedRun
  run: EvalRun | null
  state: RunState
}

export async function readItems(plan: EvalPlan): Promise<RunItem[]> {
  return Promise.all(
    plan.runs.map(async (planned) => {
      const run = await readRun(planned.dir)
      return { planned, run, state: runState(planned, run) }
    }),
  )
}

/**
 * Is the run part of the experiment now? Repeats up to `repeats` always are; an adaptive repeat
 * beyond them once a round has started it.
 */
export function isInExperiment(plan: EvalPlan, item: Pick<RunItem, 'planned' | 'run'>): boolean {
  return item.planned.repeat <= plan.experiment.repeats || item.run !== null
}

/** The finished, graded runs, as verdicts read them. */
export function finishedRuns(items: readonly RunItem[]): VerdictRun[] {
  return items.flatMap(({ planned, run, state }) =>
    run && state === 'done' && (run.status === 'passed' || run.status === 'failed')
      ? [
          {
            taskId: planned.task.task.task_id,
            serverId: planned.server.id,
            variantId: planned.variantId,
            repeat: planned.repeat,
            state: run.status,
            metrics: runMetrics(run),
          },
        ]
      : [],
  )
}

/** Adaptive repeats compare every server with the first one. */
export function adaptiveConfig(plan: EvalPlan): AdaptiveConfig {
  const { experiment } = plan
  return {
    tasks: [...new Set(plan.runs.map((r) => r.task.task.task_id))],
    variants: experiment.variants.map((v) => v.variant_id),
    servers: experiment.servers.map((s) => s.id),
    watch: experiment.watch,
  }
}

export interface RunOptions {
  /** Grade finished runs again, for a check that uses code outside its task folder. */
  regrade?: boolean
  signal?: AbortSignal
  onStart?: (planned: PlannedRun, state: RunState) => void
  onDone?: (planned: PlannedRun, run: EvalRun) => void
  /** Adaptive repeats: what a round decided before it starts its runs */
  onRound?: (repeat: number, decisions: RepeatDecision[]) => void
}

/**
 * Does what is missing of an experiment, one run at a time: the runs up to `repeats`, then with
 * `max_repeats` rounds of one more repeat for each task and agent whose watched verdicts are
 * still unclear (on all its servers, so the comparison stays paired by repeat).
 */
export async function runExperiment(plan: EvalPlan, options: RunOptions = {}): Promise<void> {
  const items = await readItems(plan)
  if (options.regrade) for (const item of items) if (item.state === 'done') item.state = 'grade'
  const changed = items.filter((t) => t.state === 'changed')
  if (changed.length > 0) {
    throw new Error(
      `${changed.length} finished runs were made with another prompt, limit, server or agent. Give the experiment a new experiment_id, or move ${plan.resultsDir} away`,
    )
  }
  const probes = new Map<string, ProbedServer | Error>()
  const doItem = async (item: RunItem) => {
    const { planned, state, run } = item
    options.onStart?.(planned, state)
    let result: EvalRun
    if (state === 'grade' && run) {
      result = await grade(planned, run)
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
    item.run = result
    item.state = runState(planned, result)
    options.onDone?.(planned, result)
  }

  // The repeats every cell gets, and grading of adaptive repeats done before (that needs no model)
  for (const item of items) {
    if (options.signal?.aborted) return
    if (item.state === 'done') continue
    if (item.planned.repeat <= plan.experiment.repeats || (item.state === 'grade' && item.run)) await doItem(item)
  }

  const config = adaptiveConfig(plan)
  const cellKey = (taskId: string, variantId: string) => `${taskId}\u0000${variantId}`
  for (let next = plan.experiment.repeats + 1; next <= maxRepeats(plan.experiment); next++) {
    if (options.signal?.aborted) return
    const decisions = repeatDecisions(finishedRuns(items), config, next)
    options.onRound?.(next, decisions)
    const adding = new Set(decisions.filter((d) => d.add).map((d) => cellKey(d.taskId, d.variantId)))
    if (adding.size === 0) return
    for (const item of items) {
      if (options.signal?.aborted) return
      const { planned } = item
      if (planned.repeat !== next || item.state === 'done') continue
      if (adding.has(cellKey(planned.task.task.task_id, planned.variantId))) await doItem(item)
    }
  }
}
