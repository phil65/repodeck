import type { EvalScaleCriterion, JudgePoints } from './eval-schema'
import { seededRandom } from './eval-stats'

/**
 * The pure part of the LLM judge (`server/evals/judge.ts`, docs/evals.md "Judge"): which runs go
 * into which batch under which letter, what a valid answer is, and the scores fitted from the
 * rankings. Deterministic: the same runs and answers give the same batches and scores.
 */

export const JUDGE_LETTERS = 'ABCDEFGH'

/** Batch sizes a judge takes: 2 is pairwise, more are ranked at once. */
export const JUDGE_BATCH_MIN = 2
export const JUDGE_BATCH_MAX = JUDGE_LETTERS.length

/** The letters of a batch of `n` runs: A, B, ... */
export function batchLetters(n: number): string[] {
  return [...JUDGE_LETTERS.slice(0, n)]
}

/** FNV-1a: a seed from a text (the task id), so batches don't depend on the order of tasks. */
export function seedOf(text: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

function shuffled<T>(items: readonly T[], rand: () => number): T[] {
  const out = [...items]
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1))
    ;[out[i], out[j]] = [out[j]!, out[i]!]
  }
  return out
}

/** Union-find over run keys: which runs are linked by some batch. */
class Components {
  private parent = new Map<string, string>()
  find(x: string): string {
    let p = this.parent.get(x) ?? x
    if (p !== x) {
      p = this.find(p)
      this.parent.set(x, p)
    }
    return p
  }
  join(a: string, b: string) {
    const [ra, rb] = [this.find(a), this.find(b)]
    if (ra !== rb) this.parent.set(ra, rb)
  }
}

export interface BatchPlanOptions {
  /** Runs per batch (fewer when the task has fewer runs) */
  size: number
  /** Batches each run should be in */
  rounds: number
  seed: number
}

/** Tries per batch to find an order of letters that puts runs where they were seldom before. */
const POSITION_TRIES = 24

/**
 * New batches so that every run is in `rounds` batches, counting the batches it is in already
 * (`existing`, run keys in letter order). Each batch starts with the run that needs most, then
 * takes runs from another linked group of runs if there is one (so the rankings connect all runs:
 * a new run is compared with judged ones, not only with other new ones), that still need batches,
 * were seldom with the batch's runs and are in few batches. Letters go to the order that repeats positions
 * least. Seeded: the same input gives the same batches.
 */
