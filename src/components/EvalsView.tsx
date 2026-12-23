import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Download,
  FlaskConical,
  Loader2,
  Pencil,
  Play,
  RefreshCw,
  Scale,
  Plus,
  LayoutGrid,
  Square,
  Wrench,
  X,
  XCircle,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import {
  getEvalExperimentResultsFn,
  getEvalJobStatusFn,
  getEvalOverviewFn,
  getEvalRunDetailFn,
  listEvalExperimentsFn,
  startEvalJobFn,
  stopEvalJobFn,
} from '../functions/evals'
import { ExperimentEditor, TextsEditor } from './EvalEditors'
import { EvalOverview } from './EvalOverview'
import type {
  EvalAdaptiveState,
  EvalCellRunState,
  EvalExperimentRef,
  EvalExperimentResults,
  EvalJudgeState,
  EvalRunDetail,
  EvalRunJudgeScore,
  EvalRunJudgment,
  EvalRunSummary,
} from '../lib/eval-results-types'
import { formatJudgeScore, formatLevel, formatPointsTotal, levelsOf } from '../lib/eval-judge'
import type { EvalScaleCriterion, JudgePoints } from '../lib/eval-schema'
import {
  EVAL_METRICS,
  type EvalMetricKey,
  formatChange,
  digestMetrics,
  formatMetric,
  medianToolMix,
  metricCell,
} from '../lib/eval-metrics'
import { artifactCaption, artifactKind, formatBytes } from '../lib/eval-artifacts'
import type { EvalArtifact, EvalDigest, EvalDigestDelegation } from '../lib/eval-schema'
import { Exploration, FlowStatsLine } from './EvalExploration'
import {
  CLEAR_P,
  cellVerdict,
  countVerdicts,
  explainVerdict,
  formatVerdict,
  METRIC_TOLERANCE,
  PASS_TOLERANCE,
  SAME_P,
  taskVerdicts,
  type Verdict,
  type VerdictKey,
  type VerdictKind,
} from '../lib/eval-stats'
import { cn, formatRelativeTime } from '../lib/utils'

export interface EvalSelection {
  /** `repoKey::file`; none: the overview */
  experiment?: string
  /** `taskId::serverId::variantId::repeat` */
  run?: string
}

const SEP = '::'

const STATE_STYLE: Record<EvalCellRunState, { dot: string; label: string }> = {
  passed: { dot: 'bg-emerald-400', label: 'passed' },
  failed: { dot: 'bg-rose-400', label: 'failed' },
  error: { dot: 'bg-amber-400', label: 'broken (runner, agent or check)' },
  'to-grade': { dot: 'bg-sky-400', label: 'to grade again (check changed)' },
  outdated: { dot: 'bg-slate-500', label: 'of an older prompt, server or agent' },
  missing: { dot: 'border border-slate-600 bg-transparent', label: 'not run yet' },
}

function formatCost(usd: number | null, partial = false): string {
  if (usd === null) return 'cost unknown'
  return `$${usd < 0.1 ? usd.toFixed(3) : usd.toFixed(2)}${partial ? '+' : ''}`
}

function formatSeconds(ms: number | null): string {
  if (ms === null) return '–'
  const s = Math.round(ms / 1000)
  return s < 90 ? `${s} s` : `${Math.round(s / 60)} min`
}

/** What a cell of runs says: graded runs only, broken and missing ones next to it. */
function summarize(runs: EvalRunSummary[]) {
  const graded = runs.filter((r) => r.state === 'passed' || r.state === 'failed')
  const passed = graded.filter((r) => r.state === 'passed').length
  const costs = graded.flatMap((r) => (r.costUsd === null ? [] : [r.costUsd]))
  const times = graded.flatMap((r) => (r.durationMs === null ? [] : [r.durationMs]))
  return {
    passed,
    graded: graded.length,
    broken: runs.filter((r) => r.state === 'error').length,
    open: runs.filter((r) => r.state === 'missing' || r.state === 'to-grade' || r.state === 'outdated').length,
    cost: costs.length ? costs.reduce((a, b) => a + b, 0) : null,
    costPartial: costs.length < graded.length,
    avgMs: times.length ? times.reduce((a, b) => a + b, 0) / times.length : null,
  }
}

function rateTone(passed: number, graded: number): string {
  if (graded === 0) return 'text-slate-500'
  const rate = passed / graded
  if (rate === 1) return 'text-emerald-300'
  if (rate === 0) return 'text-rose-300'
  return 'text-amber-200'
}

function RunDot({ run, selected, onClick }: { run: EvalRunSummary; selected: boolean; onClick: () => void }) {
  const style = STATE_STYLE[run.state]
  const title = [
    `#${run.repeat}: ${style.label}`,
    run.checksTotal ? `${run.checksPassed}/${run.checksTotal} checks` : null,
    run.stopped && run.stopped !== 'done' ? `stopped: ${run.stopped}` : null,
    run.error ? run.error.split('\n')[0] : null,
    run.compacted ? 'compacted: digest only' : null,
    run.judge
      ? `judge ${formatJudgeScore(run.judge.score)}: #${run.judge.rank} of ${run.judge.of}${run.judge.points ? `, points ${formatPointsTotal(run.judge.points.total)}` : ''}`
      : null,
  ]
    .filter(Boolean)
    .join('\n')
  return (
    <button
      type="button"
      title={title}
      disabled={run.state === 'missing'}
      onClick={onClick}
      className={cn(
        'h-3 w-3 rounded-full transition',
        style.dot,
        run.state !== 'missing' && 'hover:scale-125',
        selected && 'ring-2 ring-white ring-offset-1 ring-offset-[#111622]',
      )}
    />
  )
}

/** What the matrix shows: pass rates, or one metric (median of the passed runs) against a baseline. */
export type EvalView = 'passes' | EvalMetricKey

const VERDICT_TONE: Record<VerdictKind, string> = {
  better: 'text-emerald-300',
  worse: 'text-rose-300',
  same: 'text-slate-300',
  unclear: 'text-slate-500',
}

/** A change is coloured only when the verdict says it is one: noise stays grey. */
function changeTone(verdict: Verdict | null): string {
  return verdict && (verdict.kind === 'better' || verdict.kind === 'worse')
    ? VERDICT_TONE[verdict.kind]
    : 'text-slate-400'
}

function VerdictTag({ verdict, verdictKey }: { verdict: Verdict; verdictKey: VerdictKey }) {
  return (
    <span className={cn('text-[10px]', VERDICT_TONE[verdict.kind])} title={explainVerdict(verdict, verdictKey)}>
      {formatVerdict(verdict)}
    </span>
  )
}

/** Over several tasks: how many tasks are better, worse, the same or unclear. */
function VerdictCounts({
  runs,
  baselineRuns,
  verdictKey,
}: {
  runs: EvalRunSummary[]
  baselineRuns: EvalRunSummary[]
  verdictKey: VerdictKey
}) {
  const verdicts = taskVerdicts(runs, baselineRuns, verdictKey)
  const counts = countVerdicts(verdicts.values())
  const title = [...verdicts].map(([task, v]) => `${task}: ${formatVerdict(v)}`).join('\n')
  return (
    <div className="font-mono text-[10px] text-slate-500" title={title}>
      tasks:{' '}
      {(['better', 'worse', 'same', 'unclear'] as const)
        .filter((k) => counts[k] > 0)
        .map((k, i) => (
          <span key={k} className={VERDICT_TONE[k]}>
            {i > 0 && <span className="text-slate-600"> · </span>}
            {counts[k]} {k}
          </span>
        ))}
      {verdicts.size === 0 && <span>nothing to compare</span>}
    </div>
  )
}

