import { Pause, Play } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { fileTree, flowStats, strongestOp } from '../lib/eval-digest'
import type { EvalDigestFileOp, EvalDigestStep } from '../lib/eval-schema'
import { cn } from '../lib/utils'

/** How a run explored its files: a tree of what it touched, step by step. Works from the digest. */

const OP_STYLE: Record<EvalDigestFileOp, { now: string; dot: string; bar: string; label: string }> = {
  read: { now: 'bg-sky-500/25 text-sky-100', dot: 'bg-sky-400', bar: 'bg-sky-400/50', label: 'read' },
  search: { now: 'bg-slate-400/20 text-slate-100', dot: 'bg-slate-400', bar: 'bg-slate-400/40', label: 'search' },
  list: { now: 'bg-slate-400/20 text-slate-100', dot: 'bg-slate-500', bar: 'bg-slate-500/40', label: 'list' },
  edit: { now: 'bg-orange-500/25 text-orange-100', dot: 'bg-orange-400', bar: 'bg-orange-400/50', label: 'edit' },
  write: { now: 'bg-emerald-500/25 text-emerald-100', dot: 'bg-emerald-400', bar: 'bg-emerald-400/50', label: 'write' },
  delete: { now: 'bg-rose-500/25 text-rose-100', dot: 'bg-rose-400', bar: 'bg-rose-400/50', label: 'delete' },
}

const LEGEND: EvalDigestFileOp[] = ['read', 'search', 'edit', 'write', 'delete']
const STEP_MS = 700

export function FlowStatsLine({ steps }: { steps: readonly EvalDigestStep[] }) {
  const stats = flowStats(steps)
  if (stats.files === 0 && stats.shell === 0) return null
  const parts = [
    `${stats.files} files touched`,
    stats.readBeforeEdit === null ? 'nothing changed' : `${stats.readBeforeEdit} read before the first change`,
    `${stats.reReads} re-reads`,
    stats.shell ? `${stats.shell} shell commands${stats.failedShell ? `, ${stats.failedShell} failed` : ''}` : null,
  ].filter(Boolean)
  return (
    <div
      className="font-mono text-[10px] text-slate-500"
      title="Re-reads: reads of a file read before. Read before the first change: distinct files read until the first edit, write or delete"
    >
      {parts.join(' · ')}
    </div>
  )
}

export function Exploration({ steps }: { steps: readonly EvalDigestStep[] }) {
  const rows = useMemo(() => fileTree(steps), [steps])
  const last = steps.length - 1
  const [picked, setAt] = useState(last)
  const [playing, setPlaying] = useState(false)
  // Other steps without a remount (another run in the same panel): stay in range
  const at = Math.max(0, Math.min(picked, last))

  useEffect(() => {
    if (!playing) return
    const timer = setInterval(() => {
      setAt((s) => {
        if (Math.min(s, last) >= last) {
          setPlaying(false)
          return s
        }
        return s + 1
      })
    }, STEP_MS)
    return () => clearInterval(timer)
  }, [playing, last])

  if (rows.length === 0 || last < 0) {
    return <div className="text-[11px] text-slate-500">No file operations: every call went to the MCP server.</div>
  }
  const step = steps[at]
  const stepOps = steps.map((s) => strongestOp((s.files ?? []).map((f) => f.op)))
  const maxTouches = Math.max(...rows.map((r) => r.touches.length))

  return (
    <section className="space-y-2 rounded-lg border border-white/8 bg-[#111622] p-3">
      <div className="flex items-center gap-2">
        <h3 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Exploration</h3>
        <button
          type="button"
          onClick={() => {
            if (!playing && at >= last) setAt(0)
            setPlaying(!playing)
          }}
          className="rounded p-1 text-slate-300 hover:bg-white/5 hover:text-white"
          title={playing ? 'Pause' : 'Play the run step by step'}
        >
          {playing ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
        </button>
        <input
          type="range"
          min={0}
          max={last}
          value={at}
          onChange={(e) => {
            setPlaying(false)
            setAt(Number(e.target.value))
          }}
          className="h-1 flex-1 accent-sky-400"
          aria-label="Step"
        />
        <span className="w-16 text-right font-mono text-[10px] text-slate-400">
          {at + 1} / {steps.length}
        </span>
      </div>
      {/* One cell per step, coloured by what it did to files */}
      <div className="flex h-2 gap-px">
        {steps.map((s, i) => {
          const op = stepOps[i]
          return (
            <button
              key={i}
              type="button"
              title={`#${i + 1} ${s.tool}${s.summary ? `: ${s.summary}` : ''}`}
              onClick={() => {
                setPlaying(false)
                setAt(i)
              }}
              className={cn(
                'min-w-px flex-1 rounded-[1px]',
                op ? OP_STYLE[op].dot : 'bg-white/8',
                !s.ok && 'ring-1 ring-rose-500',
                i === at ? 'opacity-100 outline outline-1 outline-white' : i < at ? 'opacity-70' : 'opacity-30',
              )}
            />
          )
        })}
      </div>
      <div className="flex min-h-[2.25rem] items-start gap-2 text-xs">
        <span className="shrink-0 font-mono text-slate-200">
          #{at + 1} {step.tool}
        </span>
        <span className={cn('shrink-0 font-mono text-[10px]', step.ok ? 'text-emerald-400' : 'text-rose-300')}>
          {step.ok ? 'ok' : 'failed'}
        </span>
        <span className="min-w-0 break-words text-slate-400">
          {step.summary}
          {step.error && (
            <span className="text-rose-300">
              {' '}
              {step.code ? `[${step.code}] ` : ''}
              {step.error}
            </span>
          )}
        </span>
      </div>
      <ul className="max-h-80 overflow-y-auto font-mono text-[11px] leading-5">
        {rows.map((row) => {
          const now = row.touches.filter((t) => t.step === at)
          // Up to this step, this one included
          const before = row.touches.filter((t) => t.step <= at)
          const nowOp = strongestOp(now.map((t) => t.op))
          const lastOp = before.at(-1)?.op
          return (
            <li
              key={row.path}
              title={row.touches.map((t) => `#${t.step + 1} ${t.op}`).join('\n') || undefined}
              className={cn(
                'flex items-center gap-2 rounded px-1 transition-colors duration-300',
                nowOp && OP_STYLE[nowOp].now,
              )}
              style={{ paddingLeft: `${row.depth * 14 + 4}px` }}
            >
              <span
                className={cn(
                  'min-w-0 flex-1 truncate',
                  !nowOp &&
                    (before.length ? 'text-slate-300' : row.touches.length ? 'text-slate-600' : 'text-slate-500'),
                )}
              >
                {row.label}
                {row.folder && '/'}
              </span>
              {/* The heat of the touches so far: how often, in the colour of the last one */}
              <span className="flex h-1.5 w-20 shrink-0 overflow-hidden rounded-full bg-white/[0.03]">
                {before.length > 0 && lastOp && (
                  <span
                    className={cn('h-full rounded-full', OP_STYLE[lastOp].bar)}
                    style={{ width: `${Math.max(12, (before.length / maxTouches) * 100)}%` }}
                  />
                )}
              </span>
            </li>
          )
        })}
      </ul>
      <div className="flex flex-wrap gap-3 text-[10px] text-slate-500">
        {LEGEND.map((op) => (
          <span key={op} className="inline-flex items-center gap-1">
            <span className={cn('h-2 w-2 rounded-sm', OP_STYLE[op].dot)} />
            {op === 'search' ? 'search / list' : OP_STYLE[op].label}
          </span>
        ))}
        <span>bar: touches so far</span>
      </div>
    </section>
  )
}
