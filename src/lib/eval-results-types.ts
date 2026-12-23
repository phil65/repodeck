import type { EvalRunMetrics } from './eval-metrics'
import type { EvalDigest, EvalRun, EvalScaleCriterion, JudgePoints } from './eval-schema'

/** An experiment file found in a local repo's `evals/` folder. */
export interface EvalExperimentRef {
  repoKey: string
  /** Relative to the repo, e.g. `evals/versions.yaml` */
  file: string
  experimentId: string | null
  description: string | null
  /** Why the file can't be used, e.g. a schema error */
  problem: string | null
  /** When `eval sync` sent it (a server's synced copy, read-only); null: read from the local repo */
  syncedAt: string | null
}

export type EvalCellRunState = 'passed' | 'failed' | 'error' | 'missing' | 'to-grade' | 'outdated'

/** One planned run, as the results page shows it in a cell. */
export interface EvalRunSummary {
  taskId: string
  serverId: string
  variantId: string
  repeat: number
  state: EvalCellRunState
  checksPassed: number
  checksTotal: number
  toolCalls: number
  durationMs: number | null
  costUsd: number | null
  stopped: string | null
  error: string | null
  startedAt: string | null
  /** Tool calls, tokens, time, cost (null: not run) */
  metrics: EvalRunMetrics | null
  /** Only its digest is left (run file, log and work folder deleted) */
  compacted: boolean
  /** Its place in the judge's rankings of the task (current batches); null: not judged */
  judge: EvalRunJudgeScore | null
}

export interface EvalRunJudgeScore {
  /** Plackett-Luce log-strength, centred on the task (`formatJudgeScore` shows it) */
  score: number
  rank: number
  /** Judged runs of the task */
  of: number
  wins: number
  comparisons: number
  batches: number
  /** On the task's fixed scale (`judge.scale`): mean level per criterion and the 0-100 total */
  points?: JudgePoints
}

/** The experiment's judge (docs/evals.md, "Judge") and where its tasks stand. */
export interface EvalJudgeState {
  label: string
  batchSize: number
  rounds: number
  /** Judge calls `eval judge` makes now */
  pendingCalls: number
  /** Why the judgments can't be read (a broken file) */
  problem: string | null
  tasks: {
    taskId: string
    /** The task has a `judge` section */
    judged: boolean
    /** Its fixed points scale; null: none */
    scale: EvalScaleCriterion[] | null
    runs: number
    /** Graded runs without an input artifact */
    skipped: number
    batches: number
    stale: number
    failed: number
    pending: number
  }[]
}

/** One batch a run was judged in, from the run's side. */
export interface EvalRunJudgment {
  batchId: string
  state: 'current' | 'stale' | 'failed' | 'superseded'
  /** Its letter in the batch */
  letter: string
  /** 1: best of the batch; null: the batch failed */
  place: number | null
  reason: string | null
  /** Its level per scale criterion in this batch; null: no scale or the batch failed */
  points: Record<string, number> | null
  /** Every run of the batch, in the judge's order (letter order when it failed) */
  ranking: { letter: string; key: string; place: number | null }[]
  judge: string
  at: string
  durationMs: number
  costUsd: number | null
  error: string | null
}

export interface EvalServerInfo {
  id: string
  /** Its overrides file (relative to the experiment): the column tests changed tool texts */
  overrides: string | null
  /** What the server said its version is, from a finished run */
  version: string | null
  tools: string[]
  /** Several hashes: the runs saw different tools under this id (a changed local build) */
  toolsHashes: string[]
}

export interface EvalExperimentResults {
  ref: EvalExperimentRef
  experimentId: string
  description: string | null
  serverName: string
  /** Repeats every cell gets (the minimum with adaptive repeats) */
  repeats: number
  adaptive: EvalAdaptiveState | null
  tasks: { id: string; description: string; turns: number }[]
  servers: EvalServerInfo[]
  variants: { id: string; label: string }[]
  runs: EvalRunSummary[]
  /** null: the experiment has no judge */
  judge: EvalJudgeState | null
}

/** Adaptive repeats (`max_repeats`): where they stand, judged on all finished runs. */
export interface EvalAdaptiveState {
  maxRepeats: number
  watch: string[]
  /** Runs the next round starts, once no run is open (missing, broken, to grade) */
  nextRuns: number
  /** Tasks and agents with an unclear watched verdict: in all, waiting for open runs, at max_repeats */
  unclear: number
  waiting: number
  atMax: number
  /** One line per task and agent: its watched verdicts and what happens next */
  lines: string[]
}

