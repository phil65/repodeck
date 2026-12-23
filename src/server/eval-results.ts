import fs from 'node:fs/promises'
import path from 'node:path'
import { parse as parseYaml } from 'yaml'
import type {
  EvalAdaptiveState,
  EvalCellRunState,
  EvalExperimentRef,
  EvalExperimentResults,
  EvalJudgeState,
  EvalRunDetail,
  EvalRunJudgeScore,
  EvalRunJudging,
  EvalRunJudgment,
  EvalRunSummary,
  EvalServerInfo,
} from '../lib/eval-results-types'
import { artifactType, isArtifactName } from '../lib/eval-artifacts'
import { experimentOverview, type EvalOverviewEntry } from '../lib/eval-overview'
import { digestMetrics } from '../lib/eval-metrics'
import type { EvalDigest, EvalRun, JudgeBatch } from '../lib/eval-schema'
import { agentLabel, type EvalPlan, maxRepeats, type PlannedRun, planExperiment } from './evals/plan'
import { ARTIFACTS_DIR, isArtifactsFolder, readDigest, readFullRun } from './evals/digest'
import { fitScores, judgePlan, judgeSetup, type JudgeTaskPlan, runKeyOf } from './evals/judge'
import { adaptiveSummary, experimentItems, readItems, type RunItem, runState } from './evals/run'
import { getHiddenRepoKeys } from './hidden-repos'
import { listLocalRepoPaths, resolveRepoLocalPath } from './workspaces'

/**
 * The results page reads eval files of local repos: experiments are found in `<repo>/evals/*.yaml`,
 * and the client names them by repo and file; a path from the client is never read (AGENTS.md).
 */

const EVALS_DIR = 'evals'

export async function experimentFiles(repoPath: string): Promise<string[]> {
  const entries = await fs.readdir(path.join(repoPath, EVALS_DIR), { withFileTypes: true }).catch(() => [])
  return entries
    .filter((e) => e.isFile() && /\.ya?ml$/.test(e.name))
    .map((e) => `${EVALS_DIR}/${e.name}`)
    .sort()
}

async function describeExperiment(repoKey: string, repoPath: string, file: string): Promise<EvalExperimentRef> {
  let raw: Record<string, unknown> | null = null
  try {
    raw = parseYaml(await fs.readFile(path.join(repoPath, file), 'utf8')) as Record<string, unknown> | null
  } catch {
    // Named as a problem below
  }
  const ref: EvalExperimentRef = {
    repoKey,
    file,
    experimentId: typeof raw?.experiment_id === 'string' ? raw.experiment_id : null,
    description: typeof raw?.description === 'string' ? raw.description : null,
    problem: null,
    syncedAt: null,
  }
  // Other YAML in evals/ (a task list, CI config) is no experiment: leave it out quietly
  if (!ref.experimentId) return ref
  try {
    await planExperiment(path.join(repoPath, file))
  } catch (err) {
    ref.problem = err instanceof Error ? err.message : String(err)
  }
  return ref
}

/** Experiments of all local repos, by repo key. */
export async function listEvalExperiments(): Promise<EvalExperimentRef[]> {
  const hidden = await getHiddenRepoKeys()
  const repos = (await listLocalRepoPaths()).filter((r) => !hidden.has(r.repoKey))
  const found = await Promise.all(
    repos.map(async ({ repoKey, path: repoPath }) => {
      const files = await experimentFiles(repoPath)
      return Promise.all(files.map((f) => describeExperiment(repoKey, repoPath, f)))
    }),
  )
  return found.flat().filter((ref) => ref.experimentId !== null)
}

/** The overview: every experiment of the local repos, summed up (`lib/eval-overview.ts`). */
export async function getEvalOverview(): Promise<EvalOverviewEntry[]> {
  const refs = await listEvalExperiments()
  const out: EvalOverviewEntry[] = []
  // A few at a time: planning hashes the task folders
  for (let i = 0; i < refs.length; i += 4) {
    const batch = await Promise.all(
      refs.slice(i, i + 4).map(async (ref): Promise<EvalOverviewEntry> => {
        if (ref.problem) return { ref, overview: null, problem: ref.problem }
        try {
          return {
            ref,
            overview: experimentOverview(await getEvalExperimentResults(ref.repoKey, ref.file)),
            problem: null,
          }
        } catch (err) {
          return { ref, overview: null, problem: err instanceof Error ? err.message : String(err) }
        }
      }),
    )
    out.push(...batch)
  }
  return out
}

