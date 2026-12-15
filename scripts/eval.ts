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
import { type EvalMetricKey, formatMetric, median, runMetrics } from '../src/lib/eval-metrics'
import { parseArgs } from 'node:util'
import type { EvalRun } from '../src/lib/eval-schema'
import { type PlannedRun, planExperiment } from '../src/server/evals/plan'
import { readRun, runExperiment, runState } from '../src/server/evals/run'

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

async function report(file: string) {
  const plan = await planExperiment(file)
  const runs = await Promise.all(
    plan.runs.map(async (p) => {
      const run = await readRun(p.dir)
      return { p, run, state: runState(p, run) }
    }),
  )
  for (const task of new Set(plan.runs.map((r) => r.task.task.task_id))) {
    console.log(`\n${task}`)
    for (const { variant_id } of plan.experiment.variants) {
      for (const server of plan.experiment.servers) {
        const cell = runs.filter(
          ({ p }) => p.task.task.task_id === task && p.variantId === variant_id && p.server.id === server.id,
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
        console.log(`  ${variant_id.padEnd(16)} ${server.id.padEnd(12)} ${notes.filter(Boolean).join(', ')}`)
        const measured = done.filter((r) => r.status === 'passed').map((r) => runMetrics(r).values)
        if (measured.length) {
          const m = (key: EvalMetricKey) =>
            formatMetric(key, median(measured.flatMap((v) => (v[key] === null ? [] : [v[key] as number]))))
          console.log(
            `  ${''.padEnd(29)} median of passed: ${m('toolCalls')} calls (${m('failedCalls')} failed), ${m('outputTokens')} out, ${m('contextTokens')} context, ${m('toolOutputChars')} tool output, ${m('durationMs')}`,
          )
        }
      }
    }
  }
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
    for (const planned of plan.runs) {
      const state = runState(planned, await readRun(planned.dir))
      // As runExperiment does: --regrade grades finished runs again
      console.log(`${(state === 'done' && values.regrade ? 'grade' : state).padEnd(8)} ${label(planned)}`)
    }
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
  })
  await report(file)
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
})