/** A run for the browser: a tool's input as JSON text (it can be anything). */
export interface EvalRunDetail {
  /** What stays of the run: always there */
  digest: EvalDigest
  /** The full run, null when compacted. Without its delegates: the digest has what the panel shows of them */
  run:
    | (Omit<EvalRun, 'tool_calls' | 'delegates'> & {
        tool_calls: (Omit<EvalRun['tool_calls'][number], 'input'> & { input: string })[]
      })
    | null
  /** The task as the agent got it */
  prompts: string[]
  /** The judge's batches with this run, newest first */
  judgments: EvalRunJudgment[]
  judgeScore: EvalRunJudgeScore | null
  /** The task's fixed points scale (labels and level texts); null: none */
  judgeScale: EvalScaleCriterion[] | null
  /** Why the judgments of the task can't be read */
  judgeProblem: string | null
}

/** The judge's side of a run, for its panel. */
export type EvalRunJudging = Pick<EvalRunDetail, 'judgments' | 'judgeScore' | 'judgeScale' | 'judgeProblem'>

/**
 * What `eval sync` sends of an experiment (`<repo>/<file>/snapshot.json` in the synced folder,
 * docs/evals.md "Remote"): the results as the local RepoDeck computed them, so a server without the
 * task folders, local builds and manifests (which the hashes need) shows the same. The run files,
 * digests and artifacts it names lie beside it in `runs/<task>/<server>/<variant>/<repeat>/`.
 */
export interface EvalSyncSnapshot {
  format: 1
  syncedAt: string
  repoKey: string
  /** As in the repo: `evals/<name>.yaml` */
  file: string
  results: EvalExperimentResults
  /** Per task: the requests as the agent got them */
  prompts: Record<string, string[]>
  /** Per run (`<task>/<server>/<variant>/<repeat>`) that has a digest */
  judging: Record<string, EvalRunJudging>
}

/** What the experiment editor offers for a repo. */
export interface EvalEditorData {
  repoKey: string
  tasks: { id: string; dir: string; description: string | null; problem: string | null }[]
  /** From `server.json`: the published packages, to start a version with `npx` or `uvx` */
  packages: {
    registryType: string
    identifier: string
    version: string | null
    runtimeHint: string | null
    args: string[]
  }[]
  /** The name agents would see, from `server.json` or the repo */
  defaultServerName: string
  /** Stdio ACP runners configured in RepoDeck */
  runners: { id: string; label: string }[]
  /** The experiment as in its file (JSON text), when an existing one is edited */
  experimentJson: string | null
}

export interface EvalJobStatus {
  /** What the job does: runs (`eval run`) or judges (`eval judge`) */
  command: 'run' | 'judge' | null
  running: boolean
  startedAt: string | null
  exitCode: number | null
  /** The last lines the runner printed */
  output: string[]
  /** How many lines it printed in all */
  lines: number
}

/** A server's texts as an agent reads them, with what an overrides file changes. */
export interface EvalServerTexts {
  serverId: string
  /** The overrides file, relative to the experiment, or null if the server has none */
  overridesFile: string | null
  name: string | null
  version: string | null
  instructions: string | null
  tools: { name: string; description: string | null; params: { name: string; description: string | null }[] }[]
  /** The current overrides, as JSON text */
  overridesJson: string
}

export interface EvalAgentSelectChoice {
  value: string
  name: string
  description: string | null
}

export type EvalAgentConfigOption =
  | {
      configId: string
      name: string
      description: string | null
      category: string | null
      type: 'select'
      currentValue: string
      choices: EvalAgentSelectChoice[]
    }
  | {
      configId: string
      name: string
      description: string | null
      category: string | null
      type: 'boolean'
      currentValue: boolean
    }

/** Live ACP config options (model, thinking/reasoning effort, speed, etc.) probed from a stdio agent. */
export interface EvalAgentOptionsResult {
  agentName: string | null
  agentVersion: string | null
  protocolVersion: number
  /** `session/options` when the agent advertises session-less options, else `session/new` (+ `session/close`). */
  source: 'session/options' | 'session/new'
  options: EvalAgentConfigOption[]
}
