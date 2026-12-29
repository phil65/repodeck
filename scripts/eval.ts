#!/usr/bin/env bun
/**
 * Evals for MCP servers (docs/evals.md).
 *
 *   bun run eval run <experiment.yaml> [--agent <ids>] [--task <ids>] [--dry-run] [--regrade]
 *   bun run eval report <experiment.yaml>
 *   bun run eval compact <experiment.yaml> [--dry-run] [--older-than <days>]
 *   bun run eval artifacts <experiment.yaml> [--task <id>] [--force] [--dry-run]
 *   bun run eval judge <experiment.yaml> [--task <id>] [--batch N] [--rounds N] [--force] [--dry-run]
 *   bun run eval sync [experiment.yaml...] [--dry-run] [--digests-only] [--to <host:path>]
 *
 * `run` does what is missing: finished runs stay, broken ones are done again, and runs whose check
 * changed are graded again without the agent. `--agent` and `--task` (ids, with commas) do only those.
 * `run` and `report` compact runs older than
 * `REPODECK_EVAL_KEEP_DAYS` (14, 0: never): only their digest stays (and `artifacts/`).
 * `artifacts` runs the tasks' post_run commands for graded runs that have none yet (`--force`: again).
 * `judge` has the experiment's judge rank graded runs of each task, blind and a few at a time, by
 * the task's rubric; only batches that are missing (`--force`: all again).
 * `sync` sends results to the server's read-only Evals tab over SSH (rsync); `run` and `judge` do it
 * afterwards with `--sync` or `REPODECK_EVAL_SYNC=1` (docs/evals.md, "Remote").
 */
import { parseArgs } from 'node:util'
import {
  digestMetrics,
  EVAL_METRICS,
  type EvalMetricKey,
  formatChange,
  formatMetric,
  median,
  metricCell,
} from '../src/lib/eval-metrics'
import {
  formatJudgeScore,
  formatLevel,
  formatPointsTotal,
  JUDGE_BATCH_MAX,
  JUDGE_BATCH_MIN,
} from '../src/lib/eval-judge'
import type { JudgePoints, JudgeScore } from '../src/lib/eval-schema'
import type { EvalRun } from '../src/lib/eval-schema'
import {
  cellVerdict,
  countVerdicts,
  describeDecision,
  formatCounts,
  formatVerdict,
  passCounts,
  taskVerdicts,
  type VerdictRun,
} from '../src/lib/eval-stats'
import { keepDays } from '../src/server/evals/digest'
import { acquireExperimentLock } from '../src/server/evals/lock'
import { type EvalPlan, maxRepeats, type PlannedRun, planExperiment, selectRuns } from '../src/server/evals/plan'
import { fitScores, judgePlan, judgeSetup, type JudgeTaskPlan, runJudging } from '../src/server/evals/judge'
import { describeArtifacts, makeArtifacts } from '../src/server/evals/post-run'
import { syncExperiments, syncTarget } from '../src/server/evals/sync'
import {
  adaptiveConfig,
  adaptiveSummary,
  artifactSelection,
  compactCandidates,
  compactRuns,
  experimentItems,
  readItems,
  type RunItem,
  runExperiment,
  verdictRun,
} from '../src/server/evals/run'

const USAGE =
  'usage: eval run <experiment.yaml> [--agent <id,id>] [--task <id,id>] [--dry-run] [--regrade] [--sync] | eval report <experiment.yaml> | eval compact <experiment.yaml> [--dry-run] [--older-than <days>] | eval artifacts <experiment.yaml> [--task <id>] [--force] [--dry-run] | eval judge <experiment.yaml> [--task <id>] [--batch N] [--rounds N] [--force] [--dry-run] [--sync] | eval sync [experiment.yaml...] [--dry-run] [--digests-only] [--to <host:path>]'

const label = (r: PlannedRun) => `${r.task.task.task_id}  ${r.server.id}  ${r.variantId}  #${r.repeat}`
const cost = (usd: number | null) => (usd === null ? 'cost unknown' : `$${usd.toFixed(3)}`)

