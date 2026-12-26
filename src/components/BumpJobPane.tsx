import { useMutation, useQuery } from '@tanstack/react-query'
import { Check, Circle, Loader2, Square, Trash2, X } from 'lucide-react'
import { useState } from 'react'
import { continueBumpFn, discardBumpFn, getBumpDiffFn, stopBumpFn } from '../functions/bump'
import { isActive, openTargets, stepsUpTo, type BumpJob, type BumpStep, type BumpTarget } from '../lib/bump'
import { cn } from '../lib/utils'

export const TARGET_LABELS: Record<BumpTarget, string> = {
  update: 'Update only',
  commit: 'Commit',
  push: 'Push',
  release: 'Patch release',
}

const STEP_LABELS: Record<BumpStep['id'], string> = {
  prepare: 'Worktree',
  update: 'Update',
  commit: 'Check + commit',
  push: 'Push',
  ci: 'Wait for CI',
  version: 'Version',
  tag: 'Tag',
  published: 'Published',
}

function StepIcon({ status }: { status: BumpStep['status'] }) {
  if (status === 'running') return <Loader2 className="h-3 w-3 shrink-0 animate-spin text-sky-300" />
  if (status === 'done') return <Check className="h-3 w-3 shrink-0 text-emerald-400" />
  if (status === 'failed') return <X className="h-3 w-3 shrink-0 text-rose-400" />
  return <Circle className="h-3 w-3 shrink-0 text-slate-600" />
}

