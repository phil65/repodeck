import { AlertTriangle, FlaskConical, RefreshCw, Scale } from 'lucide-react'
import { useMemo } from 'react'
import { formatJudgeScore, formatPointsTotal } from '../lib/eval-judge'
import type { EvalExperimentOverview, EvalOverviewCell, EvalOverviewEntry } from '../lib/eval-overview'
import { cn, formatRelativeTime } from '../lib/utils'

/**
 * The Evals tab's first page: every experiment in a few lines, per task and agent the pass rate on
 * each server, the judge's mean score, the cost and the last run (`lib/eval-overview.ts`).
 */

function formatCost(usd: number | null, partial = false): string {
  if (usd === null) return '–'
  return `$${usd < 0.1 ? usd.toFixed(3) : usd.toFixed(2)}${partial ? '+' : ''}`
}

function rateTone(passed: number, graded: number): string {
  if (graded === 0) return 'text-slate-500'
  if (passed === graded) return 'text-emerald-300'
  if (passed === 0) return 'text-rose-300'
  return 'text-amber-200'
}

const day = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : 'never')

function CellView({ cell }: { cell: EvalOverviewCell }) {
  const title = [
    `${cell.passed} of ${cell.graded} graded runs passed`,
    cell.broken ? `${cell.broken} broken` : null,
    cell.open ? `${cell.open} open (not run, to grade or of an older definition)` : null,
    cell.judge !== null
      ? `judge: mean score ${formatJudgeScore(cell.judge)} of ${cell.judged} runs (50: a typical run of the task)`
      : null,
    cell.points !== null
      ? `points: mean total ${formatPointsTotal(cell.points)} (0-100, the task's fixed scale)`
      : null,
    cell.graded
      ? `cost of the graded runs: ${formatCost(cell.costUsd, cell.costPartial)}${cell.costPartial ? ' (some unknown)' : ''}`
      : null,
  ]
    .filter(Boolean)
    .join('\n')
  return (
    <div className="flex items-baseline gap-2 whitespace-nowrap font-mono" title={title}>
      <span className={cn('text-xs font-semibold', rateTone(cell.passed, cell.graded))}>
        {cell.graded ? `${cell.passed}/${cell.graded}` : '–'}
      </span>
      {cell.judge !== null && (
        <span className="text-[10px] text-violet-300">
          j {formatJudgeScore(cell.judge)}
          {cell.points !== null && <span className="text-fuchsia-300"> · {formatPointsTotal(cell.points)}p</span>}
        </span>
      )}
      {cell.graded > 0 && (
        <span className="text-[10px] text-slate-500">{formatCost(cell.costUsd, cell.costPartial)}</span>
      )}
      {cell.broken > 0 && <span className="text-[10px] text-amber-300">{cell.broken}!</span>}
      {cell.open > 0 && <span className="text-[10px] text-slate-600">+{cell.open}</span>}
    </div>
  )
}