function printRun(run: EvalRun) {
  const passed = run.checks.filter((c) => c.pass).length
  console.log(
    `  ${run.status}: ${passed}/${run.checks.length} checks, ${run.tool_calls.length} tool calls, ${(run.duration_ms / 1000).toFixed(0)} s, ${cost(run.cost_usd)}${run.stopped === 'done' ? '' : `, stopped: ${run.stopped}`}`,
  )
  if (run.error) console.log(run.error.replace(/^/gm, '    '))
  for (const c of run.checks.filter((c) => !c.pass).slice(0, 8)) {
    console.log(`    - ${c.name}${c.detail ? `: ${c.detail}` : ''}`)
  }
}

/** `    calls        17.5 -> 12               unclear (P 0.82 better)` */
function verdictLine(name: string, from: string, to: string, verdict: string): string {
  return `    ${name.padEnd(12)} ${`${from} -> ${to}`.padEnd(26)} ${verdict}`
}

/** Pass rate and every metric of a server against the baseline, one line each. */
function printComparison(mine: VerdictRun[], base: VerdictRun[], tasks: number) {
  const [b, m] = [passCounts(base), passCounts(mine)]
  console.log(
    verdictLine(
      'passes',
      `${b.passed}/${b.graded}`,
      `${m.passed}/${m.graded}`,
      formatVerdict(cellVerdict(mine, base, 'passes')),
    ),
  )
  for (const { key, short } of EVAL_METRICS) {
    const cell = metricCell(mine, base, key)
    if (tasks === 1) {
      const verdict = cellVerdict(mine, base, key)
      console.log(
        verdictLine(short, formatMetric(key, cell.baseline), formatMetric(key, cell.value), formatVerdict(verdict)),
      )
    } else {
      const counts = formatCounts(countVerdicts(taskVerdicts(mine, base, key).values()))
      const change = cell.change === null ? '' : ` (${formatChange(cell.change)})`
      console.log(
        verdictLine(
          short,
          formatMetric(key, cell.baseline),
          `${formatMetric(key, cell.value)}${change}`,
          `tasks: ${counts}`,
        ),
      )
    }
  }
}

async function report(file: string) {
  const plan = await planExperiment(file)
  const all = await readItems(plan)
  const items = experimentItems(plan, all)
  // Open runs too: a task without a finished run counts as unclear, as in the Evals tab
  const finished = items.map(verdictRun)
  const servers = plan.experiment.servers.map((s) => s.id)
  const [baseline] = servers
  const of = (task: string | null, variant: string, server: string) =>
    finished.filter((r) => (task === null || r.taskId === task) && r.variantId === variant && r.serverId === server)
  const tasks = [...new Set(plan.runs.map((r) => r.task.task.task_id))]
  for (const task of tasks) {
    console.log(`\n${task}`)
    for (const { variant_id } of plan.experiment.variants) {
      for (const server of servers) {
        const cell = items.filter(
          ({ planned: p }) => p.task.task.task_id === task && p.variantId === variant_id && p.server.id === server,
        )
        const done = cell.flatMap(({ run, state }) => (run && state === 'done' ? [run] : []))
        const broken = cell.filter(({ run }) => run?.status === 'error').length
        const changed = cell.filter(({ state }) => state === 'changed').length
        const toGrade = cell.filter(({ run, state }) => state === 'grade' && run?.status !== 'error').length
        const missing = cell.length - done.length - broken - changed - toGrade
        const passed = done.filter((r) => r.status === 'passed').length
        const known = done.flatMap((r) => (r.cost_usd === null ? [] : [r.cost_usd]))
        const notes = [
          `${passed} of ${done.length} passed`,
          broken ? `${broken} broken` : '',
          changed ? `${changed} of an older prompt, server or agent` : '',
          toGrade ? `${toGrade} to grade again` : '',
          missing ? `${missing} missing` : '',
          known.length
            ? `$${known.reduce((a, b) => a + b, 0).toFixed(2)}${known.length < done.length ? ' or more' : ''}`
            : '',
        ]
        console.log(`  ${variant_id.padEnd(16)} ${server.padEnd(12)} ${notes.filter(Boolean).join(', ')}`)
        const measured = done.filter((r) => r.status === 'passed').map((r) => digestMetrics(r).values)
        if (measured.length) {
          const m = (key: EvalMetricKey) =>
            formatMetric(key, median(measured.flatMap((v) => (v[key] === null ? [] : [v[key] as number]))))
          console.log(
            `  ${''.padEnd(29)} median of passed: ${m('toolCalls')} calls (${m('failedCalls')} failed), ${m('outputTokens')} out, ${m('contextTokens')} context, ${m('toolOutputChars')} tool output, ${m('durationMs')}`,
          )
        }
        if (server !== baseline) {
          console.log(`  ${''.padEnd(29)} against ${baseline}:`)
          printComparison(of(task, variant_id, server), of(task, variant_id, baseline), 1)
        }
      }
    }
  }
  if (tasks.length > 1 && servers.length > 1) {
    console.log(
      '\nAll tasks (pass rate pooled; metrics: sum of task medians over tasks passed on both sides, verdicts per task)',
    )
    for (const { variant_id } of plan.experiment.variants) {
      for (const server of servers.slice(1)) {
        console.log(`  ${variant_id} ${server} against ${baseline}:`)
        printComparison(of(null, variant_id, server), of(null, variant_id, baseline), tasks.length)
      }
    }
  }
  if (maxRepeats(plan.experiment) > plan.experiment.repeats) printOutlook(plan, all)
  await printJudgeScores(plan)
}