/** The experiment's file on disk, if the repo has it in `evals/`. */
async function resolveExperiment(repoKey: string, file: string): Promise<string> {
  const repoPath = await resolveRepoLocalPath(repoKey)
  if (!repoPath) throw new Error(`Repo "${repoKey}" is not in the workspace`)
  if (!(await experimentFiles(repoPath)).includes(file)) {
    throw new Error(`"${file}" is no experiment of ${repoKey}`)
  }
  return path.join(repoPath, file)
}

function cellState(planned: PlannedRun, run: EvalDigest | null): EvalCellRunState {
  const state = runState(planned, run)
  if (!run || state === 'run') return run?.status === 'error' ? 'error' : 'missing'
  if (state === 'changed') return 'outdated'
  if (state === 'grade') return run.status === 'error' ? 'error' : 'to-grade'
  return run.status === 'passed' ? 'passed' : 'failed'
}

export async function getEvalExperimentResults(repoKey: string, file: string): Promise<EvalExperimentResults> {
  return (await computeExperimentResults(repoKey, file, await resolveExperiment(repoKey, file))).results
}

/** What the results page shows, with what it was computed from (the sync reuses both). */
export interface ComputedResults {
  results: EvalExperimentResults
  plan: EvalPlan
  /** The runs of the experiment now (`experimentItems`) */
  items: RunItem[]
  /** Per task, for the run panel's judgments; null: no judge. A broken judgments file: `judgeProblem` */
  judgeTasks: JudgeTaskPlan[] | null
  judgeProblem: string | null
}

export async function computeExperimentResults(
  repoKey: string,
  file: string,
  experimentFile: string,
): Promise<ComputedResults> {
  const plan = await planExperiment(experimentFile)
  const { experiment } = plan
  const items = await readItems(plan)
  // Adaptive repeats beyond `repeats` show once started
  const current = experimentItems(plan, items)
  const pairs = current.map(({ planned: p, run }) => ({ p, run }))
  const judging = await judgeState(plan, items)

  const runs: EvalRunSummary[] = pairs.map(({ p, run }) => ({
    taskId: p.task.task.task_id,
    serverId: p.server.id,
    variantId: p.variantId,
    repeat: p.repeat,
    state: cellState(p, run),
    checksPassed: run?.checks.passed ?? 0,
    checksTotal: run?.checks.total ?? 0,
    toolCalls: run?.steps.length ?? 0,
    durationMs: run ? run.duration_ms : null,
    costUsd: run?.cost_usd ?? null,
    stopped: run?.stopped ?? null,
    error: run?.error ?? null,
    startedAt: run?.started_at ?? null,
    metrics: run ? digestMetrics(run) : null,
    compacted: Boolean(run?.compacted_at),
    judge: run ? (judging?.scores.get(p.task.task.task_id)?.get(runKeyOf(run)) ?? null) : null,
  }))

  const servers: EvalServerInfo[] = experiment.servers.map((s) => {
    const seen = pairs.flatMap(({ p, run }) => (p.server.id === s.id && run?.server.tools_hash ? [run] : []))
    const latest = seen.sort((a, b) => (a.started_at < b.started_at ? 1 : -1))[0]
    return {
      id: s.id,
      overrides: s.overrides ?? null,
      version: latest?.server.version ?? null,
      tools: latest?.server.tools ?? [],
      toolsHashes: [...new Set(seen.map((r) => r.server.tools_hash))],
    }
  })

  const results: EvalExperimentResults = {
    ref: {
      repoKey,
      file,
      experimentId: experiment.experiment_id,
      description: experiment.description ?? null,
      problem: null,
      syncedAt: null,
    },
    experimentId: experiment.experiment_id,
    description: experiment.description ?? null,
    serverName: experiment.server_name,
    repeats: experiment.repeats,
    adaptive: adaptiveState(plan, items),
    tasks: [...new Map(plan.runs.map((r) => [r.task.task.task_id, r.task.task])).values()].map((t) => ({
      id: t.task_id,
      description: t.description,
      turns: 1 + t.turns.length,
    })),
    servers,
    variants: experiment.variants.map((v) => ({ id: v.variant_id, label: agentLabel(v.agent) })),
    runs,
    judge: judging?.state ?? null,
  }
  return {
    results,
    plan,
    items: current,
    judgeTasks: judging?.tasks ?? null,
    judgeProblem: judging?.state.problem ?? null,
  }
}

