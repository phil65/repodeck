import { CheckCircle2, CircleDashed, Clock, XCircle } from 'lucide-react'
import { cn } from '../lib/utils'
import type { CiState, ForgeKind, TechTag } from '../lib/types'

export const FORGE_META: Record<ForgeKind, { label: string; short: string; className: string }> = {
  github: {
    label: 'GitHub',
    short: 'GH',
    className: 'bg-slate-500/15 text-slate-200 border-slate-500/30',
  },
  gitlab: {
    label: 'GitLab',
    short: 'GL',
    className: 'bg-orange-500/15 text-orange-300 border-orange-500/30',
  },
  gitea: {
    label: 'Gitea / Forgejo',
    short: 'GT',
    className: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
  },
  gitly: {
    label: 'Gitly',
    short: 'GY',
    className: 'bg-cyan-500/15 text-cyan-300 border-cyan-500/30',
  },
  gitcafe: {
    label: 'GitCafe',
    short: 'GC',
    className: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
  },
}

export function ForgeBadge({ forge, host, compact = true }: { forge: ForgeKind; host?: string; compact?: boolean }) {
  const meta = FORGE_META[forge]
  const label =
    forge === 'gitea' && host?.includes('codeberg') ? (compact ? 'CB' : 'Codeberg') : compact ? meta.short : meta.label
  return (
    <span
      title={`${meta.label}${host ? ` (${host})` : ''}`}
      className={cn(
        'inline-flex shrink-0 items-center rounded border px-1 py-0.2 font-mono text-[9px] font-semibold uppercase tracking-tight',
        meta.className,
      )}
    >
      {label}
    </span>
  )
}

export const TECH_META: Record<TechTag, { label: string; short: string; className: string; dotColor: string }> = {
  python: {
    label: 'Python',
    short: 'PY',
    className: 'bg-sky-500/15 text-sky-300 border-sky-500/30',
    dotColor: '#38bdf8',
  },
  rust: {
    label: 'Rust',
    short: 'RS',
    className: 'bg-orange-500/15 text-orange-300 border-orange-500/30',
    dotColor: '#fb923c',
  },
  ts: {
    label: 'TypeScript',
    short: 'TS',
    className: 'bg-indigo-500/15 text-indigo-300 border-indigo-500/30',
    dotColor: '#818cf8',
  },
  'py+rs': {
    label: 'Py + Rust',
    short: 'PY+RS',
    className: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
    dotColor: '#fbbf24',
  },
  'rs+ts': {
    label: 'Rust + TS',
    short: 'RS+TS',
    className: 'bg-fuchsia-500/15 text-fuchsia-300 border-fuchsia-500/30',
    dotColor: '#e879f9',
  },
  blood: {
    label: 'Blood',
    short: 'BLOOD',
    className: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
    dotColor: '#fb7185',
  },
  other: {
    label: 'Other',
    short: 'MISC',
    className: 'bg-slate-500/15 text-slate-300 border-slate-500/30',
    dotColor: '#94a3b8',
  },
}

export function TechBadge({ tech, compact = false }: { tech: TechTag; compact?: boolean }) {
  const meta = TECH_META[tech]
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[10px] font-medium tracking-tight',
        meta.className,
      )}
    >
      <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: meta.dotColor }} />
      {compact ? meta.short : meta.label}
    </span>
  )
}

