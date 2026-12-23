import type { EvalExperimentRef, EvalExperimentResults, EvalRunSummary } from './eval-results-types'

/**
 * The Evals tab's overview: per experiment and task, the pass rate per agent and server, the
 * judge's mean score, the cost and the last run, from what the results page computes.
 */

export interface EvalOverviewCell {
  passed: number
  graded: number
  /** Broken runs (runner, agent or check) */
  broken: number
  /** Not run yet, to grade again, or of an older definition */
  open: number
  /** The judge's mean score (log-strength, `formatJudgeScore`) of the judged runs; null: none judged */
  judge: number | null
  judged: number
  /** Mean points total of the judged runs with points */
  points: number | null
  /** Of the graded runs; null: none known */
  costUsd: number | null
  /** Some graded runs have no cost */
  costPartial: boolean
}

export interface EvalOverviewRow {
  taskId: string
  variantId: string
  /** In the order of `servers` */
  cells: EvalOverviewCell[]
  lastRunAt: string | null
}

export interface EvalExperimentOverview {
  ref: EvalExperimentRef
  experimentId: string
  description: string | null
  serverName: string
  servers: { id: string; version: string | null }[]
  variants: { id: string; label: string }[]
  tasks: { id: string; description: string }[]
  rows: EvalOverviewRow[]
  total: EvalOverviewCell & { runs: number; planned: number }
  lastRunAt: string | null
  /** The experiment has a judge */
  judged: boolean
}

/** An experiment in the overview: its summary, or why it can't be read. */
export interface EvalOverviewEntry {
  ref: EvalExperimentRef
  overview: EvalExperimentOverview | null
  problem: string | null
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null)

export function overviewCell(runs: readonly EvalRunSummary[]): EvalOverviewCell {
  const graded = runs.filter((r) => r.state === 'passed' || r.state === 'failed')
  const costs = graded.flatMap((r) => (r.costUsd === null ? [] : [r.costUsd]))
  // On the same basis as the pass rate: the judge only ranks graded runs anyway
  const judged = graded.flatMap((r) => (r.judge ? [r.judge] : []))
  return {
    passed: graded.filter((r) => r.state === 'passed').length,
    graded: graded.length,
    broken: runs.filter((r) => r.state === 'error').length,
    open: runs.filter((r) => r.state === 'missing' || r.state === 'to-grade' || r.state === 'outdated').length,
    judge: mean(judged.map((j) => j.score)),
    judged: judged.length,
    points: mean(judged.flatMap((j) => (j.points ? [j.points.total] : []))),
    costUsd: costs.length ? costs.reduce((a, b) => a + b, 0) : null,
    costPartial: costs.length < graded.length,
  }
}

function lastRun(runs: readonly EvalRunSummary[]): string | null {
  return runs.reduce<string | null>(
    (last, r) => (r.startedAt && (!last || r.startedAt > last) ? r.startedAt : last),
    null,
  )
}

export function experimentOverview(results: EvalExperimentResults): EvalExperimentOverview {
  const rows: EvalOverviewRow[] = []
  for (const t of results.tasks) {
    for (const v of results.variants) {
      const runs = results.runs.filter((r) => r.taskId === t.id && r.variantId === v.id)
      rows.push({
        taskId: t.id,
        variantId: v.id,
        cells: results.servers.map((s) => overviewCell(runs.filter((r) => r.serverId === s.id))),
        lastRunAt: lastRun(runs),
      })
    }
  }
  return {
    ref: results.ref,
    experimentId: results.experimentId,
    description: results.description,
    serverName: results.serverName,
    servers: results.servers.map((s) => ({ id: s.id, version: s.version })),
    variants: results.variants,
    tasks: results.tasks.map((t) => ({ id: t.id, description: t.description })),
    rows,
    total: {
      ...overviewCell(results.runs),
      runs: results.runs.filter((r) => r.state !== 'missing').length,
      planned: results.runs.length,
    },
    lastRunAt: lastRun(results.runs),
    judged: results.judge !== null,
  }
}