/** Judge scores per task: the mean per agent and server, from the current batches. */
async function printJudgeScores(plan: EvalPlan) {
  const setup = await judgeSetup(plan)
  if (!setup) return
  const tasks = (await judgePlan(plan, setup)).filter((t) => t.config)
  if (tasks.length === 0) return
  const scaled = tasks.some((t) => t.config?.scale)
  console.log(
    `\nJudge (${setup.label}; score: how often a run beats a typical run of its task, in %${scaled ? "; points: on the task's fixed scale, 0-100, comparable across experiments" : ''})`,
  )
  for (const t of tasks) {
    const current = t.judgments.batches.filter((b) => t.states.get(b.id) === 'current')
    const stale = t.judgments.batches.filter((b) => t.states.get(b.id) === 'stale').length
    const scores = fitScores(current, t.config?.scale)
    const todo = t.todo.length ? `, ${t.todo.length} judge calls missing` : ''
    console.log(`  ${t.taskId}: ${current.length} batches${stale ? `, ${stale} stale` : ''}${todo}`)
    for (const { variant_id } of plan.experiment.variants) {
      for (const { id } of plan.experiment.servers) {
        const mine = Object.entries(scores)
          .filter(([key]) => key.startsWith(`${id}/${variant_id}/`))
          .map(([, s]) => s)
        if (mine.length === 0) continue
        const mean = mine.reduce((a, s) => a + s.score, 0) / mine.length
        console.log(
          `    ${variant_id.padEnd(16)} ${id.padEnd(12)} ${formatJudgeScore(mean).padStart(3)}${meanPoints(mine)}  (${mine.length} runs)`,
        )
      }
    }
  }
}

/** `  points 72 (mechanism 3.5, looks 4)`: the mean over runs with points; empty without. */
function meanPoints(scores: readonly JudgeScore[]): string {
  const withPoints = scores.flatMap((s) => (s.points ? [s.points] : []))
  if (withPoints.length === 0) return ''
  const total = withPoints.reduce((a, p) => a + p.total, 0) / withPoints.length
  const ids = [...new Set(withPoints.flatMap((p) => Object.keys(p.criteria)))]
  const criteria = ids.map((id) => {
    const means = withPoints.flatMap((p) => (p.criteria[id] ? [p.criteria[id].mean] : []))
    return `${id} ${formatLevel(means.reduce((a, b) => a + b, 0) / means.length)}`
  })
  return `  points ${formatPointsTotal(total).padStart(3)} (${criteria.join(', ')})`
}

