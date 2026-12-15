import fs from 'node:fs/promises'
import path from 'node:path'
import { parse as parseYaml } from 'yaml'
import type {
  EvalAdaptiveState,
  EvalCellRunState,
  EvalExperimentRef,
  EvalExperimentResults,
  EvalRunDetail,
  EvalRunSummary,
  EvalServerInfo,
} from '../lib/eval-results-types'
import { runMetrics } from '../lib/eval-metrics'
import type { EvalAgent, EvalRun } from '../lib/eval-schema'
import { adaptiveOutlook, describeDecision } from '../lib/eval-stats'
import { type EvalPlan, maxRepeats, type PlannedRun, planExperiment } from './evals/plan'
import { adaptiveConfig, finishedRuns, isInExperiment, readItems, readRun, type RunItem, runState } from './evals/run'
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

/** The experiment's file on disk, if the repo has it in `evals/`. */
async function resolveExperiment(repoKey: string, file: string): Promise<string> {
  const repoPath = await resolveRepoLocalPath(repoKey)
  if (!repoPath) throw new Error(`Repo "${repoKey}" is not in the workspace`)
  if (!(await experimentFiles(repoPath)).includes(file)) {
    throw new Error(`"${file}" is no experiment of ${repoKey}`)
  }
  return path.join(repoPath, file)
}

function cellState(planned: PlannedRun, run: EvalRun | null): EvalCellRunState {
  const state = runState(planned, run)
  if (!run || state === 'run') return run?.status === 'error' ? 'error' : 'missing'
  if (state === 'changed') return 'outdated'
  if (state === 'grade') return run.status === 'error' ? 'error' : 'to-grade'
  return run.status === 'passed' ? 'passed' : 'failed'
}

function agentLabel(agent: EvalAgent): string {
  const who = agent.type === 'claude-code' ? 'Claude Code' : [agent.command, ...agent.args].join(' ')
  return agent.model ? `${who} · ${agent.model}` : who
}

export async function getEvalExperimentResults(repoKey: string, file: string): Promise<EvalExperimentResults> {
  const experimentFile = await resolveExperiment(repoKey, file)
  const plan = await planExperiment(experimentFile)
  const { experiment } = plan
  const items = await readItems(plan)
  // Adaptive repeats beyond `repeats` show once they exist
  const pairs = items.filter((item) => isInExperiment(plan, item)).map(({ planned: p, run }) => ({ p, run }))

  const runs: EvalRunSummary[] = pairs.map(({ p, run }) => ({
    taskId: p.task.task.task_id,
    serverId: p.server.id,
    variantId: p.variantId,
    repeat: p.repeat,
    state: cellState(p, run),
    checksPassed: run?.checks.filter((c) => c.pass).length ?? 0,
    checksTotal: run?.checks.length ?? 0,
    toolCalls: run?.tool_calls.length ?? 0,
    durationMs: run ? run.duration_ms : null,
    costUsd: run?.cost_usd ?? null,
    stopped: run?.stopped ?? null,
    error: run?.error ?? null,
    startedAt: run?.started_at ?? null,
    metrics: run ? runMetrics(run) : null,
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

  return {
    ref: { repoKey, file, experimentId: experiment.experiment_id, description: experiment.description ?? null, problem: null },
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
  }
}

function adaptiveState(plan: EvalPlan, items: RunItem[]): EvalAdaptiveState | null {
  const { experiment } = plan
  const max = maxRepeats(experiment)
  if (max <= experiment.repeats) return null
  const base = { maxRepeats: max, watch: experiment.watch }
  if (experiment.servers.length < 2) return { ...base, nextRepeat: null, nextRuns: 0, reasons: [] }
  const outlook = adaptiveOutlook(finishedRuns(items), adaptiveConfig(plan), experiment.repeats, max)
  return {
    ...base,
    nextRepeat: outlook.repeat,
    nextRuns: outlook.missing,
    reasons: outlook.decisions.filter((d) => d.add).map((d) => describeDecision(d, experiment.servers.length)),
  }
}

export interface EvalRunKey {
  taskId: string
  serverId: string
  variantId: string
  repeat: number
}

export async function getEvalRunDetail(repoKey: string, file: string, key: EvalRunKey): Promise<EvalRunDetail> {
  const plan = await planExperiment(await resolveExperiment(repoKey, file))
  const planned = plan.runs.find(
    (r) =>
      r.task.task.task_id === key.taskId &&
      r.server.id === key.serverId &&
      r.variantId === key.variantId &&
      r.repeat === key.repeat,
  )
  if (!planned) throw new Error('No such run in this experiment')
  const run = await readRun(planned.dir)
  if (!run) throw new Error('This run has not been done yet')
  const tool_calls = run.tool_calls.map((c) => ({ ...c, input: JSON.stringify(c.input ?? null, null, 2) }))
  return { run: { ...run, tool_calls }, prompts: [planned.task.task.initial_prompt, ...planned.task.task.turns] }
}
