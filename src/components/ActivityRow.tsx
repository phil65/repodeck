import {
  Activity,
  Bot,
  ChevronDown,
  ChevronRight,
  CircleDot,
  ExternalLink,
  FlaskConical,
  FolderGit2,
  GitBranch,
  GitCommitHorizontal,
  GitPullRequest,
  MessageSquare,
  Play,
  Sparkles,
  Star,
  Tag,
  X,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { formatDuration } from '../lib/timeline'
import { cn, formatRelativeTime } from '../lib/utils'
import { TechBadge } from './StatusBadges'
import type { ActivityEventKind, ActivityItem, RepoRecord } from '../lib/types'

export const KIND_META: Record<
  ActivityEventKind,
  { label: string; icon: React.ReactNode; chipTone: string }
> = {
  commit: {
    label: 'Commits',
    icon: <GitCommitHorizontal className="h-3.5 w-3.5" />,
    chipTone: 'border-sky-500/40 bg-sky-500/15 text-sky-200',
  },
  release: {
    label: 'Releases',
    icon: <Tag className="h-3.5 w-3.5" />,
    chipTone: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-200',
  },
  pr: {
    label: 'PRs',
    icon: <GitPullRequest className="h-3.5 w-3.5" />,
    chipTone: 'border-violet-500/40 bg-violet-500/15 text-violet-200',
  },
  issue: {
    label: 'Issues',
    icon: <CircleDot className="h-3.5 w-3.5" />,
    chipTone: 'border-amber-500/40 bg-amber-500/15 text-amber-200',
  },
  comment: {
    label: 'Reviews & Comments',
    icon: <MessageSquare className="h-3.5 w-3.5" />,
    chipTone: 'border-cyan-500/40 bg-cyan-500/15 text-cyan-200',
  },
  ci: {
    label: 'CI Runs',
    icon: <Activity className="h-3.5 w-3.5" />,
    chipTone: 'border-rose-500/40 bg-rose-500/15 text-rose-200',
  },
  agent_run: {
    label: 'Agent Runs',
    icon: <Bot className="h-3.5 w-3.5" />,
    chipTone: 'border-fuchsia-500/40 bg-fuchsia-500/15 text-fuchsia-200',
  },
  session: {
    label: 'Claude Sessions',
    icon: <Sparkles className="h-3.5 w-3.5" />,
    chipTone: 'border-orange-500/40 bg-orange-500/15 text-orange-200',
  },
  eval: {
    label: 'Evals',
    icon: <FlaskConical className="h-3.5 w-3.5" />,
    chipTone: 'border-teal-500/40 bg-teal-500/15 text-teal-200',
  },
  worktree: {
    label: 'Worktrees',
    icon: <FolderGit2 className="h-3.5 w-3.5" />,
    chipTone: 'border-slate-500/40 bg-slate-500/15 text-slate-200',
  },
  branch: {
    label: 'Branches & Tags',
    icon: <GitBranch className="h-3.5 w-3.5" />,
    chipTone: 'border-slate-500/40 bg-slate-500/15 text-slate-200',
  },
  social: {
    label: 'Stars & Forks',
    icon: <Star className="h-3.5 w-3.5" />,
    chipTone: 'border-yellow-500/40 bg-yellow-500/15 text-yellow-200',
  },
}

export const ALL_KINDS: ActivityEventKind[] = [
  'commit',
  'release',
  'pr',
  'issue',
  'comment',
  'ci',
  'agent_run',
  'session',
  'eval',
  'worktree',
  'branch',
  'social',
]

function toneBadgeClass(tone: ActivityItem['tone']): string {
  switch (tone) {
    case 'success':
      return 'bg-emerald-500/15 text-emerald-300 border-emerald-500/25'
    case 'danger':
      return 'bg-rose-500/18 text-rose-300 border-rose-500/30'
    case 'warning':
      return 'bg-amber-500/18 text-amber-300 border-amber-500/30'
    case 'violet':
      return 'bg-violet-500/18 text-violet-300 border-violet-500/30'
    case 'info':
      return 'bg-sky-500/15 text-sky-300 border-sky-500/25'
    default:
      return 'bg-white/6 text-slate-300 border-white/10'
  }
}

function iconBoxClass(kind: ActivityEventKind, tone: ActivityItem['tone']): string {
  if (kind === 'ci') {
    return tone === 'danger'
      ? 'bg-rose-500/18 text-rose-300 ring-rose-500/30'
      : tone === 'success'
        ? 'bg-emerald-500/15 text-emerald-300 ring-emerald-500/30'
        : 'bg-amber-500/15 text-amber-300 ring-amber-500/30'
  }
  switch (kind) {
    case 'commit':
      return 'bg-sky-500/15 text-sky-300 ring-sky-500/25'
    case 'release':
      return 'bg-emerald-500/15 text-emerald-300 ring-emerald-500/25'
    case 'pr':
      return 'bg-violet-500/18 text-violet-300 ring-violet-500/30'
    case 'issue':
      return 'bg-amber-500/15 text-amber-300 ring-amber-500/25'
    case 'comment':
      return 'bg-cyan-500/15 text-cyan-300 ring-cyan-500/25'
    case 'agent_run':
      return 'bg-fuchsia-500/18 text-fuchsia-300 ring-fuchsia-500/30'
    case 'session':
      return 'bg-orange-500/15 text-orange-300 ring-orange-500/25'
    case 'eval':
      return tone === 'danger'
        ? 'bg-rose-500/18 text-rose-300 ring-rose-500/30'
        : 'bg-teal-500/15 text-teal-300 ring-teal-500/25'
    case 'worktree':
    case 'branch':
      return 'bg-slate-500/15 text-slate-300 ring-slate-500/25'
    case 'social':
      return 'bg-yellow-500/15 text-yellow-300 ring-yellow-500/25'
  }
}

export function ActivityRow({
  item,
  matchedRepo,
  hideRepo = false,
  highlighted,
  onHover,
  onSelectRepo,
  onOpenRun,
}: {
  item: ActivityItem
  matchedRepo?: RepoRecord | undefined
  hideRepo?: boolean
  highlighted?: boolean
  onHover?: (item: ActivityItem | null) => void
  onSelectRepo?: (repoKey: string) => void
  onOpenRun: (runId: string) => void
}) {
  const [isExpanded, setExpanded] = useState(false)
  const commits = item.commits ?? []
  const visibleCommits = isExpanded ? commits : commits.slice(0, 3)
  const start = item.startTimestamp ? Date.parse(item.startTimestamp) : null
  const end = item.endTimestamp ? Date.parse(item.endTimestamp) : null
  const running = item.status === 'running' || item.status === 'queued'

  return (
    <div
      data-row-id={item.id}
      onPointerEnter={() => onHover?.(item)}
      onPointerLeave={() => onHover?.(null)}
      className={cn(
        'flex items-start gap-3 px-3 py-2 transition-colors hover:bg-white/[0.025]',
        highlighted && 'bg-sky-500/[0.08] shadow-[inset_2px_0_0_rgba(56,189,248,0.8)]',
      )}
    >
      <div
        className={cn(
          'mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-lg ring-1',
          iconBoxClass(item.kind, item.tone),
        )}
      >
        {KIND_META[item.kind].icon}
      </div>

      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          {!hideRepo &&
            (matchedRepo && onSelectRepo ? (
              <button
                type="button"
                onClick={() => onSelectRepo(matchedRepo.key)}
                className="font-mono font-semibold text-sky-300 hover:underline"
              >
                {matchedRepo.key}
              </button>
            ) : item.source === 'local' ? (
              <span className="font-mono font-medium text-slate-300">{item.repoFullName}</span>
            ) : (
              <a
                href={`https://github.com/${item.repoFullName}`}
                target="_blank"
                rel="noreferrer"
                className="font-mono font-medium text-slate-300 hover:text-sky-300 hover:underline"
              >
                {item.repoFullName}
              </a>
            ))}

          <span
            className={cn(
              'rounded border px-1.5 py-0.2 font-mono text-[10px] font-medium',
              toneBadgeClass(item.tone),
            )}
          >
            {item.action}
          </span>

          {item.ref && (
            <span className="max-w-[180px] truncate rounded bg-white/5 px-1.5 py-0.2 font-mono text-[10px] text-slate-400">
              {item.ref}
            </span>
          )}
          {item.worktree && item.repoKey && (
            <span className="inline-flex max-w-[200px] items-center gap-1 truncate rounded bg-emerald-500/10 px-1.5 py-0.2 font-mono text-[10px] text-emerald-300/80">
              <FolderGit2 className="h-2.5 w-2.5" />
              {item.worktree}
            </span>
          )}

          {!hideRepo && matchedRepo && <TechBadge tech={matchedRepo.tech} compact />}
        </div>

        <div className="mt-0.5 flex items-baseline gap-2">
          {item.url ? (
            <a
              href={item.url}
              target="_blank"
              rel="noreferrer"
              className="truncate text-[13px] font-medium text-slate-100 hover:text-sky-300"
            >
              {item.title}
            </a>
          ) : (
            <span className="truncate text-[13px] font-medium text-slate-100">{item.title}</span>
          )}
        </div>

        {item.subtitle && (
          <p className="mt-0.5 line-clamp-2 text-[11px] text-slate-400">{item.subtitle}</p>
        )}

        {commits.length > 1 && (
          <div className="mt-1 space-y-0.5 rounded-lg border border-white/6 bg-[#0b0e14]/70 px-2.5 py-1">
            {visibleCommits.map((c) => (
              <a
                key={c.sha}
                href={c.url}
                target="_blank"
                rel="noreferrer"
                className="flex items-baseline gap-2 text-[11px] hover:text-sky-300"
              >
                <span className="shrink-0 font-mono text-[10px] text-sky-400/80">{c.sha}</span>
                <span className="truncate text-slate-300">{c.message}</span>
              </a>
            ))}
            {commits.length > 3 && (
              <button
                type="button"
                onClick={() => setExpanded((v) => !v)}
                className="mt-0.5 inline-flex items-center gap-1 font-mono text-[10px] text-slate-400 hover:text-sky-300"
              >
                {isExpanded ? (
                  <>
                    <ChevronDown className="h-3 w-3" />
                    Show fewer
                  </>
                ) : (
                  <>
                    <ChevronRight className="h-3 w-3" />
                    Show {commits.length - 3} more commit
                    {commits.length - 3 === 1 ? '' : 's'}
                  </>
                )}
              </button>
            )}
          </div>
        )}

        <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[10px] text-slate-500">
          <span>by {item.actor}</span>
          {start !== null && !Number.isNaN(start) && (
            <>
              <span>·</span>
              <span className={cn(running && 'text-amber-300')}>
                {running ? 'running ' : ''}
                {formatDuration((running ? Date.now() : (end ?? start)) - start)}
              </span>
            </>
          )}
          {item.source === 'github_events' && (
            <>
              <span>·</span>
              <span>github events</span>
            </>
          )}
        </div>
      </div>

      <div className="flex shrink-0 flex-col items-end gap-1">
        <span
          className="whitespace-nowrap font-mono text-[11px] text-slate-400"
          title={new Date(item.timestamp).toLocaleString()}
        >
          {formatRelativeTime(item.timestamp)}
        </span>

        <div className="flex items-center gap-1">
          {item.runId && (
            <button
              type="button"
              onClick={() => onOpenRun(item.runId!)}
              className="inline-flex items-center gap-1 rounded border border-violet-500/35 bg-violet-500/15 px-2 py-0.5 text-[10px] font-medium text-violet-200 hover:bg-violet-500/25"
            >
              <Play className="h-2.5 w-2.5" />
              Open Run
            </button>
          )}
          {item.url && (
            <a
              href={item.url}
              target="_blank"
              rel="noreferrer"
              className="rounded p-1 text-slate-500 hover:bg-white/10 hover:text-sky-300"
              title="Open on forge"
            >
              <ExternalLink className="h-3.5 w-3.5" />
            </a>
          )}
        </div>
      </div>
    </div>
  )
}

export function ActivityItemPopover({
  popover,
  matchedRepo,
  hideRepo = false,
  onClose,
  onSelectRepo,
  onOpenRun,
}: {
  popover: { item: ActivityItem; x: number; y: number }
  matchedRepo?: RepoRecord | undefined
  hideRepo?: boolean
  onClose: () => void
  onSelectRepo?: (repoKey: string) => void
  onOpenRun: (runId: string) => void
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopImmediatePropagation()
        onClose()
      }
    }
    const onDown = (e: MouseEvent) => {
      if (!(e.target as Element).closest?.('[data-activity-popover]')) onClose()
    }
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('mousedown', onDown)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('mousedown', onDown)
    }
  }, [onClose])

  return (
    <div
      data-activity-popover
      className="fixed z-50 w-[min(520px,calc(100vw-24px))] overflow-hidden rounded-xl border border-white/12 bg-[#111622] shadow-2xl"
      style={{
        left: Math.max(
          12,
          Math.min(
            popover.x - 40,
            (typeof window !== 'undefined' ? window.innerWidth : 1600) - 532,
          ),
        ),
        top: Math.min(
          popover.y + 14,
          (typeof window !== 'undefined' ? window.innerHeight : 900) - 180,
        ),
      }}
    >
      <div className="flex items-center justify-between border-b border-white/8 px-3 py-1 text-[10px] text-slate-500">
        <span>{KIND_META[popover.item.kind].label}</span>
        <button
          type="button"
          onClick={onClose}
          className="rounded p-0.5 hover:bg-white/10 hover:text-slate-200"
          aria-label="Close"
        >
          <X className="h-3 w-3" />
        </button>
      </div>
      <ActivityRow
        item={popover.item}
        matchedRepo={matchedRepo}
        hideRepo={hideRepo}
        onSelectRepo={onSelectRepo}
        onOpenRun={(id) => {
          onClose()
          onOpenRun(id)
        }}
      />
    </div>
  )
}