function ExperimentCard({ o, onOpen }: { o: EvalExperimentOverview; onOpen: () => void }) {
  const t = o.total
  const multiAgent = o.variants.length > 1
  return (
    <section className="rounded-xl border border-white/8 bg-[#111622]">
      <header className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 border-b border-white/5 px-4 py-2">
        <button type="button" onClick={onOpen} className="flex min-w-0 items-baseline gap-2 text-left hover:underline">
          <FlaskConical className="h-3.5 w-3.5 shrink-0 self-center text-slate-500" />
          <span className="font-mono text-sm font-semibold text-white">{o.experimentId}</span>
          <span className="truncate text-[11px] text-slate-500">{o.description ?? `${o.serverName}`}</span>
        </button>
        <div className="flex flex-wrap items-baseline gap-3 font-mono text-[10px] text-slate-500">
          <span>
            {o.tasks.length} tasks × {o.servers.length} servers × {o.variants.length} agents
          </span>
          <span
            className={rateTone(t.passed, t.graded)}
            title={`${t.passed} of ${t.graded} graded runs passed; ${t.runs} of ${t.planned} planned runs done`}
          >
            {t.passed}/{t.graded} passed
          </span>
          {/* Scores are centred per task (their mean is 50): only the points add up across tasks */}
          {o.judged && (
            <span
              className="inline-flex items-center gap-1 text-violet-300"
              title={`${t.judged} runs judged${t.points !== null ? `; mean points total ${formatPointsTotal(t.points)} (0-100, the tasks' fixed scales)` : ''}`}
            >
              <Scale className="h-3 w-3" /> {t.judged} judged
              {t.points !== null && <span className="text-fuchsia-300"> · {formatPointsTotal(t.points)}p</span>}
            </span>
          )}
          <span title="Cost of the graded runs (as the agents report it)">{formatCost(t.costUsd, t.costPartial)}</span>
          <span title={`Last run started ${day(o.lastRunAt)}`}>last run {formatRelativeTime(o.lastRunAt)}</span>
          {o.ref.syncedAt && (
            <span
              className="inline-flex items-center gap-1 text-sky-300"
              title={`Synced from a laptop ${day(o.ref.syncedAt)} (bun run eval sync)`}
            >
              <RefreshCw className="h-3 w-3" /> synced {formatRelativeTime(o.ref.syncedAt)}
            </span>
          )}
        </div>
      </header>
      <div className="overflow-x-auto">
        <table className="w-full border-separate border-spacing-0 text-left text-xs">
          <thead>
            <tr className="text-[10px] uppercase tracking-wide text-slate-500">
              <th className="px-3 py-1.5 font-semibold">Task</th>
              {multiAgent && <th className="px-3 py-1.5 font-semibold">Agent</th>}
              {o.servers.map((s) => (
                <th
                  key={s.id}
                  className="px-3 py-1.5 font-mono font-semibold normal-case tracking-normal text-slate-300"
                >
                  {s.id}
                  {s.version && s.version !== s.id && (
                    <span className="ml-1 font-normal text-slate-500">v{s.version}</span>
                  )}
                </th>
              ))}
              <th className="px-3 py-1.5 text-right font-semibold">Last run</th>
            </tr>
          </thead>
          <tbody>
            {o.rows.map((r, i) => {
              const first = i === 0 || o.rows[i - 1]!.taskId !== r.taskId
              const variant = o.variants.find((v) => v.id === r.variantId)
              return (
                <tr key={`${r.taskId}/${r.variantId}`} className="hover:bg-white/[0.02]">
                  <td
                    className={cn('px-3 py-1 font-mono text-slate-300', first && 'border-t border-white/5')}
                    title={o.tasks.find((t) => t.id === r.taskId)?.description}
                  >
                    {first ? r.taskId : ''}
                  </td>
                  {multiAgent && (
                    <td className="border-t border-white/5 px-3 py-1 font-mono text-slate-400" title={variant?.label}>
                      {r.variantId}
                    </td>
                  )}
                  {r.cells.map((c, j) => (
                    <td key={o.servers[j]!.id} className="border-t border-white/5 px-3 py-1">
                      <CellView cell={c} />
                    </td>
                  ))}
                  <td
                    className="border-t border-white/5 px-3 py-1 text-right font-mono text-[10px] text-slate-500"
                    title={day(r.lastRunAt)}
                  >
                    {r.lastRunAt ? formatRelativeTime(r.lastRunAt) : '–'}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </section>
  )
}

export function EvalOverview({
  entries,
  isServerMirror,
  onOpen,
}: {
  entries: EvalOverviewEntry[]
  isServerMirror: boolean
  /** Opens an experiment by its key (`repoKey::file`) */
  onOpen: (key: string) => void
}) {
  const byRepo = useMemo(() => {
    const map = new Map<string, EvalOverviewEntry[]>()
    for (const e of entries) map.set(e.ref.repoKey, [...(map.get(e.ref.repoKey) ?? []), e])
    return [...map.entries()].sort(([a], [b]) => a.localeCompare(b))
  }, [entries])
  const lastSync = entries.reduce<string | null>(
    (m, e) => (e.ref.syncedAt && (!m || e.ref.syncedAt > m) ? e.ref.syncedAt : m),
    null,
  )
  return (
    <div className="space-y-4">
      <header className="rounded-xl border border-white/8 bg-[#111622] px-4 py-3">
        <h2 className="text-base font-semibold text-white">Overview</h2>
        <p className="text-xs text-slate-400">
          Per experiment and task: passed of the graded runs per agent and server, the judge's mean score (j, 50 is a
          typical run of the task; p: points on the task's fixed scale), the cost of the graded runs and the last run.
          Open an experiment for its runs.
          {isServerMirror &&
            ` Read-only copy sent from a laptop with bun run eval sync${lastSync ? `, last ${formatRelativeTime(lastSync)}` : ''}.`}
        </p>
      </header>
      {byRepo.map(([repo, list]) => (
        <div key={repo} className="space-y-2">
          <div className="px-1 font-mono text-[10px] uppercase tracking-wide text-slate-500">{repo}</div>
          {list.map((e) => {
            const key = `${e.ref.repoKey}::${e.ref.file}`
            if (!e.overview) {
              return (
                <div
                  key={key}
                  className="flex items-start gap-2 rounded-xl border border-amber-500/20 bg-amber-500/5 px-4 py-2 text-xs text-amber-100"
                >
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
                  <span className="font-mono">{e.ref.experimentId ?? e.ref.file}</span>
                  <span className="truncate text-amber-200/70" title={e.problem ?? undefined}>
                    {e.problem?.split('\n')[0]}
                  </span>
                </div>
              )
            }
            return <ExperimentCard key={key} o={e.overview} onOpen={() => onOpen(key)} />
          })}
        </div>
      ))}
    </div>
  )
}
