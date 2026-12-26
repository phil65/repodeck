import { AlertCircle, FolderGit2, GitCommitHorizontal, GitPullRequest, Layers, Tag } from 'lucide-react'
import { cn } from '../lib/utils'
import type { AttentionFilter, RepoRecord } from '../lib/types'

interface KpiStripProps {
  repos: RepoRecord[]
  activeAttention: AttentionFilter[]
  isServerMirror?: boolean
  onToggleAttention: (key: AttentionFilter) => void
  onClearAttention: () => void
}

export function KpiStrip({
  repos,
  activeAttention,
  isServerMirror = false,
  onToggleAttention,
  onClearAttention,
}: KpiStripProps) {
  const failingCount = repos.filter((r) => r.ciState === 'FAILURE' || r.ciState === 'ERROR').length
  const unreleasedCount = repos.filter((r) => (r.unreleasedCommits ?? 0) > 0).length
  const totalOpenPrs = repos.reduce((acc, r) => acc + r.openPrCount, 0)
  const reposWithPrs = repos.filter((r) => r.openPrCount > 0).length
  const totalOpenIssues = repos.reduce((acc, r) => acc + r.openIssueCount, 0)
  const dirtyLocalCount = repos.filter((r) => (r.local?.dirtyCount ?? 0) > 0).length
  const statusFailedCount = repos.filter((r) => r.local?.statusError).length
  const behindCount = repos.filter((r) => (r.local?.behind ?? 0) > 0).length

  const cards: Array<{
    id: AttentionFilter | 'all'
    label: string
    value: number
    sub: string
    icon: React.ReactNode
    accent: string
    activeRing: string
  }> = [
    {
      id: 'all',
      label: 'Matching Repos',
      value: repos.length,
      sub: `${repos.filter((r) => r.local).length} ${isServerMirror ? 'mirrored' : 'cloned locally'}`,
      icon: <Layers className="h-4 w-4 text-sky-400" />,
      accent: 'text-slate-100',
      activeRing: 'border-sky-500/40 bg-sky-500/10',
    },
    {
      id: 'failing',
      label: 'Failing CI',
      value: failingCount,
      sub: failingCount === 0 ? 'All clear on main' : 'Needs attention',
      icon: <AlertCircle className="h-4 w-4 text-rose-400" />,
      accent: failingCount > 0 ? 'text-rose-300' : 'text-slate-300',
      activeRing: 'border-rose-500/50 bg-rose-500/12',
    },
    {
      id: 'unreleased',
      label: 'Unreleased',
      value: unreleasedCount,
      sub: 'Repos ahead of latest tag',
      icon: <Tag className="h-4 w-4 text-amber-400" />,
      accent: unreleasedCount > 0 ? 'text-amber-300' : 'text-slate-300',
      activeRing: 'border-amber-500/50 bg-amber-500/12',
    },
    {
      id: 'prs',
      label: 'Open PRs',
      value: totalOpenPrs,
      sub: `Across ${reposWithPrs} repos`,
      icon: <GitPullRequest className="h-4 w-4 text-violet-400" />,
      accent: totalOpenPrs > 0 ? 'text-violet-300' : 'text-slate-300',
      activeRing: 'border-violet-500/50 bg-violet-500/12',
    },
    {
      id: 'issues',
      label: 'Open Issues',
      value: totalOpenIssues,
      sub: `Across ${repos.filter((r) => r.openIssueCount > 0).length} repos`,
      icon: <GitCommitHorizontal className="h-4 w-4 text-cyan-400" />,
      accent: totalOpenIssues > 0 ? 'text-cyan-300' : 'text-slate-300',
      activeRing: 'border-cyan-500/50 bg-cyan-500/12',
    },
    ...(!isServerMirror
      ? [
          {
            id: 'dirty' as const,
            label: 'Local Dirty',
            value: dirtyLocalCount,
            sub:
              statusFailedCount > 0
                ? `${statusFailedCount} not readable`
                : behindCount > 0
                  ? `${behindCount} behind origin`
                  : 'Working trees',
            icon: <FolderGit2 className="h-4 w-4 text-emerald-400" />,
            accent: dirtyLocalCount > 0 ? 'text-emerald-300' : 'text-slate-300',
            activeRing: 'border-emerald-500/50 bg-emerald-500/12',
          },
        ]
      : []),
  ]

  return (
    <div
      className={cn('grid grid-cols-2 gap-2.5 sm:grid-cols-3', isServerMirror ? 'lg:grid-cols-5' : 'lg:grid-cols-6')}
    >
      {cards.map((card) => {
        const isActive = card.id === 'all' ? activeAttention.length === 0 : activeAttention.includes(card.id)
        return (
          <button
            key={card.id}
            type="button"
            onClick={() => (card.id === 'all' ? onClearAttention() : onToggleAttention(card.id))}
            className={cn(
              'group flex flex-col justify-between rounded-xl border p-3 text-left transition',
              isActive && card.id !== 'all'
                ? card.activeRing
                : 'border-white/8 bg-[#111622] hover:border-white/15 hover:bg-[#151c2c]',
            )}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-medium uppercase tracking-wider text-slate-400">{card.label}</span>
              {card.icon}
            </div>
            <div className="mt-1.5 flex items-baseline justify-between gap-2">
              <span className={cn('font-mono text-2xl font-semibold tabular-nums', card.accent)}>{card.value}</span>
              <span className="truncate text-[11px] text-slate-500">{card.sub}</span>
            </div>
          </button>
        )
      })}
    </div>
  )
}