/** `  points 72 (mechanism 3.5, looks 4)` of one run */
function runPoints(points: JudgePoints | undefined): string {
  if (!points) return ''
  return `  points ${formatPointsTotal(points.total).padStart(3)} (${Object.entries(points.criteria)
    .map(([id, c]) => `${id} ${formatLevel(c.mean)}`)
    .join(', ')})`
}

/** `judge --dry-run`: per task the runs, what is judged already, and the batches to come. */
function printJudgePlan(tasks: JudgeTaskPlan[]) {
  for (const t of tasks) {
    if (!t.config) {
      console.log(`${t.taskId}: no judge in task.yaml, not judged`)
      continue
    }
    const count = (state: string) => t.judgments.batches.filter((b) => t.states.get(b.id) === state).length
    const notes = [
      `${count('current')} judged batches`,
      count('stale') ? `${count('stale')} stale` : '',
      count('failed') ? `${count('failed')} failed` : '',
    ]
    console.log(`${t.taskId}: ${t.runs.size} runs to judge, ${notes.filter(Boolean).join(', ')}`)
    for (const s of t.skipped) console.log(`  skipped ${s.key}: ${s.why}`)
    for (const keys of t.todo)
      console.log(`  batch  ${keys.map((k, i) => `${String.fromCharCode(65 + i)} ${k}`).join('   ')}`)
  }
}

/** The scores of a judged task, best first. */
function printTaskScores(t: JudgeTaskPlan) {
  const current = t.judgments.batches.filter((b) => t.states.get(b.id) === 'current')
  const scores = Object.entries(fitScores(current, t.config?.scale)).sort(([, a], [, b]) => a.rank - b.rank)
  if (scores.length === 0) return
  console.log(`\n${t.taskId}: ${current.length} batches`)
  for (const [key, s] of scores) {
    const status = t.runs.get(key)?.digest.status ?? ''
    console.log(
      `  #${String(s.rank).padEnd(3)} ${key.padEnd(28)} ${formatJudgeScore(s.score).padStart(3)}  ${s.wins}/${s.comparisons} wins  ${status}${runPoints(s.points)}`,
    )
  }
}

async function judge(
  file: string,
  options: { taskId?: string; batch?: number; rounds?: number; force: boolean; dryRun: boolean },
) {
  const plan = await planExperiment(file)
  const setup = await judgeSetup(plan, options)
  if (!setup) throw new Error(`${file} has no judge: (docs/evals.md, "Judge")`)
  console.log(`judge: ${setup.label}, batches of ${setup.batchSize}, each run in ${setup.rounds} batches`)
  if (options.dryRun) {
    const tasks = await judgePlan(plan, setup, options)
    printJudgePlan(tasks)
    const calls = tasks.reduce((n, t) => n + t.todo.length, 0)
    console.log(
      `\n${calls} judge calls${calls ? ' on your model quota' : ''}${options.force ? ' (--force: earlier batches are kept, not counted)' : ''}`,
    )
    return
  }
  const interrupt = new AbortController()
  process.once('SIGINT', () => {
    console.log('\nstopping ...')
    interrupt.abort()
  })
  const parent = process.ppid
  setInterval(() => {
    if (process.ppid !== parent && !interrupt.signal.aborted) {
      console.log('the parent process is gone: stopping ...')
      interrupt.abort()
    }
  }, 2000).unref()
  let cost = 0
  let costKnown = true
  const tasks = await runJudging(plan, {
    ...options,
    signal: interrupt.signal,
    onBatchStart: (t, id, keys, index, total) => {
      console.log(
        `${t.taskId} ${id} (${index}/${total}): ${keys.map((k, i) => `${String.fromCharCode(65 + i)} ${k}`).join(', ')}`,
      )
    },
    onBatchDone: (_t, b) => {
      if (b.cost_usd === null) costKnown = false
      else cost += b.cost_usd
      const took = `${Math.round(b.duration_ms / 1000)} s, ${b.cost_usd === null ? 'cost unknown' : `$${b.cost_usd.toFixed(3)}`}${b.attempts > 1 ? ', retried' : ''}`
      if (b.status === 'ok') {
        console.log(`  ${b.ranking.join(' > ')}  (${took})`)
        for (const l of b.ranking) {
          const points = b.points?.[l]
            ? ` [${Object.entries(b.points[l])
                .map(([id, level]) => `${id} ${level}`)
                .join(', ')}]`
            : ''
          console.log(`    ${l}${points}: ${(b.reasons[l] ?? '').replace(/\s+/g, ' ')}`)
        }
      } else {
        console.log(`  failed (${took}): ${b.error ?? ''}`)
      }
    },
  })
  for (const t of tasks) if (t.config) printTaskScores(t)
  const done = tasks.reduce((n, t) => n + t.todo.length, 0)
  if (done) console.log(`\njudge cost: ${costKnown ? '' : 'at least '}$${cost.toFixed(3)}`)
  return !interrupt.signal.aborted
}

