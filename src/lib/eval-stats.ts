import { EVAL_METRICS, type EvalMetricKey, type EvalRunMetrics } from './eval-metrics'

/**
 * Verdicts: is a server better, worse or the same as the baseline server, or can't the runs tell
 * yet? Plain, deterministic code (a seeded random generator: the same runs give the same verdict).
 * docs/evals.md explains the methods in words.
 *
 * - Pass rate: a Beta(1 + passed, 1 + failed) posterior per side.
 * - A metric (lower is better), passed runs only: the runs of a side are taken as log-normal, so
 *   the typical value (the median of a log-normal) is exp of the mean log. With a flat prior that
 *   mean has a Student-t posterior (n - 1 degrees of freedom), which stays wide for few runs.
 *
 * Both give draws of the change; the verdict reads its probabilities.
 */

export type VerdictKey = 'passes' | EvalMetricKey
export type VerdictKind = 'better' | 'worse' | 'same' | 'unclear'

/** Better or worse: at least this probability for the direction. */
export const CLEAR_P = 0.95
/** Same: at least this probability that the change is within the tolerance. */
export const SAME_P = 0.9
/** A metric's change that still counts as the same: ±10 % of the baseline. */
export const METRIC_TOLERANCE = 0.1
/** A pass rate's change that still counts as the same: ±15 percentage points. */
export const PASS_TOLERANCE = 0.15
/** Fewer runs (graded for the pass rate, passed for a metric) on a side: no verdict. */
export const MIN_RUNS = 2

const DRAWS = 10_000
const SEED = 0x5eed_2026

/**
 * The smallest step of a metric: one unit for counts, tokens, characters and milliseconds, a
 * hundredth of a cent for the cost. Logs are taken of value + unit, so a zero (no failed call) is
 * no minus infinity, and the spread of a side is at least the rounding error of one unit (1/√12
 * of it), so identical runs (5, 5) leave the typical value uncertain, not exact.
 */
const UNIT: Record<EvalMetricKey, number> = {
  toolCalls: 1,
  failedCalls: 1,
  outputTokens: 1,
  contextTokens: 1,
  toolOutputChars: 1,
  durationMs: 1,
  costUsd: 1e-4,
}

export interface Verdict {
  kind: VerdictKind
  /** The probability behind the verdict: of better, worse, same, or for unclear of `lean`. Null: too few runs */
  p: number | null
  /** For unclear: the more likely direction */
  lean: 'better' | 'worse' | null
  pBetter: number | null
  pWorse: number | null
  pSame: number | null
  /** 90 % interval of the change: relative for a metric (−0.2 is 20 % less), absolute for a pass rate */
  interval: [number, number] | null
  /** Runs counted: [baseline, server] (graded for the pass rate, passed with a value for a metric) */
  runs: [number, number]
}

/** mulberry32: small, fast, and the same numbers on every JavaScript engine. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function normal(rand: () => number): number {
  return Math.sqrt(-2 * Math.log(1 - rand())) * Math.cos(2 * Math.PI * rand())
}

/** Marsaglia and Tsang; shape below 1 by boosting. */
function gamma(shape: number, rand: () => number): number {
  if (shape < 1) return gamma(shape + 1, rand) * Math.pow(1 - rand(), 1 / shape)
  const d = shape - 1 / 3
  const c = 1 / Math.sqrt(9 * d)
  for (;;) {
    let x: number
    let v: number
    do {
      x = normal(rand)
      v = 1 + c * x
    } while (v <= 0)
    v = v * v * v
    const u = 1 - rand()
    if (Math.log(u) < 0.5 * x * x + d - d * v + d * Math.log(v)) return d * v
  }
}

function beta(a: number, b: number, rand: () => number): number {
  const x = gamma(a, rand)
  return x / (x + gamma(b, rand))
}

function studentT(df: number, rand: () => number): number {
  return normal(rand) / Math.sqrt((2 * gamma(df / 2, rand)) / df)
}