/** Scores from a task's current batches, by run key. */
function taskScores(t: JudgeTaskPlan): Map<string, EvalRunJudgeScore> {
  const current = t.judgments.batches.filter((b) => t.states.get(b.id) === 'current')
  const scores = Object.entries(fitScores(current, t.config?.scale))
  return new Map(scores.map(([key, s]) => [key, { ...s, of: scores.length }]))
}

/** The judge and its tasks; null: the experiment has none. */
async function judgeState(plan: EvalPlan, items: RunItem[]) {
  const setup = await judgeSetup(plan)
  if (!setup) return null
  let tasks: JudgeTaskPlan[]
  try {
    tasks = await judgePlan(plan, setup, {}, items)
  } catch (err) {
    // A broken judgments file: said so, the rest of the results still show
    const problem = err instanceof Error ? err.message : String(err)
    const state: EvalJudgeState = {
      label: setup.label,
      batchSize: setup.batchSize,
      rounds: setup.rounds,
      pendingCalls: 0,
      tasks: [],
      problem,
    }
    return { state, scores: new Map<string, Map<string, EvalRunJudgeScore>>(), tasks: [] as JudgeTaskPlan[] }
  }
  const count = (t: JudgeTaskPlan, state: string) =>
    t.judgments.batches.filter((b) => t.states.get(b.id) === state).length
  const state: EvalJudgeState = {
    label: setup.label,
    batchSize: setup.batchSize,
    rounds: setup.rounds,
    pendingCalls: tasks.reduce((n, t) => n + t.todo.length, 0),
    problem: null,
    tasks: tasks.map((t) => ({
      taskId: t.taskId,
      judged: t.config !== null,
      scale: t.config?.scale ?? null,
      runs: t.runs.size,
      skipped: t.skipped.length,
      batches: count(t, 'current'),
      stale: count(t, 'stale'),
      failed: count(t, 'failed'),
      pending: t.todo.length,
    })),
  }
  return { state, scores: new Map(tasks.map((t) => [t.taskId, taskScores(t)])), tasks }
}

/** The batches a run was in, from its side, newest first; and its score. */
async function runJudgments(plan: EvalPlan, taskId: string, digest: EvalDigest): Promise<EvalRunJudging> {
  const setup = await judgeSetup(plan)
  if (!setup) return { judgments: [], judgeScore: null, judgeScale: null, judgeProblem: null }
  let t: JudgeTaskPlan | undefined
  try {
    ;[t] = await judgePlan(plan, setup, { taskId })
  } catch (err) {
    // A broken judgments file: the run panel still shows the run, and says why there's no judge
    return {
      judgments: [],
      judgeScore: null,
      judgeScale: null,
      judgeProblem: err instanceof Error ? err.message : String(err),
    }
  }
  return runJudgmentsIn(t, digest)
}

/**
 * A run's side of its task's judgments (`t` undefined: the task is not judged). `judgeLabel` names
 * a batch's judge (default: its label and model; the sync sends no command lines).
 */
export function runJudgmentsIn(
  t: JudgeTaskPlan | undefined,
  digest: EvalDigest,
  judgeLabel: (judge: JudgeBatch['judge']) => string = (j) => (j.model ? `${j.label} (${j.model})` : j.label),
): EvalRunJudging {
  if (!t) return { judgments: [], judgeScore: null, judgeScale: null, judgeProblem: null }
  const key = runKeyOf(digest)
  const judgments: EvalRunJudgment[] = []
  for (const b of t.judgments.batches) {
    const letter = Object.keys(b.runs).find(
      (l) => b.runs[l]!.key === key && b.runs[l]!.started_at === digest.started_at,
    )
    if (!letter) continue
    const order = b.status === 'ok' ? b.ranking : Object.keys(b.runs).sort()
    judgments.push({
      batchId: b.id,
      state: t.states.get(b.id) ?? 'stale',
      letter,
      place: b.status === 'ok' ? b.ranking.indexOf(letter) + 1 : null,
      reason: b.reasons[letter] ?? null,
      points: b.status === 'ok' ? (b.points?.[letter] ?? null) : null,
      ranking: order.map((l, i) => ({ letter: l, key: b.runs[l]!.key, place: b.status === 'ok' ? i + 1 : null })),
      judge: judgeLabel(b.judge),
      at: b.started_at,
      durationMs: b.duration_ms,
      costUsd: b.cost_usd,
      error: b.error ?? null,
    })
  }
  return {
    judgments: judgments.reverse(),
    judgeScore: taskScores(t).get(key) ?? null,
    judgeScale: t.config?.scale ?? null,
    judgeProblem: null,
  }
}