export function planBatches(
  runs: readonly string[],
  existing: readonly (readonly string[])[],
  { size, rounds, seed }: BatchPlanOptions,
): string[][] {
  const k = Math.min(size, runs.length)
  if (k < 2) return []
  const rand = seededRandom(seed)
  const order = new Map(shuffled(runs, rand).map((r, i) => [r, i]))
  const known = new Set(runs)
  const count = new Map(runs.map((r) => [r, 0]))
  const pairs = new Map<string, number>()
  const positions = new Map<string, number[]>(
    runs.map((r) => [r, Array.from({ length: JUDGE_LETTERS.length }, () => 0)]),
  )
  const groups = new Components()
  const pairKey = (a: string, b: string) => (a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`)
  const record = (batch: readonly string[]) => {
    const inPlan = batch.filter((r) => known.has(r))
    batch.forEach((r, i) => {
      if (!known.has(r)) return
      count.set(r, count.get(r)! + 1)
      positions.get(r)![i]!++
    })
    for (let i = 0; i < inPlan.length; i++) {
      for (let j = i + 1; j < inPlan.length; j++) {
        const key = pairKey(inPlan[i]!, inPlan[j]!)
        pairs.set(key, (pairs.get(key) ?? 0) + 1)
        groups.join(inPlan[i]!, inPlan[j]!)
      }
    }
  }
  for (const batch of existing) record(batch)
  const need = (r: string) => Math.max(0, rounds - count.get(r)!)

  const out: string[][] = []
  for (;;) {
    const needy = runs.filter((r) => need(r) > 0)
    if (needy.length === 0) break
    const anchor = needy.reduce((a, b) =>
      need(b) > need(a) || (need(b) === need(a) && order.get(b)! < order.get(a)!) ? b : a,
    )
    const batch = [anchor]
    while (batch.length < k) {
      const rank = (r: string): number[] => [
        batch.some((b) => groups.find(b) === groups.find(r)) ? 1 : 0,
        need(r) > 0 ? 0 : 1,
        batch.reduce((n, b) => n + (pairs.get(pairKey(b, r)) ?? 0), 0),
        count.get(r)!,
        order.get(r)!,
      ]
      const candidates = runs.filter((r) => !batch.includes(r))
      let best = candidates[0]!
      let bestRank = rank(best)
      for (const c of candidates.slice(1)) {
        const cr = rank(c)
        const i = cr.findIndex((v, j) => v !== bestRank[j])
        if (i >= 0 && cr[i]! < bestRank[i]!) {
          best = c
          bestRank = cr
        }
      }
      batch.push(best)
    }
    let placed = batch
    let cost = Infinity
    for (let t = 0; t < POSITION_TRIES; t++) {
      const candidate = shuffled(batch, rand)
      const c = candidate.reduce((sum, r, i) => sum + positions.get(r)![i]!, 0)
      if (c < cost) {
        cost = c
        placed = candidate
      }
    }
    record(placed)
    out.push(placed)
  }
  return out
}

/** A valid answer of the judge: every letter once, best first, with a reason per letter if given. */
export interface JudgeAnswer {
  ranking: string[]
  reasons: Record<string, string>
  /** By letter: the level per scale criterion; only when the task has a scale */
  points?: Record<string, Record<string, number>>
}

const MAX_REASON = 1500

/** The letter a judge wrote: `B`, `b`, `run-B`, `Run B`. */
function letterOf(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const m = /^\s*(?:run[-_ ]?)?([A-Za-z])\s*$/i.exec(value)
  return m ? m[1]!.toUpperCase() : null
}

/** The levels of a criterion, lowest first. */
export function levelsOf(criterion: EvalScaleCriterion): number[] {
  return Object.keys(criterion.levels)
    .map(Number)
    .sort((a, b) => a - b)
}

/** A level the judge wrote: `3` or `"3"`; null: not a whole number. */
function levelOf(value: unknown): number | null {
  const n = typeof value === 'string' && /^\s*\d+\s*$/.test(value) ? Number(value) : value
  return typeof n === 'number' && Number.isInteger(n) ? n : null
}

/** The points of every letter on every criterion, each a defined level; a reason for the judge if not. */
function checkPoints(
  raw: unknown,
  letters: readonly string[],
  scale: readonly EvalScaleCriterion[],
): { points: Record<string, Record<string, number>> } | { error: string } {
  const inner = `{${scale.map((c) => `"${c.id}": level`).join(', ')}}`
  const format = `{letter: ${inner}}`
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    return { error: `"points" is missing or not an object ${format}` }
  const byLetter = new Map<string, unknown>()
  for (const [key, value] of Object.entries(raw)) {
    const l = letterOf(key)
    if (l && letters.includes(l)) byLetter.set(l, value)
  }
  const missing = letters.filter((l) => !byLetter.has(l))
  if (missing.length) return { error: `"points" misses ${missing.join(', ')}: give every run points, ${format}` }
  const out: Record<string, Record<string, number>> = {}
  const problems: string[] = []
  for (const l of letters) {
    const given = byLetter.get(l)
    if (!given || typeof given !== 'object' || Array.isArray(given)) {
      problems.push(`${l} is not an object ${inner}`)
      continue
    }
    out[l] = {}
    for (const c of scale) {
      const levels = levelsOf(c)
      const level = levelOf((given as Record<string, unknown>)[c.id])
      if (!(c.id in given)) problems.push(`${l} has no "${c.id}"`)
      else if (level === null || !levels.includes(level))
        problems.push(
          `${l} "${c.id}" is ${JSON.stringify((given as Record<string, unknown>)[c.id])}, not one of ${levels.join(', ')}`,
        )
      else out[l]![c.id] = level
    }
  }
  if (problems.length) return { error: `"points": ${problems.join('; ')}` }
  return { points: out }
}

/**
 * Checks what the judge wrote against the batch's letters (and the task's scale, if it has one:
 * every run needs a defined level on every criterion); a reason for the judge if it is not valid.
 */
export function checkAnswer(
  raw: unknown,
  letters: readonly string[],
  scale?: readonly EvalScaleCriterion[],
): JudgeAnswer | { error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    return { error: 'not a JSON object with "ranking" and "reasons"' }
  const obj = raw as Record<string, unknown>
  if (!Array.isArray(obj.ranking)) return { error: '"ranking" is not a list of letters' }
  const ranking = obj.ranking.map(letterOf)
  const bad = obj.ranking.filter((_v, i) => ranking[i] === null || !letters.includes(ranking[i]!))
  if (bad.length)
    return {
      error: `"ranking" has ${bad.map((b) => JSON.stringify(b)).join(', ')}, which is no run of ${letters.join(', ')}`,
    }
  const twice = ranking.filter((l, i) => ranking.indexOf(l) !== i)
  if (twice.length) return { error: `"ranking" has ${[...new Set(twice)].join(', ')} more than once` }
  const missing = letters.filter((l) => !ranking.includes(l))
  if (missing.length) return { error: `"ranking" misses ${missing.join(', ')}: rank all ${letters.length} runs` }
  const reasons: Record<string, string> = {}
  if (obj.reasons && typeof obj.reasons === 'object' && !Array.isArray(obj.reasons)) {
    for (const [key, value] of Object.entries(obj.reasons)) {
      const l = letterOf(key)
      if (l && letters.includes(l) && typeof value === 'string' && value.trim())
        reasons[l] = value.trim().slice(0, MAX_REASON)
    }
  }
  if (!scale?.length) return { ranking: ranking as string[], reasons }
  const checked = checkPoints(obj.points, letters, scale)
  if ('error' in checked) return checked
  return { ranking: ranking as string[], reasons, points: checked.points }
}

/**
 * A run's points over its batches: per criterion the mean level and how many batches gave one,
 * and a total, the mean of the criteria each normalised to 0-100 by the ends of its scale
 * ((mean - lowest) / (highest - lowest) * 100), so it reads next to the score. Null: no points.
 * Criteria that are not in the scale (an older one) don't count.
 */
export function aggregatePoints(
  given: readonly Readonly<Record<string, number>>[],
  scale: readonly EvalScaleCriterion[],
): JudgePoints | null {
  const criteria: JudgePoints['criteria'] = {}
  const shares: number[] = []
  for (const c of scale) {
    const values = given.flatMap((p) => (typeof p[c.id] === 'number' ? [p[c.id]!] : []))
    if (values.length === 0) continue
    const mean = values.reduce((a, b) => a + b, 0) / values.length
    criteria[c.id] = { mean, n: values.length }
    const levels = levelsOf(c)
    const [lo, hi] = [levels[0]!, levels.at(-1)!]
    shares.push(hi > lo ? ((mean - lo) / (hi - lo)) * 100 : 0)
  }
  if (shares.length === 0) return null
  return { criteria, total: shares.reduce((a, b) => a + b, 0) / shares.length }
}

/** `72` for a points total (0-100), `–` for none. */
export function formatPointsTotal(total: number | null | undefined): string {
  return total === null || total === undefined ? '–' : String(Math.round(total))
}

/** `3.5` for a mean level: one decimal, none when whole. */
export function formatLevel(mean: number): string {
  return Number.isInteger(mean) ? String(mean) : mean.toFixed(1)
}

/** The `}` that closes the `{` at `start`, strings and escapes respected; -1: none. */
function matchingBrace(text: string, start: number): number {
  let depth = 0
  let inString = false
  for (let i = start; i < text.length; i++) {
    const c = text[i]
    if (inString) {
      if (c === '\\') i++
      else if (c === '"') inString = false
    } else if (c === '"') inString = true
    else if (c === '{') depth++
    else if (c === '}' && --depth === 0) return i
  }
  return -1
}

const hasRanking = (v: unknown) => Boolean(v && typeof v === 'object' && 'ranking' in v)

/**
 * The JSON object with a `ranking` in a judge's text answer (a fallback when it wrote no file):
 * the last one in a code fence, else the last balanced `{...}` that parses and has one (text
 * with braces after it, like `{foo}`, doesn't hide it).
 */
export function answerFromText(text: string): unknown {
  const body = text.slice(-40_000)
  const fences = [...body.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map((m) => m[1]!).reverse()
  for (const f of fences) {
    try {
      const v = JSON.parse(f) as unknown
      if (hasRanking(v)) return v
    } catch {
      // next
    }
  }
  for (let start = body.lastIndexOf('{'); start >= 0; start = start > 0 ? body.lastIndexOf('{', start - 1) : -1) {
    const end = matchingBrace(body, start)
    if (end < 0) continue
    try {
      const v = JSON.parse(body.slice(start, end + 1)) as unknown
      if (hasRanking(v)) return v
    } catch {
      // an earlier start
    }
  }
  return null
}

export interface FittedScore {
  /** Log-strength, centred: the mean over the task's judged runs is 0 */
  score: number
  /** 1: best; equal scores share a rank */
  rank: number
  /** Runs it was ranked above, over its batches */
  wins: number
  /** Runs it was ranked with, over its batches */
  comparisons: number
  batches: number
}

const FIT_TOLERANCE = 1e-10
const FIT_MAX_ITERATIONS = 20_000

/**
 * Plackett-Luce strengths from rankings (best first), fitted with Hunter's MM algorithm; for
 * rankings of two it is Bradley-Terry. A ranking of m runs is m - 1 choices: the best of all, the
 * best of the rest, and so on. Each run also gets one win and one loss against a virtual run of
 * strength 1 (a weak prior), so a run that always won has a finite score and runs that never met
 * stay comparable. Scores are log-strengths, centred on the mean: a difference d means the
 * better run wins a pair with probability 1 / (1 + e^-d).
 */
export function fitPlackettLuce(rankings: readonly (readonly string[])[]): Map<string, FittedScore> {
  const items = [...new Set(rankings.flat())].sort()
  const index = new Map(items.map((r, i) => [r, i]))
  const n = items.length
  const wins = new Array<number>(n).fill(1) // the prior's win
  for (const ranking of rankings) {
    for (let t = 0; t < ranking.length - 1; t++) wins[index.get(ranking[t]!)!]!++
  }
  let gamma = new Array<number>(n).fill(1)
  for (let iter = 0; iter < FIT_MAX_ITERATIONS; iter++) {
    const denom = gamma.map((g) => 2 / (g + 1)) // the prior's two comparisons
    for (const ranking of rankings) {
      const ids = ranking.map((r) => index.get(r)!)
      // Sum of strengths of the runs still in from stage t on
      let tail = ids.reduce((a, i) => a + gamma[i]!, 0)
      let acc = 0
      for (let t = 0; t < ids.length - 1; t++) {
        acc += 1 / tail
        denom[ids[t]!]! += acc
        tail -= gamma[ids[t]!]!
      }
      // The last run was in every stage
      denom[ids[ids.length - 1]!]! += acc
    }
    const next = gamma.map((_g, i) => wins[i]! / denom[i]!)
    const change = Math.max(...next.map((g, i) => Math.abs(Math.log(g) - Math.log(gamma[i]!))))
    gamma = next
    if (change < FIT_TOLERANCE) break
  }
  const logs = gamma.map(Math.log)
  const mean = logs.reduce((a, b) => a + b, 0) / (n || 1)
  const scores = logs.map((l) => l - mean)
  const out = new Map<string, FittedScore>()
  items.forEach((r, i) => {
    out.set(r, {
      score: scores[i]!,
      rank: 1 + scores.filter((s) => s > scores[i]! + 1e-9).length,
      wins: 0,
      comparisons: 0,
      batches: 0,
    })
  })
  for (const ranking of rankings) {
    ranking.forEach((r, p) => {
      const s = out.get(r)!
      s.wins += ranking.length - 1 - p
      s.comparisons += ranking.length - 1
      s.batches++
    })
  }
  return out
}

/** How often a run with this score beats a typical run of its task (score 0), as a share. */
export function beatsTypical(score: number): number {
  return 1 / (1 + Math.exp(-score))
}

/** `64` (per cent) for a score: what the Evals tab shows. */
export function formatJudgeScore(score: number | null): string {
  return score === null ? '–' : String(Math.round(100 * beatsTypical(score)))
}