function MetricLine({
  runs,
  baselineRuns,
  metric,
  isBaseline,
  summary,
}: {
  runs: EvalRunSummary[]
  baselineRuns: EvalRunSummary[] | null
  metric: EvalMetricKey
  isBaseline: boolean
  /** Several tasks: verdicts are counted per task */
  summary: boolean
}) {
  const cell = metricCell(runs, isBaseline ? null : baselineRuns, metric)
  const compared = !isBaseline && baselineRuns
  const verdict = compared && !summary ? cellVerdict(runs, baselineRuns, metric) : null
  const mix = medianToolMix(runs)
  const title = [
    `Median of the passed runs${cell.tasks > 1 ? `, summed over ${cell.tasks} tasks` : ''}`,
    cell.baseline !== null ? `baseline: ${formatMetric(metric, cell.baseline)}` : null,
    mix.length ? `\nTool calls (median):\n${mix.map((t) => `${t.tool} ${t.calls}`).join('\n')}` : null,
  ]
    .filter(Boolean)
    .join('\n')
  return (
    <>
      <div className="flex flex-wrap items-baseline gap-x-2" title={title}>
        <span className="font-mono text-sm font-semibold text-slate-100">{formatMetric(metric, cell.value)}</span>
        {isBaseline && baselineRuns && <span className="text-[10px] text-slate-500">baseline</span>}
        {cell.change !== null && (
          <span className={cn('font-mono text-[11px]', changeTone(verdict))}>{formatChange(cell.change)}</span>
        )}
        {!isBaseline && baselineRuns && cell.value !== null && cell.baseline === null && (
          <span className="text-[10px] text-slate-500">no common passed task</span>
        )}
      </div>
      {verdict && <VerdictTag verdict={verdict} verdictKey={metric} />}
      {compared && summary && <VerdictCounts runs={runs} baselineRuns={baselineRuns} verdictKey={metric} />}
    </>
  )
}

function Cell({
  runs,
  selectedRun,
  onSelectRun,
  dots,
  view,
  baselineRuns,
  isBaseline,
  summary,
}: {
  runs: EvalRunSummary[]
  selectedRun?: string
  onSelectRun?: (r: EvalRunSummary) => void
  dots: boolean
  view: EvalView
  baselineRuns: EvalRunSummary[] | null
  isBaseline: boolean
  /** Several tasks */
  summary: boolean
}) {
  const s = summarize(runs)
  const compared = !isBaseline && baselineRuns
  return (
    <div className="space-y-1">
      {view === 'passes' ? (
        <>
          <div className="flex items-baseline gap-2">
            <span className={cn('font-mono text-sm font-semibold', rateTone(s.passed, s.graded))}>
              {s.graded ? `${s.passed}/${s.graded}` : '–'}
            </span>
            <span className="text-[10px] text-slate-500">passed{isBaseline && baselineRuns ? ' · baseline' : ''}</span>
          </div>
          {/* Over several tasks the pass rate is pooled, and counted per task below */}
          {compared && <VerdictTag verdict={cellVerdict(runs, baselineRuns, 'passes')} verdictKey="passes" />}
          {compared && summary && <VerdictCounts runs={runs} baselineRuns={baselineRuns} verdictKey="passes" />}
        </>
      ) : (
        <>
          <MetricLine runs={runs} baselineRuns={baselineRuns} metric={view} isBaseline={isBaseline} summary={summary} />
          <div className={cn('font-mono text-[10px]', rateTone(s.passed, s.graded))}>
            {s.graded ? `${s.passed}/${s.graded} passed` : 'none graded'}
          </div>
        </>
      )}
      {dots && (
        <div className="flex flex-wrap gap-1">
          {runs.map((r) => (
            <RunDot key={r.repeat} run={r} selected={selectedRun === runKey(r)} onClick={() => onSelectRun?.(r)} />
          ))}
        </div>
      )}
      <JudgeLine runs={runs} />
      <div className="space-x-2 font-mono text-[10px] text-slate-500">
        {s.broken > 0 && <span className="text-amber-300">{s.broken} broken</span>}
        {s.open > 0 && <span>{s.open} open</span>}
        {s.graded > 0 && <span>{formatCost(s.cost, s.costPartial)}</span>}
        {s.avgMs !== null && <span>⌀ {formatSeconds(s.avgMs)}</span>}
      </div>
    </div>
  )
}

/** The judge's mean score of a cell's judged runs, if any were judged. */
function JudgeLine({ runs }: { runs: EvalRunSummary[] }) {
  const judged = runs.flatMap((r) => (r.judge ? [{ run: r, judge: r.judge }] : []))
  if (judged.length === 0) return null
  const mean = judged.reduce((a, j) => a + j.judge.score, 0) / judged.length
  const totals = judged.flatMap((j) => (j.judge.points ? [j.judge.points.total] : []))
  const meanPoints = totals.length ? totals.reduce((a, b) => a + b, 0) / totals.length : null
  const title = [
    `Judge: mean of ${judged.length} judged runs. The score says how often a run beats a typical run of its task (50: typical), from the judge's rankings`,
    ...(meanPoints !== null
      ? [
          `Points: mean total of ${totals.length} runs on the task's fixed scale (0: lowest level on every criterion, 100: highest); comparable across experiments`,
        ]
      : []),
    ...judged.map(
      ({ run, judge }) =>
        `${run.taskId} #${run.repeat}: ${formatJudgeScore(judge.score)}, rank ${judge.rank} of ${judge.of}, ${judge.wins}/${judge.comparisons} wins${judge.points ? `; points ${formatPointsTotal(judge.points.total)} (${pointsLine(judge.points)})` : ''}`,
    ),
  ].join('\n')
  return (
    <div className="inline-flex items-center gap-1 font-mono text-[10px] text-violet-300" title={title}>
      <Scale className="h-3 w-3" /> judge {formatJudgeScore(mean)}
      {meanPoints !== null && <span className="text-fuchsia-300">· pts {formatPointsTotal(meanPoints)}</span>}
      <span className="text-slate-500">({judged.length})</span>
    </div>
  )
}

/** `mechanism 3.5, looks 4` */
function pointsLine(points: JudgePoints): string {
  return Object.entries(points.criteria)
    .map(([id, c]) => `${id} ${formatLevel(c.mean)}`)
    .join(', ')
}

/** The defined level nearest to a mean level, and its description. */
function nearestLevel(criterion: EvalScaleCriterion, mean: number): { level: number; text: string } {
  const level = levelsOf(criterion).reduce((best, l) => (Math.abs(l - mean) < Math.abs(best - mean) ? l : best))
  return { level, text: criterion.levels[String(level)] ?? '' }
}

/** A criterion's whole scale, the level nearest to `mean` marked: a tooltip. */
function scaleTitle(criterion: EvalScaleCriterion, mean: number): string {
  const near = nearestLevel(criterion, mean).level
  return [
    `${criterion.label}: ${formatLevel(mean)}`,
    ...Object.entries(criterion.levels).map(
      ([level, text]) => `${Number(level) === near ? '>' : ' '} ${level}: ${text}`,
    ),
  ].join('\n')
}

function runKey(r: Pick<EvalRunSummary, 'taskId' | 'serverId' | 'variantId' | 'repeat'>): string {
  return [r.taskId, r.serverId, r.variantId, r.repeat].join(SEP)
}