/**
 * Draws of the mean log of a side: mean + sd / √n · t(n − 1). The spread is at least the rounding
 * error of one unit on the log scale (unit / √12 / typical value).
 */
function meanLogDraw(values: readonly number[], unit: number): (rand: () => number) => number {
  const logs = values.map((v) => Math.log(v + unit))
  const n = logs.length
  const mean = logs.reduce((a, b) => a + b, 0) / n
  const sd = Math.sqrt(logs.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1))
  const scale = Math.max(sd, unit / Math.sqrt(12) / Math.exp(mean)) / Math.sqrt(n)
  return (rand) => mean + scale * studentT(n - 1, rand)
}

function quantile(sorted: readonly number[], q: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]
}

/** Reads draws of the change; `better` says which sign is better. */
function decide(changes: number[], better: 'lower' | 'higher', tolerance: number, runs: [number, number]): Verdict {
  let below = 0
  let above = 0
  let within = 0
  for (const c of changes) {
    if (c < 0) below++
    else if (c > 0) above++
    if (Math.abs(c) <= tolerance) within++
  }
  const n = changes.length
  const pBetter = (better === 'lower' ? below : above) / n
  const pWorse = (better === 'lower' ? above : below) / n
  const pSame = within / n
  changes.sort((a, b) => a - b)
  const interval: [number, number] = [quantile(changes, 0.05), quantile(changes, 0.95)]
  const common = { pBetter, pWorse, pSame, interval, runs }
  if (pSame >= SAME_P) return { kind: 'same', p: pSame, lean: null, ...common }
  if (pBetter >= CLEAR_P) return { kind: 'better', p: pBetter, lean: null, ...common }
  if (pWorse >= CLEAR_P) return { kind: 'worse', p: pWorse, lean: null, ...common }
  const lean = pBetter >= pWorse ? 'better' : 'worse'
  return { kind: 'unclear', p: Math.max(pBetter, pWorse), lean, ...common }
}

function tooFew(runs: [number, number]): Verdict {
  return { kind: 'unclear', p: null, lean: null, pBetter: null, pWorse: null, pSame: null, interval: null, runs }
}

/**
 * Verdicts by their input: the same numbers give the same verdict, so the results page doesn't
 * draw 10 000 samples per cell again on every render. Bounded; the oldest go first.
 */
const cache = new Map<string, Verdict>()
const CACHE_SIZE = 5000

function cached(key: string, compute: () => Verdict): Verdict {
  const hit = cache.get(key)
  if (hit) return hit
  const verdict = compute()
  if (cache.size >= CACHE_SIZE) cache.delete(cache.keys().next().value as string)
  cache.set(key, verdict)
  return verdict
}

/** The server's pass rate against the baseline's (higher is better). */
export function passRateVerdict(
  baseline: { passed: number; graded: number },
  server: { passed: number; graded: number },
): Verdict {
  return cached(`passes|${baseline.passed}/${baseline.graded}|${server.passed}/${server.graded}`, () =>
    computePassRate(baseline, server),
  )
}

function computePassRate(
  baseline: { passed: number; graded: number },
  server: { passed: number; graded: number },
): Verdict {
  const runs: [number, number] = [baseline.graded, server.graded]
  if (baseline.graded < MIN_RUNS || server.graded < MIN_RUNS) return tooFew(runs)
  const rand = seededRandom(SEED)
  const changes = Array.from(
    { length: DRAWS },
    () =>
      beta(1 + server.passed, 1 + server.graded - server.passed, rand) -
      beta(1 + baseline.passed, 1 + baseline.graded - baseline.passed, rand),
  )
  return decide(changes, 'higher', PASS_TOLERANCE, runs)
}

/** A metric of the server's passed runs against the baseline's (lower is better). */
export function metricVerdict(baseline: readonly number[], server: readonly number[], key: EvalMetricKey): Verdict {
  return cached(`${key}|${baseline.join(',')}|${server.join(',')}`, () => computeMetric(baseline, server, key))
}