function duration({ startedAt, endedAt }: BumpStep): string {
  if (!startedAt) return ''
  const seconds = Math.round(((endedAt ? Date.parse(endedAt) : Date.now()) - Date.parse(startedAt)) / 1000)
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`
}

const buttonClass =
  'inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[11px] font-medium transition disabled:opacity-40'

interface BumpJobPaneProps {
  job: BumpJob
  /** The newest commit the user has seen on the remote's default branch */
  seenHead: string
  /** Why a release is not possible */
  blocked: string | null
  /** What a release needs a tick for */
  confirmations: string[]
  onChanged: () => void
}

/** The steps of a bump with their output, and what can be done with it next. */
export function BumpJobPane({ job, seenHead, blocked, confirmations, onChanged }: BumpJobPaneProps) {
  const [openStep, setOpenStep] = useState<BumpStep['id'] | null>(null)
  const [isConfirmed, setIsConfirmed] = useState(false)
  const [isDiscarding, setIsDiscarding] = useState(false)

  const goOn = useMutation({
    mutationFn: (target: BumpTarget) => continueBumpFn({ data: { id: job.id, target, seenHead, isConfirmed } }),
    onSettled: onChanged,
  })
  const stop = useMutation({ mutationFn: () => stopBumpFn({ data: { id: job.id } }), onSettled: onChanged })
  const discard = useMutation({ mutationFn: () => discardBumpFn({ data: { id: job.id } }), onSettled: onChanged })
  const error = goOn.error ?? stop.error ?? discard.error

  const targets = openTargets(job)
  const wanted = stepsUpTo(job.target)
  const current =
    job.steps.find((s) => s.id === openStep) ??
    job.steps.find((s) => s.status === 'running' || s.status === 'failed') ??
    [...job.steps].reverse().find((s) => s.status === 'done') ??
    job.steps[0]!
  const isUnpushed = job.steps.some((s) => s.id === 'push' && s.status !== 'done') && job.status !== 'unchanged'

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-white/8 px-2 py-1 text-[11px] text-slate-400">
        <JobStatus job={job} />
        <span className="font-mono text-[10px]">
          to {TARGET_LABELS[job.target].toLowerCase()}
          {job.version && ` · ${job.fromVersion} → ${job.version}`}
        </span>
        <span className="ml-auto" />
        {targets.map((target) => (
          <button
            key={target}
            type="button"
            disabled={
              goOn.isPending ||
              (target === 'release' && (blocked !== null || (confirmations.length > 0 && !isConfirmed)))
            }
            title={target === 'release' ? (blocked ?? undefined) : undefined}
            onClick={() => goOn.mutate(target)}
            className={cn(
              buttonClass,
              'border-emerald-500/35 bg-emerald-500/15 text-emerald-200 hover:bg-emerald-500/25',
            )}
          >
            {job.status === 'failed' ? 'Try again: ' : 'Go on: '}
            {TARGET_LABELS[target].toLowerCase()}
          </button>
        ))}
        {targets.includes('release') && !blocked && confirmations.length > 0 && (
          <label className="flex items-center gap-1 text-amber-200" title={confirmations.join('\n')}>
            <input type="checkbox" checked={isConfirmed} onChange={(e) => setIsConfirmed(e.target.checked)} />
            release breaking changes
          </label>
        )}
        {isActive(job) ? (
          <button
            type="button"
            disabled={stop.isPending}
            onClick={() => stop.mutate()}
            className={cn(buttonClass, 'border-rose-500/35 bg-rose-500/15 text-rose-200 hover:bg-rose-500/25')}
          >
            <Square className="h-2.5 w-2.5" /> Stop
          </button>
        ) : (
          <button
            type="button"
            disabled={discard.isPending}
            onClick={() => (isUnpushed && !isDiscarding ? setIsDiscarding(true) : discard.mutate())}
            onBlur={() => setIsDiscarding(false)}
            className={cn(
              buttonClass,
              isDiscarding
                ? 'border-rose-500/50 bg-rose-500/25 text-rose-100'
                : 'border-white/10 bg-white/5 text-slate-300 hover:text-white',
            )}
          >
            <Trash2 className="h-2.5 w-2.5" />
            {isDiscarding ? 'Not pushed. Really discard?' : isUnpushed ? 'Discard' : 'Remove from list'}
          </button>
        )}
      </div>
      {error && <div className="shrink-0 bg-rose-500/10 px-2 py-1 text-[11px] text-rose-200">{error.message}</div>}

      <div className="flex min-h-0 flex-1">
        <div className="w-[46%] shrink-0 overflow-y-auto border-r border-white/8 py-0.5">
          {job.steps.map((step) => (
            <button
              key={step.id}
              type="button"
              onClick={() => setOpenStep(step.id)}
              className={cn(
                'flex w-full items-baseline gap-1.5 px-2 py-[3px] text-left font-mono text-[11px]',
                step.id === current.id ? 'bg-sky-500/15' : 'hover:bg-white/[0.04]',
                !wanted.includes(step.id) && step.status === 'pending' && 'opacity-35',
              )}
            >
              <span className="self-center">
                <StepIcon status={step.status} />
              </span>
              <span className="w-24 shrink-0 text-slate-200">{STEP_LABELS[step.id]}</span>
              <span className="w-12 shrink-0 text-right text-[10px] text-slate-500">{duration(step)}</span>
              <span
                title={step.summary}
                className={cn('min-w-0 break-words', step.status === 'failed' ? 'text-rose-300' : 'text-slate-400')}
              >
                {step.summary}
              </span>
            </button>
          ))}
          {job.status === 'failed' && isUnpushed && (
            <p className="px-2 py-1.5 text-[11px] text-slate-500">
              You can fix files in <span className="select-all font-mono text-slate-300">{job.worktree}</span> and try
              again.
            </p>
          )}
        </div>
        <pre className="min-w-0 flex-1 overflow-auto whitespace-pre-wrap break-words bg-[#0b0e14] p-2 font-mono text-[11px] text-slate-300">
          {current.output || <span className="text-slate-600">No output</span>}
        </pre>
      </div>
    </div>
  )
}

export function JobStatus({ job }: { job: BumpJob }) {
  const step = job.steps.find((s) => s.status === 'running' || s.status === 'failed')
  const label = {
    waiting: job.waitFor.length > 0 ? `waits for ${job.waitFor.map((k) => k.split('/').pop()).join(', ')}` : 'waiting',
    running: step ? STEP_LABELS[step.id] : 'running',
    reached: { update: 'updated', commit: 'committed', push: 'pushed', release: 'released' }[job.target],
    released: `released ${job.version}`,
    unchanged: 'nothing to commit',
    failed: step ? `${STEP_LABELS[step.id]} failed` : 'failed',
  }[job.status]
  const tone = {
    waiting: 'text-slate-400',
    running: 'text-sky-300',
    reached: 'text-emerald-300',
    released: 'text-emerald-300',
    unchanged: 'text-slate-400',
    failed: 'text-rose-300',
  }[job.status]
  return (
    <span className={cn('inline-flex items-center gap-1 font-mono text-[11px]', tone)}>
      {job.status === 'running' && <Loader2 className="h-3 w-3 animate-spin" />}
      {label}
    </span>
  )
}

/** What the bump changes, without the contents of lock files. */
export function BumpDiffPane({ job }: { job: BumpJob }) {
  const { data, error, isLoading } = useQuery({
    queryKey: ['bump-diff', job.id, job.updatedAt],
    queryFn: () => getBumpDiffFn({ data: { id: job.id } }),
    placeholderData: (previous) => previous,
  })
  if (error) return <div className="p-2 text-xs text-rose-300">{error.message}</div>
  if (isLoading || !data) return <div className="p-2 text-xs text-slate-500">Loading…</div>
  if (!data.stat) return <div className="p-2 text-xs text-slate-500">No changes yet</div>
  return (
    <pre className="h-full overflow-auto p-2 font-mono text-[11px] text-slate-400">
      {data.stat}
      {'\n\n'}
      {data.patch.split('\n').map((line, i) => (
        <div
          key={i}
          className={cn(
            /^(diff|index|---|\+\+\+) /.test(line)
              ? 'text-slate-500'
              : line.startsWith('+')
                ? 'bg-emerald-500/10 text-emerald-200'
                : line.startsWith('-')
                  ? 'bg-rose-500/10 text-rose-200'
                  : line.startsWith('@@') && 'text-sky-300',
          )}
        >
          {line || ' '}
        </div>
      ))}
    </pre>
  )
}
