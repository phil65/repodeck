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
import { artifactType, isArtifactName } from '../lib/eval-artifacts'
import { digestMetrics } from '../lib/eval-metrics'
import type { EvalAgent, EvalDigest } from '../lib/eval-schema'
import { type EvalPlan, maxRepeats, type PlannedRun, planExperiment } from './evals/plan'
import { ARTIFACTS_DIR, isArtifactsFolder, readDigest, readFullRun } from './evals/digest'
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

function cellState(planned: PlannedRun, run: EvalDigest | null): EvalCellRunState {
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
  // Adaptive repeats beyond `repeats` show once started
  const pairs = experimentItems(plan, items).map(({ planned: p, run }) => ({ p, run }))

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
  const plan = await planExperiment(await resolveExperiment(repoKey, file))
  const planned = plan.runs.find(
    (r) =>
      r.task.task.task_id === key.taskId &&
      r.server.id === key.serverId &&
      r.variantId === key.variantId &&
      r.repeat === key.repeat,
  )
  if (!planned) throw new Error('No such run in this experiment')
  return planned
}

export async function getEvalRunDetail(repoKey: string, file: string, key: EvalRunKey): Promise<EvalRunDetail> {
  const planned = await findPlannedRun(repoKey, file, key)
  const digest = await readDigest(planned.dir)
  if (!digest) throw new Error('This run has not been done yet')
  // Compacted: the digest alone
  const run = await readFullRun(planned.dir)
  const tool_calls = run?.tool_calls.map((c) => ({ ...c, input: JSON.stringify(c.input ?? null, null, 2) }))
  return {
    digest,
    run: run && tool_calls ? { ...run, tool_calls } : null,
    prompts: [planned.task.task.initial_prompt, ...planned.task.task.turns],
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
export async function getEvalArtifact(repoKey: string, file: string, key: EvalRunKey, name: string): Promise<EvalArtifactFile | null> {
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