export function StackBadge({
  stack,
  onClick,
  active,
  compact = false,
}: {
  stack: string
  onClick?: (e: React.MouseEvent) => void
  active?: boolean
  compact?: boolean
}) {
  const colorMap: Record<string, string> = {
    agentpool: 'bg-emerald-500/12 text-emerald-300 border-emerald-500/25',
    contexter: 'bg-violet-500/12 text-violet-300 border-violet-500/25',
    mknodes: 'bg-cyan-500/12 text-cyan-300 border-cyan-500/25',
    datacook: 'bg-rose-500/12 text-rose-300 border-rose-500/25',
    standalone: 'bg-slate-500/10 text-slate-400 border-slate-500/20',
  }
  const base = colorMap[stack] ?? 'bg-teal-500/12 text-teal-300 border-teal-500/25'

  const Tag = onClick ? 'button' : 'span'
  return (
    <Tag
      type={onClick ? 'button' : undefined}
      onClick={onClick}
      className={cn(
        'inline-flex shrink-0 items-center rounded border font-medium transition',
        compact ? 'px-1 py-px text-[9px] leading-tight' : 'px-1.5 py-0.5 text-[10px]',
        base,
        onClick && 'cursor-pointer hover:brightness-125',
        active && 'ring-1 ring-white/50 brightness-125',
      )}
    >
      {stack}
    </Tag>
  )
}

/** Instead of a CI state when no forge answered for the repo */
export function NoForgeDataBadge() {
  return (
    <span
      title="The forge doesn't list this repo (a fork, or renamed), or its account could not be read"
      className="inline-flex items-center gap-1 rounded-full bg-slate-500/10 px-2 py-0.5 text-[11px] text-slate-400"
    >
      <CircleDashed className="h-3.5 w-3.5 shrink-0" />
      No forge data
    </span>
  )
}

/** A branch whose upstream doesn't exist: deleted after a merge, or never pushed */
export function UpstreamGoneBadge({ ahead }: { ahead: number }) {
  return (
    <span
      title={`The upstream branch doesn't exist any more. Commits that are on no remote branch: ${ahead}`}
      className="rounded bg-orange-500/15 px-1 text-orange-300"
    >
      upstream gone
    </span>
  )
}

export function CiStatusBadge({ state, compact = false }: { state: CiState; compact?: boolean }) {
  if (state === 'SUCCESS') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-300">
        <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
        {!compact && 'Passing'}
      </span>
    )
  }
  if (state === 'FAILURE' || state === 'ERROR') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-rose-500/15 px-2 py-0.5 text-[11px] font-medium text-rose-300">
        <XCircle className="h-3.5 w-3.5 shrink-0" />
        {!compact && 'Failing'}
      </span>
    )
  }
  if (state === 'PENDING' || state === 'EXPECTED') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-300">
        <Clock className="h-3.5 w-3.5 shrink-0 animate-pulse" />
        {!compact && 'Running'}
      </span>
    )
  }
  return (
    <span className="inline-flex items-center gap-1 rounded-full bg-slate-500/10 px-2 py-0.5 text-[11px] text-slate-500">
      <CircleDashed className="h-3.5 w-3.5 shrink-0" />
      {!compact && 'None'}
    </span>
  )
}

export function WorkflowConclusionBadge({ status, conclusion }: { status: string; conclusion: string | null }) {
  const s = status.toUpperCase()
  const c = conclusion?.toUpperCase() ?? null

  if (s === 'IN_PROGRESS' || s === 'QUEUED' || s === 'WAITING' || s === 'PENDING') {
    return (
      <span className="inline-flex items-center gap-1 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-300">
        <span className="h-1.5 w-1.5 rounded-full bg-amber-400 animate-pulse" />
        {s.toLowerCase().replace('_', ' ')}
      </span>
    )
  }
  if (c === 'SUCCESS') {
    return (
      <span className="inline-flex items-center gap-1 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-300">
        <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
        success
      </span>
    )
  }
  if (c === 'FAILURE' || c === 'TIMED_OUT' || c === 'STARTUP_FAILURE') {
    return (
      <span className="inline-flex items-center gap-1 rounded bg-rose-500/15 px-1.5 py-0.5 text-[10px] font-medium text-rose-300">
        <span className="h-1.5 w-1.5 rounded-full bg-rose-400" />
        {c.toLowerCase()}
      </span>
    )
  }
  return (
    <span className="inline-flex items-center gap-1 rounded bg-slate-500/15 px-1.5 py-0.5 text-[10px] font-medium text-slate-400">
      <span className="h-1.5 w-1.5 rounded-full bg-slate-400" />
      {(c ?? s).toLowerCase()}
    </span>
  )
}