/** Adaptive repeats: where they stand (judged on all finished runs), and what comes next. */
function printOutlook(plan: EvalPlan, items: RunItem[]) {
  const { repeats, watch } = plan.experiment
  const servers = plan.experiment.servers
  console.log(
    `\nAdaptive repeats: ${repeats} to ${maxRepeats(plan.experiment)}, watching ${watch.join(', ')} against ${servers[0].id}`,
  )
  if (servers.length < 2) {
    console.log('  one server: nothing to compare, so no adaptive repeats')
    return
  }
  const summary = adaptiveSummary(plan, items)
  const open = experimentItems(plan, items).filter((i) => i.state !== 'done').length
  if (open > 0) console.log(`  ${open} runs are open (missing, broken or to grade): they come first`)
  console.log(
    summary.unclear === 0
      ? '  every task and agent is settled'
      : `  the next round adds ${summary.nextRuns} runs; ${summary.unclear} unclear (${summary.waiting} wait for open runs, ${summary.atMax} at max_repeats)`,
  )
  for (const line of summary.lines) console.log(`  ${line}`)
}

function formatBytes(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`
  if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(1)} MB`
  return `${Math.round(bytes / 1e3)} kB`
}

/** `compact`: every graded run (or those older than `olderThan` days), or the list with `dryRun`. */
async function compact(plan: EvalPlan, olderThan: number, dryRun: boolean) {
  const candidates = await compactCandidates(plan, olderThan)
  const bytes = candidates.reduce((a, c) => a + c.bytes, 0)
  const age = olderThan > 0 ? ` started more than ${olderThan} days ago` : ''
  if (candidates.length === 0) {
    console.log(`nothing to compact${age}`)
    return
  }
  for (const { digest: d, bytes: b } of candidates) {
    console.log(
      `${dryRun ? 'would compact' : 'compact'}  ${d.task_id}  ${d.server_id}  ${d.variant_id}  #${d.repeat}  ${d.started_at.slice(0, 10)}  ${formatBytes(b)}`,
    )
  }
  if (dryRun) {
    console.log(`\n${candidates.length} runs${age} would keep only their digest, ${formatBytes(bytes)} freed`)
    return
  }
  const release = await acquireExperimentLock(plan.resultsDir)
  try {
    const { freed, failed } = await compactRuns(candidates)
    const done = candidates.length - failed.length
    console.log(
      `\n${done} runs compacted, ${formatBytes(freed)} freed: they count as before, but can't be graded again`,
    )
    for (const f of failed) console.log(`  not compacted: ${f}`)
  } finally {
    await release()
  }
}

/**
 * Before `report` and after a finished `run` (so `--regrade` and grading after a changed check come
 * first, and a run refused for changed runs deletes nothing): settled runs older than the keep days
 * lose all but their digest.
 */