function computeMetric(baseline: readonly number[], server: readonly number[], key: EvalMetricKey): Verdict {
  const runs: [number, number] = [baseline.length, server.length]
  if (baseline.length < MIN_RUNS || server.length < MIN_RUNS) return tooFew(runs)
  const rand = seededRandom(SEED)
  const base = meanLogDraw(baseline, UNIT[key])
  const mine = meanLogDraw(server, UNIT[key])
  const changes = Array.from({ length: DRAWS }, () => Math.exp(mine(rand) - base(rand)) - 1)
  return decide(changes, 'lower', METRIC_TOLERANCE, runs)
}

/** What a verdict reads of a run (results page summaries and run files alike). */
export interface VerdictRun {
  taskId: string
  serverId: string
  variantId: string
  repeat: number
  /** `passed` and `failed` count, anything else (broken, missing) doesn't */
  state: string
  metrics: EvalRunMetrics | null
}

export function passCounts(runs: readonly VerdictRun[]): { passed: number; graded: number } {
  const graded = runs.filter((r) => r.state === 'passed' || r.state === 'failed')
  return { passed: graded.filter((r) => r.state === 'passed').length, graded: graded.length }
}

/** A metric's values of the passed runs (unknown ones left out). */
export function passedValues(runs: readonly VerdictRun[], key: EvalMetricKey): number[] {
  return runs.flatMap((r) => {
    const v = r.state === 'passed' ? r.metrics?.values[key] : null
    return v === null || v === undefined ? [] : [v]
  })
}

/**
 * One cell (a task and agent) of a server against the same cell of the baseline. For the pass
 * rate the runs may span several tasks (pooled); for a metric give one task's runs.
 */
export function cellVerdict(
  runs: readonly VerdictRun[],
  baselineRuns: readonly VerdictRun[],
  key: VerdictKey,
): Verdict {
  if (key === 'passes') return passRateVerdict(passCounts(baselineRuns), passCounts(runs))
  return metricVerdict(passedValues(baselineRuns, key), passedValues(runs, key), key)
}

/** A verdict per task, for runs of several tasks. */
export function taskVerdicts(
  runs: readonly VerdictRun[],
  baselineRuns: readonly VerdictRun[],
  key: VerdictKey,
): Map<string, Verdict> {
  const tasks = [...new Set([...runs, ...baselineRuns].map((r) => r.taskId))]
  return new Map(
    tasks.map((t) => [
      t,
      cellVerdict(
        runs.filter((r) => r.taskId === t),
        baselineRuns.filter((r) => r.taskId === t),
        key,
      ),
    ]),
  )
}

export function countVerdicts(verdicts: Iterable<Verdict>): Record<VerdictKind, number> {
  const counts: Record<VerdictKind, number> = { better: 0, worse: 0, same: 0, unclear: 0 }
  for (const v of verdicts) counts[v.kind]++
  return counts
}

function formatP(p: number): string {
  return p >= 0.995 ? '> 0.99' : p.toFixed(2)
}

/** `better (P 0.96)`, `unclear (P 0.82 better)`, `unclear (too few runs)` */
export function formatVerdict(v: Verdict): string {
  if (v.p === null) return 'unclear (too few runs)'
  if (v.kind === 'unclear') return `unclear (P ${formatP(v.p)} ${v.lean})`
  return `${v.kind} (P ${formatP(v.p)})`
}

/** `3 better · 1 same · 3 unclear` (kinds with none left out) */
export function formatCounts(counts: Record<VerdictKind, number>): string {
  const parts = (['better', 'worse', 'same', 'unclear'] as const)
    .filter((k) => counts[k] > 0)
    .map((k) => `${counts[k]} ${k}`)
  return parts.join(' · ') || 'nothing to compare'
}

function signedPct(x: number): string {
  const pct = Math.round(x * 100)
  return pct === 0 ? '±0' : `${pct > 0 ? '+' : '−'}${Math.abs(pct)}`
}

