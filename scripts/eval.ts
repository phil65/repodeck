#!/usr/bin/env bun
/**
 * Evals for MCP servers (docs/evals.md).
 *
 *   bun run eval run <experiment.yaml> [--dry-run] [--regrade]
 *   bun run eval report <experiment.yaml>
 *
 * `run` does what is missing: finished runs stay, broken ones are done again, and runs whose check
 * changed are graded again without the agent.
 */
import { parseArgs } from 'node:util'
import { EVAL_METRICS, type EvalMetricKey, formatChange, formatMetric, median, metricCell, runMetrics } from '../src/lib/eval-metrics'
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
import { type EvalPlan, maxRepeats, type PlannedRun, planExperiment } from '../src/server/evals/plan'
import {
  adaptiveConfig,
  adaptiveSummary,
  experimentItems,
  readItems,
  type RunItem,
  runExperiment,
  verdictRun,
} from '../src/server/evals/run'

const USAGE = 'usage: eval run <experiment.yaml> [--dry-run] [--regrade] | eval report <experiment.yaml>'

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
  console.log(verdictLine('passes', `${b.passed}/${b.graded}`, `${m.passed}/${m.graded}`, formatVerdict(cellVerdict(mine, base, 'passes'))))
  for (const { key, short } of EVAL_METRICS) {
    const cell = metricCell(mine, base, key)
    if (tasks === 1) {
      const verdict = cellVerdict(mine, base, key)
      console.log(verdictLine(short, formatMetric(key, cell.baseline), formatMetric(key, cell.value), formatVerdict(verdict)))
    } else {
      const counts = formatCounts(countVerdicts(taskVerdicts(mine, base, key).values()))
      const change = cell.change === null ? '' : ` (${formatChange(cell.change)})`
      console.log(verdictLine(short, formatMetric(key, cell.baseline), `${formatMetric(key, cell.value)}${change}`, `tasks: ${counts}`))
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
          known.length ? `$${known.reduce((a, b) => a + b, 0).toFixed(2)}${known.length < done.length ? ' or more' : ''}` : '',
        ]
        console.log(`  ${variant_id.padEnd(16)} ${server.padEnd(12)} ${notes.filter(Boolean).join(', ')}`)
        const measured = done.filter((r) => r.status === 'passed').map((r) => runMetrics(r).values)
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
    console.log('\nAll tasks (pass rate pooled; metrics: sum of task medians over tasks passed on both sides, verdicts per task)')
    for (const { variant_id } of plan.experiment.variants) {
      for (const server of servers.slice(1)) {
        console.log(`  ${variant_id} ${server} against ${baseline}:`)
        printComparison(of(null, variant_id, server), of(null, variant_id, baseline), tasks.length)
      }
    }
  }
  if (maxRepeats(plan.experiment) > plan.experiment.repeats) printOutlook(plan, all)
}

/** Adaptive repeats: where they stand (judged on all finished runs), and what comes next. */
function printOutlook(plan: EvalPlan, items: RunItem[]) {
  const { repeats, watch } = plan.experiment
  const servers = plan.experiment.servers
  console.log(`\nAdaptive repeats: ${repeats} to ${maxRepeats(plan.experiment)}, watching ${watch.join(', ')} against ${servers[0].id}`)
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

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { 'dry-run': { type: 'boolean' }, regrade: { type: 'boolean' } },
  })
  const [command, file] = positionals
  if (!file || (command !== 'run' && command !== 'report')) throw new Error(USAGE)
  if (command === 'report') return report(file)

  const plan = await planExperiment(file)
  if (values['dry-run']) {
    const items = await readItems(plan)
    for (const item of experimentItems(plan, items)) {
      // As runExperiment does: --regrade grades finished runs again
      console.log(`${(item.state === 'done' && values.regrade ? 'grade' : item.state).padEnd(8)} ${label(item.planned)}`)
    }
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
  await report(file)
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
})