async function autoCompact(plan: EvalPlan) {
  const days = keepDays()
  if (days === 0) return
  let release: () => Promise<void>
  try {
    release = await acquireExperimentLock(plan.resultsDir)
  } catch {
    // Skip opportunistic auto-compaction while another process owns the experiment lock
    return
  }
  try {
    const candidates = await compactCandidates(plan, days)
    if (candidates.length === 0) return
    const { freed, failed } = await compactRuns(candidates)
    console.log(
      `compacted ${candidates.length - failed.length} runs older than ${days} days (${formatBytes(freed)} freed; REPODECK_EVAL_KEEP_DAYS=0 keeps them whole)`,
    )
    for (const f of failed) console.log(`  not compacted: ${f}`)
  } finally {
    await release()
  }
}

/** `artifacts`: post_run for graded runs that still have their run file and no artifacts (`force`: all). */
async function artifacts(plan: EvalPlan, options: { taskId?: string; force: boolean; dryRun: boolean }) {
  const release = options.dryRun ? null : await acquireExperimentLock(plan.resultsDir)
  try {
    const sel = await artifactSelection(plan, options)
    for (const id of sel.withoutHooks) console.log(`task ${id} has no post_run`)
    if (sel.compacted) console.log(`${sel.compacted} compacted runs skipped: their run file is gone, post_run needs it`)
    if (sel.done)
      console.log(`${sel.done} runs have artifacts already${options.force ? '' : ' (--force makes them again)'}`)
    if (sel.todo.length === 0) {
      console.log('no run to make artifacts for')
      return
    }
    const interrupt = new AbortController()
    process.once('SIGINT', () => {
      console.log('\nstopping ...')
      interrupt.abort()
    })
    for (const planned of sel.todo) {
      if (interrupt.signal.aborted) break
      if (options.dryRun) {
        console.log(`would make  ${label(planned)}`)
        continue
      }
      console.log(label(planned))
      const outcome = await makeArtifacts(planned, interrupt.signal)
      if (outcome) for (const line of describeArtifacts(outcome)) console.log(line)
    }
    if (options.dryRun) console.log(`\n${sel.todo.length} runs would get artifacts`)
  } finally {
    if (release) await release()
  }
}

/** `sync`: the experiments (all of the workspace without files) to the server, or what would go. */
async function sync(files: string[], options: { dryRun: boolean; target?: string; digestsOnly?: boolean }) {
  const { staged, code } = await syncExperiments(files, { ...options, onLine: (line) => console.log(line) })
  if (staged.length === 0) console.log('no experiment to sync')
  if (code !== 0) throw new Error(`rsync to ${options.target ?? syncTarget()} failed (exit ${code})`)
  if (!options.dryRun && staged.length) console.log(`synced ${staged.length} experiments`)
}