/** The verdict in a few lines: probabilities, the interval of the change and the runs. */
export function explainVerdict(v: Verdict, key: VerdictKey): string {
  const what = key === 'passes' ? 'pass rate' : (EVAL_METRICS.find((m) => m.key === key)?.label.toLowerCase() ?? key)
  const lines = [`${formatVerdict(v)}: ${what}`]
  if (v.p !== null && v.interval) {
    const tolerance = key === 'passes' ? `±${PASS_TOLERANCE * 100} points` : `±${METRIC_TOLERANCE * 100} %`
    const [lo, hi] = v.interval
    const interval =
      key === 'passes' ? `${signedPct(lo)} … ${signedPct(hi)} points` : `${signedPct(lo)} % … ${signedPct(hi)} %`
    lines.push(
      `P better ${formatP(v.pBetter!)}, worse ${formatP(v.pWorse!)}, same (${tolerance}) ${formatP(v.pSame!)}`,
      `90 % interval of the change: ${interval}`,
    )
  } else {
    lines.push(`Needs ${MIN_RUNS} ${key === 'passes' ? 'graded' : 'passed'} runs on each side`)
  }
  lines.push(`${key === 'passes' ? 'Graded' : 'Passed'} runs: ${v.runs[0]} baseline, ${v.runs[1]} this server`)
  return lines.join('\n')
}

/** A task and agent with all its servers: adaptive repeats add a repeat to all of them at once. */
export interface CellState {
  taskId: string
  variantId: string
  /** The highest repeat it has started (at least `repeats`) */
  repeats: number
  /** Runs of its started repeats that are not done (missing, broken, to grade) */
  open: number
}

export interface RepeatDecision extends CellState {
  /** A watched verdict is unclear */
  unclear: boolean
  /** Add repeat `repeats + 1`: unclear, nothing open, below max_repeats */
  add: boolean
  /** The watched verdicts over all its finished runs, per server against the baseline */
  verdicts: { serverId: string; key: VerdictKey; verdict: Verdict }[]
}

export interface AdaptiveConfig {
  /** The first one is the baseline */
  servers: readonly string[]
  watch: readonly VerdictKey[]
  maxRepeats: number
}

/**
 * Which cells get another repeat, each judged on all its finished runs: a cell settles or not on
 * its own, and a round must be complete (no open run) before the next one starts.
 */
export function repeatDecisions(
  finished: readonly VerdictRun[],
  cells: readonly CellState[],
  config: AdaptiveConfig,
): RepeatDecision[] {
  const [baseline, ...others] = config.servers
  return cells.map((cell) => {
    const of = (serverId: string) =>
      finished.filter((r) => r.taskId === cell.taskId && r.variantId === cell.variantId && r.serverId === serverId)
    const base = of(baseline)
    const verdicts = others.flatMap((serverId) => {
      const mine = of(serverId)
      return config.watch.map((key) => ({ serverId, key, verdict: cellVerdict(mine, base, key) }))
    })
    const unclear = verdicts.some((v) => v.verdict.kind === 'unclear')
    return { ...cell, unclear, add: unclear && cell.open === 0 && cell.repeats < config.maxRepeats, verdicts }
  })
}

/**
 * `gearbox/haiku: toolCalls unclear (P 0.82 better), passes unclear (P 0.50 worse), +1 repeat (#6)`;
 * settled cells list their verdicts.
 */
export function describeDecision(d: RepeatDecision, config: AdaptiveConfig): string {
  const shown = d.unclear ? d.verdicts.filter((v) => v.verdict.kind === 'unclear') : d.verdicts
  const parts = shown.map(
    (v) => `${config.servers.length > 2 ? `${v.serverId} ` : ''}${v.key} ${formatVerdict(v.verdict)}`,
  )
  const what = d.add
    ? `+1 repeat (#${d.repeats + 1})`
    : !d.unclear
      ? 'settled'
      : d.open > 0
        ? `waits for ${d.open} open runs`
        : `at max_repeats (${config.maxRepeats})`
  return `${d.taskId}/${d.variantId}: ${parts.join(', ')}, ${what}`
}