function Matrix({
  results,
  taskId,
  selectedRun,
  onSelectRun,
  onEditTexts,
  view,
  baselineId,
}: {
  results: EvalExperimentResults
  /** One task, or all tasks summed up */
  taskId: string | null
  selectedRun?: string
  onSelectRun: (r: EvalRunSummary) => void
  onEditTexts?: (serverId: string) => void
  view: EvalView
  baselineId: string | null
}) {
  const runs = taskId ? results.runs.filter((r) => r.taskId === taskId) : results.runs
  const cellRuns = (variantId: string, serverId: string) =>
    runs.filter((r) => r.variantId === variantId && r.serverId === serverId)
  return (
    <div className="overflow-x-auto">
      <table className="w-full border-separate border-spacing-0 text-left text-xs">
        <thead>
          <tr>
            <th className="w-56 px-3 py-2 text-[10px] font-semibold uppercase tracking-wide text-slate-500">
              Agents ↓ · servers →
            </th>
            {results.servers.map((s, i) => {
              const prev = results.servers[i - 1]
              const textsChanged =
                prev &&
                s.toolsHashes.length > 0 &&
                prev.toolsHashes.length > 0 &&
                s.toolsHashes[0] !== prev.toolsHashes[0]
              return (
                <th key={s.id} className="px-3 py-2 align-bottom">
                  <div className="font-mono text-xs font-semibold text-slate-200">{s.id}</div>
                  <div className="flex flex-wrap gap-1 font-mono text-[10px] font-normal text-slate-500">
                    {s.version && s.version !== s.id && <span>v{s.version}</span>}
                    {s.tools.length > 0 && <span title={s.tools.join('\n')}>{s.tools.length} tools</span>}
                    {textsChanged && (
                      <span
                        className="text-sky-300"
                        title="Tool names, descriptions or schemas differ from the column before"
                      >
                        tools changed
                      </span>
                    )}
                    {s.overrides && onEditTexts && (
                      <button
                        type="button"
                        onClick={() => onEditTexts(s.id)}
                        className="inline-flex items-center gap-0.5 text-sky-300 hover:underline"
                        title={`Changed tool texts from evals/${s.overrides}`}
                      >
                        <Pencil className="h-2.5 w-2.5" /> texts
                      </button>
                    )}
                    {s.toolsHashes.length > 1 && (
                      <span
                        className="text-amber-300"
                        title="Runs under this id saw different tools: give every build its own id"
                      >
                        mixed builds
                      </span>
                    )}
                  </div>
                </th>
              )
            })}
          </tr>
        </thead>
        <tbody>
          {results.variants.map((v) => (
            <tr key={v.id}>
              <td className="border-t border-white/5 px-3 py-2 align-top">
                <div className="font-mono text-xs text-slate-200">{v.id}</div>
                <div className="truncate text-[10px] text-slate-500" title={v.label}>
                  {v.label}
                </div>
              </td>
              {results.servers.map((s) => (
                <td key={s.id} className="border-t border-white/5 px-3 py-2 align-top">
                  <Cell
                    runs={cellRuns(v.id, s.id)}
                    dots={taskId !== null}
                    selectedRun={selectedRun}
                    onSelectRun={onSelectRun}
                    view={view}
                    baselineRuns={baselineId ? cellRuns(v.id, baselineId) : null}
                    isBaseline={s.id === baselineId}
                    summary={taskId === null}
                  />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/** Tool input as JSON, with JSON that an agent sent as a string unpacked (`"recipe": "{...}"`). */
function prettyInput(json: string): string {
  try {
    const unpack = (v: unknown): unknown => {
      if (typeof v === 'string' && /^\s*[[{]/.test(v)) {
        try {
          return unpack(JSON.parse(v))
        } catch {
          return v
        }
      }
      if (Array.isArray(v)) return v.map(unpack)
      if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, unpack(x)]))
      return v
    }
    return JSON.stringify(unpack(JSON.parse(json)), null, 2)
  } catch {
    return json
  }
}

function Folding({
  label,
  children,
  open: initial = false,
  tone,
}: {
  label: React.ReactNode
  children: React.ReactNode
  open?: boolean
  tone?: string
}) {
  const [open, setOpen] = useState(initial)
  return (
    <div>
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className={cn('inline-flex items-center gap-1 text-[11px] text-slate-400 hover:text-slate-200', tone)}
      >
        {open ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
        {label}
      </button>
      {open && <div className="mt-1">{children}</div>}
    </div>
  )
}

function Pre({ text }: { text: string }) {
  return (
    <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-md border border-white/5 bg-black/30 p-2 font-mono text-[11px] leading-relaxed text-slate-300">
      {text}
    </pre>
  )
}

/** Calls, failures and answer size by tool: which tool the agent leaned on, and which filled its context. */
function ToolUse({ digest }: { digest: EvalDigest }) {
  const { tools, values } = digestMetrics(digest)
  if (tools.length === 0) return null
  return (
    <div className="flex flex-wrap gap-1.5 font-mono text-[10px]">
      {tools.map((t) => (
        <span
          key={t.tool}
          className="rounded border border-white/8 bg-white/[0.03] px-1.5 py-0.5 text-slate-300"
          title={`${t.outputChars.toLocaleString()} characters of answers`}
        >
          {t.tool} <span className="text-slate-100">{t.calls}</span>
          {t.failed > 0 && <span className="text-rose-300"> ({t.failed} failed)</span>}
          <span className="text-slate-500"> · {formatMetric('toolOutputChars', t.outputChars)}</span>
        </span>
      ))}
      <span className="px-1 py-0.5 text-slate-500">
        all answers {formatMetric('toolOutputChars', values.toolOutputChars)}
      </span>
    </div>
  )
}

/** The subagents of a run with delegation: each brief and final message, from the digest. */
function Subagents({ delegation }: { delegation: EvalDigestDelegation }) {
  return (
    <section className="space-y-2">
      <h3 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
        Subagents: {delegation.count}
        <span className="ml-2 normal-case text-slate-600">
          at most {delegation.max_parallel} at once · {formatSeconds(delegation.sub_duration_ms)} together ·{' '}
          {delegation.brief_chars.toLocaleString()} characters of briefs
        </span>
      </h3>
      {delegation.delegates.map((d) => (
        <div key={d.id} className="space-y-1 rounded-lg border border-white/8 bg-[#111622] px-3 py-2">
          <div className="flex flex-wrap items-center gap-2 font-mono text-[11px]">
            <span className="text-slate-200">{d.id}</span>
            {d.label && <span className="text-slate-400">{d.label}</span>}
            <span className={d.status === 'done' ? 'text-emerald-400' : 'text-amber-300'}>
              {d.status}
              {d.status === 'stopped' && d.stopped ? `: ${d.stopped}` : ''}
            </span>
            <span className="text-slate-500">
              {d.tool_calls} calls{d.failed_calls > 0 ? ` (${d.failed_calls} failed)` : ''} ·{' '}
              {formatSeconds(d.duration_ms)} · {formatCost(d.cost_usd)}
            </span>
          </div>
          <Folding label={`brief (${d.brief_chars.toLocaleString()} characters)`}>
            <Pre text={d.brief} />
          </Folding>
          <Folding label="final message">
            <Pre text={d.final_text || '(none)'} />
          </Folding>
        </div>
      ))}
    </section>
  )
}

/** A compacted run's conversation: the flow of its calls, without inputs and outputs. */
function DigestFlow({ digest, prompts }: { digest: EvalDigest; prompts: string[] }) {
  return (
    <>
      {prompts.map((prompt, turn) => {
        const steps = digest.steps.filter((s) => s.turn === turn)
        return (
          <section key={turn} className="space-y-2">
            <h3 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
              {prompts.length > 1 ? `Request ${turn + 1} of ${prompts.length}` : 'Request'}
              <span className="ml-2 normal-case text-slate-600">compacted: calls without their inputs and outputs</span>
            </h3>
            <div className="rounded-lg border border-sky-500/20 bg-sky-500/5 p-3 text-xs leading-relaxed whitespace-pre-wrap text-slate-200">
              {prompt}
            </div>
            {turn >= digest.turns && <div className="text-xs text-slate-500">Not reached.</div>}
            {steps.length > 0 && (
              <ol className="space-y-0.5 rounded-lg border border-white/8 bg-[#111622] px-3 py-2 font-mono text-[11px]">
                {steps.map((s, i) => (
                  <li key={i} className="flex gap-2">
                    {s.delegate && <span className="shrink-0 text-slate-500">{s.delegate}</span>}
                    <span className="shrink-0 text-slate-200">{s.tool}</span>
                    <span className={cn('shrink-0 text-[10px]', s.ok ? 'text-emerald-400' : 'text-rose-300')}>
                      {s.ok ? 'ok' : 'failed'}
                    </span>
                    <span
                      className="min-w-0 truncate text-slate-500"
                      title={[s.summary, s.error].filter(Boolean).join('\n')}
                    >
                      {s.ok ? s.summary : `${s.code ? `[${s.code}] ` : ''}${s.error ?? ''}`}
                    </span>
                    <span className="ml-auto shrink-0 text-[10px] text-slate-600">
                      {formatMetric('toolOutputChars', s.output_chars)}
                    </span>
                  </li>
                ))}
              </ol>
            )}
          </section>
        )
      })}
    </>
  )
}

/** Where the browser gets an artifact of a run: by the run's key and a name its digest lists. */
function artifactUrl(repoKey: string, file: string, d: EvalDigest, name: string): string {
  const params = new URLSearchParams({
    repoKey,
    file,
    taskId: d.task_id,
    serverId: d.server_id,
    variantId: d.variant_id,
    repeat: String(d.repeat),
    name,
  })
  return `/api/eval-artifact?${params}`
}

/** What a task's post_run made of the run: images and videos shown, other files as downloads. */
function Artifacts({ digest, url }: { digest: EvalDigest; url: (name: string) => string }) {
  const list = digest.artifacts ?? []
  if (list.length === 0 && !digest.artifacts_error) return null
  const shown = list.filter((a) => artifactKind(a.type) !== 'file')
  const files = list.filter((a) => artifactKind(a.type) === 'file')
  const caption = (a: EvalArtifact) => (
    <figcaption className="flex justify-between gap-2 px-1 pt-1 text-[11px] text-slate-400">
      <span>{artifactCaption(a.name)}</span>
      <span className="font-mono text-[10px] text-slate-600">{formatBytes(a.bytes)}</span>
    </figcaption>
  )
  return (
    <section className="space-y-2">
      <h3 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Artifacts</h3>
      {digest.artifacts_error && (
        <Folding label="post_run failed" tone="text-amber-300">
          <Pre text={digest.artifacts_error} />
        </Folding>
      )}
      <div className={cn('grid gap-2', shown.length > 1 && 'sm:grid-cols-2')}>
        {shown.map((a) => (
          <figure
            key={a.name}
            className="flex flex-col justify-between rounded-lg border border-white/8 bg-[#111622] p-2"
          >
            {artifactKind(a.type) === 'image' ? (
              <a href={url(a.name)} target="_blank" rel="noopener noreferrer" title={`${a.name}: open on its own`}>
                <img
                  src={url(a.name)}
                  alt={artifactCaption(a.name)}
                  loading="lazy"
                  className="mx-auto max-h-[28rem] rounded bg-black/30 object-contain"
                />
              </a>
            ) : (
              <video
                src={url(a.name)}
                controls
                preload="metadata"
                className="mx-auto max-h-[28rem] w-full rounded bg-black/30"
              />
            )}
            {caption(a)}
          </figure>
        ))}
      </div>
      {files.length > 0 && (
        <ul className="flex flex-wrap gap-2">
          {files.map((a) => (
            <li key={a.name}>
              <a
                href={url(a.name)}
                download={a.name}
                className="inline-flex items-center gap-1.5 rounded border border-white/10 px-2 py-1 font-mono text-[11px] text-slate-300 hover:bg-white/5"
              >
                <Download className="h-3 w-3" /> {a.name} <span className="text-slate-600">{formatBytes(a.bytes)}</span>
              </a>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

const ORDINAL = ['1st', '2nd', '3rd']
const ordinal = (n: number) => ORDINAL[n - 1] ?? `${n}th`

/** The judge on a run: its score in the task, and each batch it was in with the judge's reason. */
function JudgeSection({
  score,
  scale,
  judgments,
  onSelectRun,
}: {
  score: EvalRunJudgeScore | null
  scale: EvalScaleCriterion[] | null
  judgments: EvalRunJudgment[]
  onSelectRun: (key: string) => void
}) {
  const criteria = scale ?? []
  if (judgments.length === 0) return null
  return (
    <section className="space-y-2">
      <h3 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
        Judge
        {score && (
          <span
            className="ml-2 normal-case text-violet-300"
            title="How often this run beats a typical run of the task (50: typical), fitted from all current batches of the task"
          >
            score {formatJudgeScore(score.score)} · rank {score.rank} of {score.of} · {score.wins}/{score.comparisons}{' '}
            wins
          </span>
        )}
        {score?.points && (
          <span
            className="ml-2 normal-case text-fuchsia-300"
            title="Points on the task's fixed scale: per criterion the mean level over the run's current batches; the total is their mean, each from 0 (lowest level) to 100 (highest). Comparable across experiments"
          >
            points {formatPointsTotal(score.points.total)}
          </span>
        )}
      </h3>
      {score?.points && criteria.length > 0 && (
        <div className="flex flex-wrap gap-1.5 font-mono text-[10px]">
          {criteria.map((c) => {
            const p = score.points!.criteria[c.id]
            if (!p) return null
            const [lo, hi] = [levelsOf(c)[0]!, levelsOf(c).at(-1)!]
            return (
              <span
                key={c.id}
                className="cursor-help rounded bg-fuchsia-500/10 px-1.5 py-0.5 text-fuchsia-200"
                title={scaleTitle(c, p.mean)}
              >
                {c.label} {formatLevel(p.mean)}
                <span className="text-slate-500">
                  {' '}
                  ({lo}-{hi}, n {p.n})
                </span>
              </span>
            )
          })}
        </div>
      )}
      <ul className="space-y-2">
        {judgments.map((j) => (
          <li
            key={j.batchId}
            className={cn(
              'rounded-lg border border-white/8 bg-[#111622] px-3 py-2 text-xs',
              j.state !== 'current' && 'opacity-60',
            )}
          >
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <span className="font-semibold text-slate-200">
                {j.place ? `${ordinal(j.place)} of ${j.ranking.length}` : 'failed'}
              </span>
              <span className="font-mono text-[10px] text-slate-500">as run-{j.letter}</span>
              <span className="flex flex-wrap gap-x-1.5 font-mono text-[10px]">
                {j.ranking.map((r) => (
                  <button
                    key={r.letter}
                    type="button"
                    onClick={() => r.letter !== j.letter && onSelectRun(r.key)}
                    className={cn(
                      r.letter === j.letter ? 'text-violet-300' : 'text-slate-400 hover:text-slate-200 hover:underline',
                    )}
                    title={r.letter === j.letter ? 'this run' : 'open this run'}
                  >
                    {r.place ? `${r.place}. ` : ''}
                    {r.letter} {r.key}
                  </button>
                ))}
              </span>
              {j.state !== 'current' && (
                <span
                  className="rounded bg-white/5 px-1.5 py-0.5 font-mono text-[10px] text-slate-400"
                  title={
                    j.state === 'stale'
                      ? 'Judged with another rubric, inputs or judge, or the run was done again: not counted'
                      : j.state === 'superseded'
                        ? 'Replaced by judge --force: not counted'
                        : 'The judge gave no valid answer: not counted'
                  }
                >
                  {j.state}
                </span>
              )}
              <span className="ml-auto font-mono text-[10px] text-slate-600" title={`${j.judge}, ${j.at}`}>
                {j.batchId} · {formatSeconds(j.durationMs)} · {formatCost(j.costUsd)}
              </span>
            </div>
            {j.points && j.state === 'current' && criteria.length > 0 && (
              <div className="mt-1 flex flex-wrap gap-x-2 font-mono text-[10px] text-fuchsia-200">
                {criteria.map((c) =>
                  j.points![c.id] === undefined ? null : (
                    <span
                      key={c.id}
                      className="cursor-help"
                      title={`${c.label} ${j.points![c.id]}: ${c.levels[String(j.points![c.id])] ?? ''}`}
                    >
                      {c.label} {j.points![c.id]}
                    </span>
                  ),
                )}
              </div>
            )}
            {/* Other batches may have used another scale: their points as given, without today's level texts */}
            {j.points && j.state !== 'current' && (
              <div className="mt-1 flex flex-wrap gap-x-2 font-mono text-[10px] text-slate-400">
                {Object.entries(j.points).map(([id, level]) => (
                  <span key={id}>
                    {id} {level}
                  </span>
                ))}
              </div>
            )}
            {j.reason && <p className="mt-1 leading-relaxed text-slate-300">{j.reason}</p>}
            {j.error && <p className="mt-1 text-amber-300">{j.error}</p>}
          </li>
        ))}
      </ul>
    </section>
  )
}

function RunPanel({
  detail,
  serverName,
  artifactUrl: url,
  onSelectRun,
  onClose,
}: {
  detail: EvalRunDetail
  serverName: string
  artifactUrl: (name: string) => string
  /** Opens another run of the task by its judge key (`<server>/<variant>/<repeat>`) */
  onSelectRun: (key: string) => void
  onClose: () => void
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
  const { digest: d, run, prompts } = detail
  // The full list when the run file is there, else what the digest kept: the failed ones
  const failed = run ? run.checks.filter((c) => !c.pass) : d.checks.failed
  const passed = run?.checks.filter((c) => c.pass) ?? []
  const shortName = (name: string) => name.replace(new RegExp(`^mcp__${serverName}__`), '')
  return (
    <aside className="fixed inset-y-0 right-0 z-40 flex w-full max-w-3xl flex-col border-l border-white/10 bg-[#0d1119] shadow-2xl">
      <header className="flex items-start justify-between gap-3 border-b border-white/8 px-5 py-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={cn(
                'h-2.5 w-2.5 rounded-full',
                STATE_STYLE[d.status === 'ungraded' ? 'to-grade' : d.status].dot,
              )}
            />
            <span className="font-mono text-sm font-semibold text-white">
              {d.task_id} · {d.server_id} · {d.variant_id} #{d.repeat}
            </span>
            <span className="text-xs text-slate-400">{d.status}</span>
            {d.stopped !== 'done' && (
              <span className="rounded bg-amber-500/15 px-1.5 py-0.5 font-mono text-[10px] text-amber-300">
                stopped: {d.stopped}
              </span>
            )}
            {!run && (
              <span
                className="rounded bg-white/5 px-1.5 py-0.5 font-mono text-[10px] text-slate-400"
                title={`Compacted${d.compacted_at ? ` ${d.compacted_at.slice(0, 10)}` : ''}: only the digest is left (no inputs, outputs, log or work folder); it can't be graded again`}
              >
                compacted
              </span>
            )}
          </div>
          <div className="flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-[10px] text-slate-500">
            <span>
              {d.agent.name ?? d.agent.type} {d.agent.version}
              {d.agent.model ? ` · ${d.agent.model}` : ''}
            </span>
            <span>
              {d.server.name} {d.server.version} · {d.server.tools.length} tools
            </span>
            <span>{formatSeconds(d.duration_ms)}</span>
            <span>{d.steps.length} tool calls</span>
            {d.usage && (
              <span>
                {d.usage.output_tokens.toLocaleString()} out /{' '}
                {(d.usage.input_tokens + d.usage.cached_read_tokens + d.usage.cached_write_tokens).toLocaleString()} in
                tokens
              </span>
            )}
            <span>{formatCost(d.cost_usd)}</span>
            <span title={d.started_at}>{formatRelativeTime(d.started_at)}</span>
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="rounded p-1 text-slate-400 hover:bg-white/5 hover:text-white"
        >
          <X className="h-4 w-4" />
        </button>
      </header>
      <div className="flex-1 space-y-5 overflow-y-auto px-5 py-4">
        <div className="space-y-1">
          <ToolUse digest={d} />
          <FlowStatsLine steps={d.steps} />
        </div>
        {d.error && (
          <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3">
            <div className="mb-1 flex items-center gap-1.5 text-xs font-semibold text-amber-200">
              <AlertTriangle className="h-3.5 w-3.5" /> Broken: says nothing about the server
            </div>
            <Pre text={run?.error ?? d.error} />
          </div>
        )}
        {d.checks.total > 0 && (
          <section className="space-y-2">
            <h3 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
              Checks: {d.checks.passed}/{d.checks.total} passed
            </h3>
            {failed.length > 0 && (
              <ul className="space-y-1">
                {failed.map((c) => (
                  <li key={c.name} className="flex gap-2 text-xs">
                    <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" />
                    <span className="text-slate-200">
                      {c.name}
                      {c.detail && <span className="text-slate-500">: {c.detail}</span>}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            {passed.length > 0 && (
              <Folding label={`${passed.length} passed`}>
                <ul className="space-y-0.5">
                  {passed.map((c) => (
                    <li key={c.name} className="flex gap-2 text-[11px] text-slate-400">
                      <CheckCircle2 className="mt-0.5 h-3 w-3 shrink-0 text-emerald-500" />
                      {c.name}
                    </li>
                  ))}
                </ul>
              </Folding>
            )}
          </section>
        )}
        <Artifacts digest={d} url={url} />
        {detail.judgeProblem && <p className="text-xs text-amber-300">Judge: {detail.judgeProblem}</p>}
        <JudgeSection
          score={detail.judgeScore}
          scale={detail.judgeScale}
          judgments={detail.judgments}
          onSelectRun={onSelectRun}
        />
        {d.delegation && <Subagents delegation={d.delegation} />}
        {d.steps.length > 0 && <Exploration steps={d.steps} />}
        {!run && <DigestFlow digest={d} prompts={prompts} />}
        {run &&
          prompts.map((prompt, turn) => {
            const answer = run.turns[turn]
            const calls = run.tool_calls.filter((c) => c.turn === turn)
            return (
              <section key={turn} className="space-y-2">
                <h3 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                  {prompts.length > 1 ? `Request ${turn + 1} of ${prompts.length}` : 'Request'}
                  {answer && answer.stopped !== 'done' && (
                    <span className="ml-2 normal-case text-amber-300">stopped: {answer.stopped}</span>
                  )}
                </h3>
                <div className="rounded-lg border border-sky-500/20 bg-sky-500/5 p-3 text-xs leading-relaxed whitespace-pre-wrap text-slate-200">
                  {prompt}
                </div>
                {!answer && <div className="text-xs text-slate-500">Not reached.</div>}
                {calls.map((c, i) => (
                  <div key={i} className="rounded-lg border border-white/8 bg-[#111622] px-3 py-2">
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <Wrench className="h-3 w-3 text-slate-500" />
                      <span className="font-mono text-slate-200">{shortName(c.name)}</span>
                      <span
                        className={cn(
                          'font-mono text-[10px]',
                          c.status === 'completed' ? 'text-emerald-400' : 'text-rose-300',
                        )}
                      >
                        {c.status}
                      </span>
                      {c.duration_ms !== undefined && (
                        <span className="font-mono text-[10px] text-slate-500">{formatSeconds(c.duration_ms)}</span>
                      )}
                    </div>
                    <div className="mt-1 space-y-1">
                      <Folding label="input">
                        <Pre text={prettyInput(c.input)} />
                      </Folding>
                      <Folding
                        label="output"
                        tone={c.status === 'completed' ? undefined : 'text-rose-300'}
                        open={c.status !== 'completed'}
                      >
                        <Pre text={c.output || '(empty)'} />
                      </Folding>
                    </div>
                  </div>
                ))}
                {answer?.answer && (
                  <div className="rounded-lg border border-white/8 p-3 text-xs leading-relaxed whitespace-pre-wrap text-slate-300">
                    {answer.answer}
                  </div>
                )}
              </section>
            )
          })}
      </div>
    </aside>
  )
}

/** Starts what is missing of an experiment, shows its progress, stops it. */
/** Adaptive repeats: what the next round adds and why. */
function AdaptiveNote({ adaptive }: { adaptive: EvalAdaptiveState }) {
  const parts = [
    adaptive.nextRuns ? `the next round adds ${adaptive.nextRuns} runs` : null,
    adaptive.waiting ? `${adaptive.waiting} unclear wait for open runs` : null,
    adaptive.atMax ? `${adaptive.atMax} still unclear at max_repeats` : null,
  ].filter(Boolean)
  return (
    <p className="mt-1 text-[10px] text-slate-500" title={adaptive.lines.join('\n')}>
      Adaptive repeats up to {adaptive.maxRepeats}, watching {adaptive.watch.join(', ')}:{' '}
      {adaptive.unclear === 0 ? 'every task and agent is settled' : parts.join(', ')}
    </p>
  )
}

/** The judge: who, how, and where its tasks stand. */
function JudgeNote({ judge }: { judge: EvalJudgeState }) {
  if (judge.problem) return <p className="mt-1 text-[10px] text-amber-300">Judge: {judge.problem}</p>
  const judged = judge.tasks.filter((t) => t.judged)
  const lines = judge.tasks.map((t) =>
    t.judged
      ? `${t.taskId}: ${t.runs} runs, ${t.batches} batches${t.stale ? `, ${t.stale} stale` : ''}${t.failed ? `, ${t.failed} failed` : ''}${t.pending ? `, ${t.pending} to judge` : ''}${t.skipped ? `, ${t.skipped} runs without the inputs` : ''}${t.scale ? `; points on ${t.scale.map((c) => c.label).join(', ')}` : ''}`
      : `${t.taskId}: no judge in task.yaml`,
  )
  const stale = judged.reduce((n, t) => n + t.stale, 0)
  return (
    <p className="mt-1 text-[10px] text-slate-500" title={lines.join('\n')}>
      <span className="text-violet-300">Judge</span> {judge.label}, batches of {judge.batchSize}, each run in{' '}
      {judge.rounds}: {judged.length} of {judge.tasks.length} tasks have a rubric
      {judge.pendingCalls ? `, ${judge.pendingCalls} calls to do` : ', all judged'}
      {stale ? `, ${stale} stale batches (not counted)` : ''}. Score: how often a run beats a typical run of its task
      (50: typical).
      {judged.some((t) => t.scale) ? " Points: on the task's fixed scale, 0-100, comparable across experiments." : ''}
    </p>
  )
}

function JobControls({
  repoKey,
  file,
  runs,
  adaptive,
  judge,
  command,
  judgeCommand,
}: {
  repoKey: string
  file: string
  runs: EvalRunSummary[]
  adaptive: EvalAdaptiveState | null
  judge: EvalJudgeState | null
  command: string
  judgeCommand: string
}) {
  const queryClient = useQueryClient()
  const [confirming, setConfirming] = useState<'run' | 'judge' | null>(null)
  const [showOutput, setShowOutput] = useState(false)
  const status = useQuery({
    queryKey: ['eval-job', repoKey, file],
    queryFn: () => getEvalJobStatusFn({ data: { repoKey, file } }),
    refetchInterval: (q) => (q.state.data?.running ? 3000 : false),
  })
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['eval-job', repoKey, file] })
    void queryClient.invalidateQueries({ queryKey: ['eval-results'] })
  }
  const start = useMutation({
    mutationFn: (what: 'run' | 'judge') => startEvalJobFn({ data: { repoKey, file, command: what } }),
    onSuccess: refresh,
  })
  const stop = useMutation({ mutationFn: () => stopEvalJobFn({ data: { repoKey, file } }), onSuccess: refresh })
  const running = status.data?.running ?? false
  const todo = runs.filter((r) => r.state === 'missing' || r.state === 'error').length
  const toGrade = runs.filter((r) => r.state === 'to-grade').length
  // Only with nothing open: missing and broken runs, then grading, come first
  const adaptiveRuns = todo === 0 && toGrade === 0 ? (adaptive?.nextRuns ?? 0) : 0
  const quota = todo + adaptiveRuns
  const outdated = runs.filter((r) => r.state === 'outdated').length
  const last = status.data?.output.at(-1)

  // Each line is a run started or finished, and the end of the job too: the table follows
  const lines = status.data?.lines ?? 0
  useEffect(() => {
    if (lines > 0) void queryClient.invalidateQueries({ queryKey: ['eval-results'] })
  }, [lines, running, queryClient])

  return (
    <div className="relative flex items-center gap-2">
      {running ? (
        <>
          <span
            className="inline-flex max-w-72 items-center gap-1.5 truncate font-mono text-[10px] text-sky-300"
            title={last}
          >
            <Loader2 className="h-3 w-3 shrink-0 animate-spin" /> {status.data?.command === 'judge' ? 'judging: ' : ''}
            {last ?? 'starting'}
          </span>
          <button
            type="button"
            onClick={() => stop.mutate()}
            className="inline-flex items-center gap-1 rounded-md border border-rose-500/30 px-2 py-1 text-[11px] text-rose-200 hover:bg-rose-500/10"
          >
            <Square className="h-3 w-3" /> Stop
          </button>
        </>
      ) : outdated > 0 ? (
        <span className="max-w-80 text-[10px] text-amber-300">
          {outdated} runs are of an older prompt, server or agent: give the experiment a new id, or move its results
          away
        </span>
      ) : confirming === 'judge' && judge ? (
        <span className="inline-flex items-center gap-2 rounded-md border border-violet-500/30 bg-violet-500/10 px-2 py-1 text-[11px] text-violet-100">
          {judge.pendingCalls} judge calls ({judge.label}) on your model quota?
          <button
            type="button"
            disabled={start.isPending}
            className="font-semibold hover:underline"
            onClick={() => start.mutate('judge', { onSettled: () => setConfirming(null) })}
          >
            Judge
          </button>
          <button type="button" className="text-slate-400 hover:underline" onClick={() => setConfirming(null)}>
            No
          </button>
        </span>
      ) : confirming === 'run' ? (
        <span className="inline-flex items-center gap-2 rounded-md border border-sky-500/30 bg-sky-500/10 px-2 py-1 text-[11px] text-sky-100">
          {quota} runs{adaptive ? `, more while verdicts are unclear (up to ${adaptive.maxRepeats} repeats)` : ''} on
          your model quota{toGrade ? `, ${toGrade} to grade` : ''}?
          <button
            type="button"
            disabled={start.isPending}
            className="font-semibold hover:underline"
            onClick={() => start.mutate('run', { onSettled: () => setConfirming(null) })}
          >
            Start
          </button>
          <button type="button" className="text-slate-400 hover:underline" onClick={() => setConfirming(null)}>
            No
          </button>
        </span>
      ) : (
        <>
          <button
            type="button"
            disabled={quota + toGrade === 0 || start.isPending}
            title={`Same as ${command} in RepoDeck`}
            onClick={() => (quota > 0 ? setConfirming('run') : start.mutate('run'))}
            className="inline-flex items-center gap-1.5 rounded-md bg-sky-600 px-2 py-1 text-[11px] font-medium text-white hover:bg-sky-500 disabled:bg-white/5 disabled:text-slate-500"
          >
            <Play className="h-3 w-3" />{' '}
            {todo
              ? `Run ${todo} missing`
              : adaptiveRuns
                ? `Run ${adaptiveRuns} more (adaptive)`
                : toGrade
                  ? `Grade ${toGrade}`
                  : 'All done'}
          </button>
          {judge && (
            <button
              type="button"
              disabled={judge.pendingCalls === 0 || start.isPending}
              title={`Same as ${judgeCommand} in RepoDeck: ${judge.label} ranks graded runs of each task, ${judge.batchSize} at a time, each run in ${judge.rounds} batches`}
              onClick={() => setConfirming('judge')}
              className="inline-flex items-center gap-1.5 rounded-md bg-violet-600 px-2 py-1 text-[11px] font-medium text-white hover:bg-violet-500 disabled:bg-white/5 disabled:text-slate-500"
            >
              <Scale className="h-3 w-3" /> {judge.pendingCalls ? `Judge: ${judge.pendingCalls} calls` : 'Judged'}
            </button>
          )}
        </>
      )}
      {(status.data?.output.length ?? 0) > 0 && (
        <button
          type="button"
          onClick={() => setShowOutput(!showOutput)}
          className="text-[10px] text-slate-500 hover:text-slate-300"
        >
          {showOutput ? 'hide log' : running ? 'log' : `last run: exit ${status.data?.exitCode}`}
        </button>
      )}
      {start.error && <span className="text-[10px] text-rose-300">{start.error.message}</span>}
      {showOutput && status.data && (
        <pre className="absolute right-0 top-full z-20 mt-2 max-h-80 w-[36rem] overflow-auto whitespace-pre-wrap rounded-lg border border-white/10 bg-[#0b0e14] p-3 font-mono text-[10px] text-slate-300 shadow-xl">
          {status.data.output.join('\n')}
        </pre>
      )}
    </div>
  )
}

function ExperimentList({
  experiments,
  selected,
  onSelect,
}: {
  experiments: EvalExperimentRef[]
  /** none: the overview */
  selected?: string
  onSelect: (key: string | undefined) => void
}) {
  const byRepo = useMemo(() => {
    const map = new Map<string, EvalExperimentRef[]>()
    for (const e of experiments) map.set(e.repoKey, [...(map.get(e.repoKey) ?? []), e])
    return [...map.entries()].sort(([a], [b]) => a.localeCompare(b))
  }, [experiments])
  return (
    <nav className="space-y-3">
      <button
        type="button"
        onClick={() => onSelect(undefined)}
        className={cn(
          'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition',
          selected === undefined ? 'bg-sky-500/15 text-sky-200' : 'text-slate-300 hover:bg-white/5',
        )}
      >
        <LayoutGrid className="h-3 w-3 shrink-0 text-slate-500" /> Overview
      </button>
      {byRepo.map(([repo, list]) => (
        <div key={repo}>
          <div className="px-2 pb-1 font-mono text-[10px] uppercase tracking-wide text-slate-500">{repo}</div>
          {list.map((e) => {
            const key = [e.repoKey, e.file].join(SEP)
            return (
              <button
                key={key}
                type="button"
                onClick={() => onSelect(key)}
                title={[
                  e.problem ?? e.description ?? e.file,
                  e.syncedAt ? `synced ${new Date(e.syncedAt).toLocaleString()}` : null,
                ]
                  .filter(Boolean)
                  .join('\n')}
                className={cn(
                  'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition',
                  selected === key ? 'bg-sky-500/15 text-sky-200' : 'text-slate-300 hover:bg-white/5',
                )}
              >
                {e.problem ? (
                  <AlertTriangle className="h-3 w-3 shrink-0 text-amber-400" />
                ) : (
                  <FlaskConical className="h-3 w-3 shrink-0 text-slate-500" />
                )}
                <span className="truncate font-mono">{e.experimentId}</span>
                {e.syncedAt && (
                  <span className="ml-auto shrink-0 font-mono text-[9px] text-slate-600">
                    {formatRelativeTime(e.syncedAt)}
                  </span>
                )}
              </button>
            )
          })}
        </div>
      ))}
    </nav>
  )
}

export function EvalsView({
  selection,
  isServerMirror,
  onChange,
}: {
  selection: EvalSelection
  isServerMirror: boolean
  onChange: (next: EvalSelection) => void
}) {
  const queryClient = useQueryClient()
  const [editor, setEditor] = useState<{ repoKey: string | null; file: string | null } | null>(null)
  const [texts, setTexts] = useState<{ repoKey: string; file: string; serverId: string } | null>(null)
  const [view, setView] = useState<EvalView>('passes')
  const [baselinePick, setBaselinePick] = useState<string | null>(null)
  const listQuery = useQuery({
    queryKey: ['eval-experiments'],
    queryFn: () => listEvalExperimentsFn(),
    staleTime: 30_000,
  })
  const experiments = listQuery.data ?? []
  // None picked (or one that is gone): the overview
  const current = selection.experiment
    ? experiments.find((e) => [e.repoKey, e.file].join(SEP) === selection.experiment)
    : undefined
  const currentKey = current ? [current.repoKey, current.file].join(SEP) : undefined
  const overviewQuery = useQuery({
    queryKey: ['eval-overview'],
    queryFn: () => getEvalOverviewFn(),
    enabled: !current && experiments.length > 0,
    staleTime: 30_000,
    refetchInterval: 60_000,
  })

  const resultsQuery = useQuery({
    queryKey: ['eval-results', currentKey],
    queryFn: () => getEvalExperimentResultsFn({ data: { repoKey: current!.repoKey, file: current!.file } }),
    enabled: Boolean(current && !current.problem),
    // Picks up a running experiment's new runs
    refetchInterval: 15_000,
  })
  const results = resultsQuery.data
  // The first server unless another is picked; none with a single server
  const baselineId =
    results && results.servers.length > 1
      ? (results.servers.find((s) => s.id === baselinePick)?.id ?? results.servers[0].id)
      : null

  const [taskId, serverId, variantId, repeat] = selection.run?.split(SEP) ?? []
  const runQuery = useQuery({
    queryKey: ['eval-run', currentKey, selection.run],
    queryFn: () =>
      getEvalRunDetailFn({
        data: { repoKey: current!.repoKey, file: current!.file, taskId, serverId, variantId, repeat: Number(repeat) },
      }),
    enabled: Boolean(current && selection.run),
  })

  const command = current ? `bun run eval run ${current.file}` : ''
  return (
    <div className="grid gap-4 lg:grid-cols-[220px_1fr]">
      <aside className="rounded-xl border border-white/8 bg-[#111622] p-2">
        {isServerMirror ? (
          <p className="mb-2 px-2 py-1 text-[10px] leading-relaxed text-slate-500">
            Read-only: results synced from a laptop (<code>bun run eval sync</code>). Runs start there.
          </p>
        ) : (
          <button
            type="button"
            onClick={() => setEditor({ repoKey: null, file: null })}
            className="mb-2 flex w-full items-center gap-1.5 rounded-md border border-dashed border-white/10 px-2 py-1.5 text-xs text-slate-400 hover:border-sky-500/40 hover:text-sky-200"
          >
            <Plus className="h-3 w-3" /> New experiment
          </button>
        )}
        {listQuery.isLoading ? (
          <div className="flex items-center gap-2 p-2 text-xs text-slate-500">
            <Loader2 className="h-3 w-3 animate-spin" /> Looking for evals/…
          </div>
        ) : experiments.length === 0 ? (
          isServerMirror ? (
            <p className="p-2 text-xs leading-relaxed text-slate-500">
              Nothing synced yet. On the machine with the results: <code>bun run eval sync</code> (docs/evals.md,
              "Remote").
            </p>
          ) : (
            <p className="p-2 text-xs leading-relaxed text-slate-500">
              No experiments yet. An experiment is a YAML file in a repo's <code>evals/</code> folder; see RepoDeck's{' '}
              <code>docs/evals.md</code>.
            </p>
          )
        ) : (
          <ExperimentList
            experiments={experiments}
            selected={currentKey}
            onSelect={(key) => onChange({ experiment: key })}
          />
        )}
      </aside>

      <main className="min-w-0 space-y-4">
        {!current && overviewQuery.data && (
          <EvalOverview
            entries={overviewQuery.data}
            isServerMirror={isServerMirror}
            onOpen={(key) => onChange({ experiment: key })}
          />
        )}
        {!current && overviewQuery.isLoading && (
          <div className="flex items-center gap-2 p-2 text-xs text-slate-500">
            <Loader2 className="h-3 w-3 animate-spin" /> Summing up the experiments…
          </div>
        )}
        {!current && overviewQuery.error && (
          <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-4 text-xs text-rose-200">
            {overviewQuery.error.message}
          </div>
        )}
        {current?.problem && (
          <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-4 text-xs text-amber-100">
            <div className="mb-1 font-semibold">{current.file} can't be read</div>
            <Pre text={current.problem} />
          </div>
        )}
        {resultsQuery.error && (
          <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-4 text-xs text-rose-200">
            {resultsQuery.error.message}
          </div>
        )}
        {current && results && (
          <>
            <header className="rounded-xl border border-white/8 bg-[#111622] px-4 py-3">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <div>
                  <h2 className="font-mono text-base font-semibold text-white">{results.experimentId}</h2>
                  <p className="text-xs text-slate-400">
                    {results.description ??
                      `${results.serverName}: ${results.tasks.length} tasks × ${results.servers.length} servers × ${results.variants.length} agents × ${results.adaptive ? `${results.repeats}–${results.adaptive.maxRepeats}` : results.repeats}`}
                  </p>
                </div>
                {isServerMirror ? (
                  <span
                    className="inline-flex items-center gap-1 font-mono text-[10px] text-sky-300"
                    title={`Read-only copy, sent with bun run eval sync ${results.ref.syncedAt ? new Date(results.ref.syncedAt).toLocaleString() : ''}`}
                  >
                    <RefreshCw className="h-3 w-3" /> synced {formatRelativeTime(results.ref.syncedAt)}
                  </span>
                ) : (
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setEditor({ repoKey: current!.repoKey, file: current!.file })}
                      className="inline-flex items-center gap-1.5 rounded-md border border-white/10 px-2 py-1 text-[11px] text-slate-300 hover:bg-white/5"
                    >
                      <Pencil className="h-3 w-3" /> Edit
                    </button>
                    <JobControls
                      key={currentKey}
                      repoKey={current!.repoKey}
                      file={current!.file}
                      runs={results.runs}
                      adaptive={results.adaptive}
                      judge={results.judge}
                      command={command}
                      judgeCommand={current ? `bun run eval judge ${current.file}` : ''}
                    />
                  </div>
                )}
              </div>
              <div className="mt-3 flex flex-wrap items-center gap-1.5 text-[11px]">
                <span className="mr-1 text-[10px] uppercase tracking-wide text-slate-500">Show</span>
                {(
                  [{ key: 'passes', label: 'Passes', hint: 'Passed runs of the graded ones' }, ...EVAL_METRICS] as const
                ).map((m) => (
                  <button
                    key={m.key}
                    type="button"
                    title={m.hint}
                    onClick={() => setView(m.key)}
                    className={cn(
                      'rounded-md border px-2 py-0.5',
                      view === m.key
                        ? 'border-sky-500/50 bg-sky-500/15 text-sky-100'
                        : 'border-white/10 text-slate-400 hover:bg-white/5 hover:text-slate-200',
                    )}
                  >
                    {m.label}
                  </button>
                ))}
                {baselineId && (
                  <label className="ml-2 inline-flex items-center gap-1.5 text-[10px] text-slate-500">
                    compared with
                    <select
                      value={baselineId}
                      onChange={(e) => setBaselinePick(e.target.value)}
                      className="rounded border border-white/10 bg-[#0d1119] px-1.5 py-0.5 font-mono text-[11px] text-slate-200"
                    >
                      {results.servers.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.id}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
              </div>
              {view !== 'passes' && (
                <p className="mt-1 text-[10px] text-slate-500">
                  Median of the passed runs; over all tasks the sum of the task medians, counting only tasks with a
                  passed run on both sides. Lower is better.
                </p>
              )}
              {baselineId && (
                <p className="mt-1 text-[10px] text-slate-500">
                  Verdicts against {baselineId}: better or worse with P ≥ {CLEAR_P}, same when the change stays within{' '}
                  {view === 'passes' ? `±${PASS_TOLERANCE * 100} points` : `±${METRIC_TOLERANCE * 100} %`} with P ≥{' '}
                  {SAME_P}, else unclear (hover for the numbers; docs/evals.md).
                </p>
              )}
              {results.adaptive && <AdaptiveNote adaptive={results.adaptive} />}
              {results.judge && <JudgeNote judge={results.judge} />}
              <div className="mt-2 flex flex-wrap gap-3 text-[10px] text-slate-500">
                {Object.entries(STATE_STYLE).map(([state, style]) => (
                  <span key={state} className="inline-flex items-center gap-1">
                    <span className={cn('h-2 w-2 rounded-full', style.dot)} /> {style.label}
                  </span>
                ))}
              </div>
            </header>

            {results.tasks.length > 1 && (
              <section className="rounded-xl border border-white/8 bg-[#111622]">
                <h3 className="border-b border-white/5 px-4 py-2 text-xs font-semibold text-slate-300">All tasks</h3>
                <Matrix results={results} taskId={null} onSelectRun={() => {}} view={view} baselineId={baselineId} />
              </section>
            )}

            {results.tasks.map((t) => (
              <section key={t.id} className="rounded-xl border border-white/8 bg-[#111622]">
                <h3 className="flex flex-wrap items-baseline gap-2 border-b border-white/5 px-4 py-2">
                  <span className="font-mono text-xs font-semibold text-slate-200">{t.id}</span>
                  <span className="text-[11px] text-slate-500">{t.description}</span>
                  {t.turns > 1 && (
                    <span className="inline-flex items-center gap-1 text-[10px] text-slate-500">
                      <Clock className="h-3 w-3" /> {t.turns} requests
                    </span>
                  )}
                </h3>
                <Matrix
                  results={results}
                  taskId={t.id}
                  selectedRun={selection.run}
                  onSelectRun={(r) => onChange({ experiment: currentKey, run: runKey(r) })}
                  onEditTexts={
                    isServerMirror
                      ? undefined
                      : (serverId) => setTexts({ repoKey: current!.repoKey, file: current!.file, serverId })
                  }
                  view={view}
                  baselineId={baselineId}
                />
              </section>
            ))}
          </>
        )}
      </main>

      {editor && (
        <ExperimentEditor
          repoKey={editor.repoKey}
          file={editor.file}
          onClose={() => setEditor(null)}
          onSaved={(repoKey, file) => {
            setEditor(null)
            void queryClient.invalidateQueries({ queryKey: ['eval-experiments'] })
            void queryClient.invalidateQueries({ queryKey: ['eval-results'] })
            void queryClient.invalidateQueries({ queryKey: ['eval-overview'] })
            onChange({ experiment: [repoKey, file].join(SEP) })
          }}
        />
      )}
      {texts && <TextsEditor {...texts} onClose={() => setTexts(null)} />}
      {selection.run && runQuery.data && results && current && (
        <RunPanel
          key={selection.run}
          detail={runQuery.data}
          serverName={results.serverName}
          artifactUrl={(name) => artifactUrl(current.repoKey, current.file, runQuery.data.digest, name)}
          onSelectRun={(key) => {
            const [server, variant, rep] = key.split('/')
            onChange({ experiment: currentKey, run: [runQuery.data.digest.task_id, server, variant, rep].join(SEP) })
          }}
          onClose={() => onChange({ experiment: currentKey })}
        />
      )}
      {selection.run && runQuery.error && (
        <div className="fixed bottom-4 right-4 z-40 rounded-lg border border-rose-500/30 bg-rose-950 px-3 py-2 text-xs text-rose-200">
          {runQuery.error.message}
        </div>
      )}
    </div>
  )
}