/** After `run` or `judge`, when asked: a failed sync is said and fails the command, the results stay. */
async function syncAfter(file: string, asked: boolean | undefined) {
  if (!asked && process.env.REPODECK_EVAL_SYNC !== '1') return
  console.log('')
  try {
    await sync([file], { dryRun: false })
  } catch (err) {
    console.error(`sync failed: ${err instanceof Error ? err.message : String(err)}`)
    process.exitCode = 1
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      'dry-run': { type: 'boolean' },
      regrade: { type: 'boolean' },
      'older-than': { type: 'string' },
      task: { type: 'string' },
      agent: { type: 'string' },
      force: { type: 'boolean' },
      batch: { type: 'string' },
      rounds: { type: 'string' },
      sync: { type: 'boolean' },
      to: { type: 'string' },
      'digests-only': { type: 'boolean' },
    },
  })
  const [command, file] = positionals
  if (command === 'sync') {
    return sync(positionals.slice(1), {
      dryRun: Boolean(values['dry-run']),
      target: values.to,
      digestsOnly: values['digests-only'],
    })
  }
  if (!file || !['run', 'report', 'compact', 'artifacts', 'judge'].includes(command)) throw new Error(USAGE)
  if (values.agent !== undefined && command !== 'run') throw new Error('--agent is for run')
  if (command === 'judge') {
    const int = (name: string, raw: string | undefined, min: number, max: number) => {
      if (raw === undefined) return undefined
      const n = Number(raw)
      if (!Number.isInteger(n) || n < min || n > max)
        throw new Error(`--${name} takes a whole number from ${min} to ${max}`)
      return n
    }
    const dryRun = Boolean(values['dry-run'])
    const done = await judge(file, {
      taskId: values.task,
      batch: int('batch', values.batch, JUDGE_BATCH_MIN, JUDGE_BATCH_MAX),
      rounds: int('rounds', values.rounds, 1, 10),
      force: Boolean(values.force),
      dryRun,
    })
    if (!dryRun && done) await syncAfter(file, values.sync)
    return
  }
  if (command === 'artifacts') {
    return artifacts(await planExperiment(file), {
      taskId: values.task,
      force: Boolean(values.force),
      dryRun: Boolean(values['dry-run']),
    })
  }
  if (command === 'compact') {
    const olderThan = Number(values['older-than'] ?? 0)
    if (!Number.isFinite(olderThan) || olderThan < 0) throw new Error('--older-than takes a number of days')
    return compact(await planExperiment(file), olderThan, Boolean(values['dry-run']))
  }
  if (command === 'report') {
    await autoCompact(await planExperiment(file))
    return report(file)
  }

  const ids = (raw: string | undefined) =>
    raw
      ?.split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  const plan = selectRuns(await planExperiment(file), { agents: ids(values.agent), tasks: ids(values.task) })
  if (values['dry-run']) {
    const items = await readItems(plan)
    for (const item of experimentItems(plan, items)) {
      // As runExperiment does: --regrade grades finished runs again, compacted ones can't be
      const regrade = item.state === 'done' && values.regrade && !item.run?.compacted_at
      console.log(
        `${(regrade ? 'grade' : item.state).padEnd(8)} ${label(item.planned)}${item.run?.compacted_at ? '  (compacted)' : ''}`,
      )
    }
    const compacted = items.filter((i) => i.run?.compacted_at)
    const staleChecks = compacted.filter((i) => i.run?.check_hash !== i.planned.task.checkHash).length
    if (compacted.length) {
      console.log(
        `\n${compacted.length} runs are compacted${values.regrade ? ': --regrade skips them' : ''}${staleChecks ? `; ${staleChecks} of them keep the verdict of an older check` : ''}`,
      )
    }
    const days = keepDays()
    const due = days > 0 ? await compactCandidates(plan, days) : []
    if (due.length)
      console.log(
        `${due.length} runs are older than ${days} days: run compacts them when it is done (keeps their digest)`,
      )
    if (maxRepeats(plan.experiment) > plan.experiment.repeats) printOutlook(plan, items)
    return
  }
  const interrupt = new AbortController()
  process.once('SIGINT', () => {
    console.log('\nstopping ...')
    interrupt.abort()
  })
  // Started by RepoDeck, which was killed: stop too, rather than spend quota for nobody
  const parent = process.ppid
  setInterval(() => {
    if (process.ppid !== parent && !interrupt.signal.aborted) {
      console.log('the parent process is gone: stopping ...')
      interrupt.abort()
    }
  }, 2000).unref()
  await runExperiment(plan, {
    regrade: values.regrade,
    signal: interrupt.signal,
    onStart: (planned, state) => console.log(`${label(planned)}${state === 'grade' ? '  (grading)' : ''}`),
    onDone: (_planned, run) => printRun(run),
    onNote: (note) => console.log(note),
    onArtifacts: (_planned, outcome) => {
      for (const line of describeArtifacts(outcome)) console.log(line)
    },
    onRound: (decisions) => {
      const adding = decisions.filter((d) => d.add).length
      console.log(
        adding
          ? `\nadaptive round: one more repeat for ${adding} of ${decisions.length} tasks and agents`
          : '\nadaptive repeats: nothing more to add',
      )
      const config = adaptiveConfig(plan)
      for (const d of decisions.filter((d) => d.unclear)) console.log(`  ${describeDecision(d, config)}`)
    },
  })
  if (!interrupt.signal.aborted) await autoCompact(await planExperiment(file))
  await report(file)
  if (!interrupt.signal.aborted) await syncAfter(file, values.sync)
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
})