function adaptiveState(plan: EvalPlan, items: RunItem[]): EvalAdaptiveState | null {
  const { experiment } = plan
  const max = maxRepeats(experiment)
  if (max <= experiment.repeats) return null
  const { decisions: _, ...summary } = adaptiveSummary(plan, items)
  return { maxRepeats: max, watch: experiment.watch, ...summary }
}

export interface EvalRunKey {
  taskId: string
  serverId: string
  variantId: string
  repeat: number
}

async function findPlannedRun(repoKey: string, file: string, key: EvalRunKey): Promise<PlannedRun> {
  return (await findRun(repoKey, file, key)).planned
}

async function findRun(
  repoKey: string,
  file: string,
  key: EvalRunKey,
): Promise<{ plan: EvalPlan; planned: PlannedRun }> {
  const plan = await planExperiment(await resolveExperiment(repoKey, file))
  const planned = plan.runs.find(
    (r) =>
      r.task.task.task_id === key.taskId &&
      r.server.id === key.serverId &&
      r.variantId === key.variantId &&
      r.repeat === key.repeat,
  )
  if (!planned) throw new Error('No such run in this experiment')
  return { plan, planned }
}

/**
 * A run for the browser: tool inputs as JSON text (they can be anything), without its subagents
 * (the digest has what the panel shows of them).
 */
export function browserRun(full: EvalRun): NonNullable<EvalRunDetail['run']> {
  const { delegates: _, ...run } = full
  return { ...run, tool_calls: run.tool_calls.map((c) => ({ ...c, input: JSON.stringify(c.input ?? null, null, 2) })) }
}

export async function getEvalRunDetail(repoKey: string, file: string, key: EvalRunKey): Promise<EvalRunDetail> {
  const { plan, planned } = await findRun(repoKey, file, key)
  const digest = await readDigest(planned.dir)
  if (!digest) throw new Error('This run has not been done yet')
  // Compacted: the digest alone
  const full = await readFullRun(planned.dir)
  return {
    digest,
    run: full ? browserRun(full) : null,
    prompts: [planned.task.task.initial_prompt, ...planned.task.task.turns],
    ...(await runJudgments(plan, key.taskId, digest)),
  }
}

/** An artifact the server may send: where it is and its type. */
export interface EvalArtifactFile {
  path: string
  type: string
  bytes: number
}

/**
 * An artifact of a run, for `/api/eval-artifact`. The run is named by its key (a run of an
 * experiment in a local repo's `evals/`), the file by a plain name that its digest lists; the
 * client never gives a path. The type comes from the extension allowlist. Null: no such artifact.
 */
export async function getEvalArtifact(
  repoKey: string,
  file: string,
  key: EvalRunKey,
  name: string,
): Promise<EvalArtifactFile | null> {
  if (!isArtifactName(name)) return null
  const planned = await findPlannedRun(repoKey, file, key)
  const digest = await readDigest(planned.dir)
  if (!digest?.artifacts?.some((a) => a.name === name)) return null
  if (!(await isArtifactsFolder(planned.dir))) return null
  const folder = path.join(planned.dir, ARTIFACTS_DIR)
  const target = path.join(folder, name)
  if (path.dirname(target) !== folder) return null
  // A plain file, not a link that could lead elsewhere
  const stat = await fs.lstat(target).catch(() => null)
  if (!stat?.isFile()) return null
  return { path: target, type: artifactType(name), bytes: stat.size }
}
