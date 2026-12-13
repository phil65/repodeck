import {
  GitBranch,
  GitCommitHorizontal,
  Search,
  Tag,
  X,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import { computeCommitGraphLayout } from '../lib/git-graph'
import { cn, formatRelativeTime } from '../lib/utils'
import type { GitCommitNode, GitRef, GitRepoState } from '../lib/git-types'

interface GitCommitGraphProps {
  state: GitRepoState | undefined
  isLoading: boolean
  /** `'WORKING_TREE'` or commit OID */
  selectedTarget: string
  allBranches: boolean
  onToggleAllBranches: () => void
  onSelectTarget: (target: string) => void
  onLoadMore: () => void
}

const ROW_H = 26
const LANE_W = 14
const NODE_R = 3.5

function refPillClass(ref: GitRef): string {
  switch (ref.kind) {
    case 'head':
      return 'border-emerald-400/50 bg-emerald-500/25 text-emerald-100 font-semibold'
    case 'local':
      return 'border-sky-400/40 bg-sky-500/20 text-sky-200'
    case 'remote':
      return 'border-violet-400/35 bg-violet-500/15 text-violet-200'
    case 'tag':
      return 'border-amber-400/40 bg-amber-500/20 text-amber-200'
  }
}

function formatGraphTimestamp(iso: string): string {
  const dt = new Date(iso)
  if (Number.isNaN(dt.getTime())) return ''
  const now = new Date()
  const diffMs = now.getTime() - dt.getTime()
  const diffDays = Math.floor(diffMs / 86_400_000)
  const hhmm = dt.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false })
  if (diffDays === 0 && dt.getDate() === now.getDate()) {
    return hhmm
  }
  if (diffDays < 7) {
    const weekday = dt.toLocaleDateString(undefined, { weekday: 'short' })
    return `${weekday} ${hhmm}`
  }
  return dt.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

export function GitCommitGraph({
  state,
  isLoading,
  selectedTarget,
  allBranches,
  onToggleAllBranches,
  onSelectTarget,
  onLoadMore,
}: GitCommitGraphProps) {
  const [filter, setFilter] = useState('')

  const commits = state?.commits ?? []

  const filteredCommits = useMemo(() => {
    const q = filter.trim().toLowerCase()
    if (!q) return commits
    return commits.filter(
      (c) =>
        c.shortOid.toLowerCase().includes(q) ||
        c.subject.toLowerCase().includes(q) ||
        c.authorName.toLowerCase().includes(q) ||
        c.refs.some((r) => r.name.toLowerCase().includes(q)),
    )
  }, [commits, filter])

  const layout = useMemo(() => computeCommitGraphLayout(filteredCommits), [filteredCommits])
  const svgWidth = Math.max(24, layout.maxLanes * LANE_W + 10)

  const totalDirty = state?.workingFiles.length ?? 0
  const isWorkingSelected = selectedTarget === 'WORKING_TREE'

  return (
    <div className="flex h-full min-h-0 flex-col bg-[#0e131e]">
      {/* Pane header */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-white/8 bg-[#111622] px-2.5 py-1.5">
        <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-300">
          <GitCommitHorizontal className="h-3.5 w-3.5 text-sky-400" />
          <span>Graph</span>
          {state && (
            <span className="font-mono text-[10px] font-normal text-slate-500">
              ({filteredCommits.length}
              {state.hasMoreCommits ? '+' : ''})
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-slate-500" />
            <input
              type="text"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="Filter commits..."
              className="w-40 rounded border border-white/10 bg-[#0b0e14] py-0.5 pl-6 pr-5 text-[11px] text-slate-200 placeholder:text-slate-500 focus:border-sky-500/50 focus:outline-none sm:w-48"
            />
            {filter && (
              <button
                type="button"
                onClick={() => setFilter('')}
                className="absolute right-1.5 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-200"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>

          <button
            type="button"
            onClick={onToggleAllBranches}
            className={cn(
              'inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-medium transition',
              allBranches
                ? 'border-sky-500/40 bg-sky-500/15 text-sky-200'
                : 'border-white/10 bg-[#0b0e14] text-slate-400 hover:text-slate-200',
            )}
            title={allBranches ? 'Showing all branches' : 'Showing current branch (HEAD) only'}
          >
            <GitBranch className="h-2.5 w-2.5" />
            {allBranches ? 'All' : 'HEAD'}
          </button>
        </div>
      </div>

      {/* Scrollable graph list */}
      <div className="min-h-0 flex-1 overflow-y-auto font-mono text-[11px]">
        {/* Pinned Working Tree / Index row (SmartGit style!) */}
        <button
          type="button"
          onClick={() => onSelectTarget('WORKING_TREE')}
          className={cn(
            'flex w-full items-center gap-2 border-b border-white/8 px-2.5 text-left transition',
            isWorkingSelected
              ? 'bg-sky-500/20 text-white'
              : 'bg-[#111622]/70 text-slate-300 hover:bg-white/[0.04]',
          )}
          style={{ height: ROW_H + 2 }}
        >
          <span className="w-[54px] shrink-0 text-[10px] text-slate-500">working</span>
          <div className="flex shrink-0 items-center justify-center" style={{ width: svgWidth }}>
            <svg width={svgWidth} height={ROW_H} className="block">
              <line
                x1={9}
                y1={ROW_H / 2 + 4}
                x2={9}
                y2={ROW_H}
                stroke={totalDirty > 0 ? '#fbbf24' : '#34d399'}
                strokeWidth={1.5}
                strokeDasharray="2 2"
              />
              <circle
                cx={9}
                cy={ROW_H / 2}
                r={4}
                fill={totalDirty > 0 ? '#fbbf24' : 'transparent'}
                stroke={totalDirty > 0 ? '#fde68a' : '#34d399'}
                strokeWidth={1.5}
              />
            </svg>
          </div>
          <div className="flex min-w-0 flex-1 items-center gap-2 font-sans text-xs">
            <span className="font-semibold text-slate-100">Working Tree / Index</span>
            {totalDirty === 0 ? (
              <span className="rounded bg-emerald-500/15 px-1.5 py-0.2 font-mono text-[10px] text-emerald-300">
                clean
              </span>
            ) : (
              <div className="flex items-center gap-1 font-mono text-[10px]">
                {(state?.stagedCount ?? 0) > 0 && (
                  <span className="rounded bg-emerald-500/20 px-1.5 py-0.2 text-emerald-300">
                    {state!.stagedCount} staged
                  </span>
                )}
                {(state?.unstagedCount ?? 0) > 0 && (
                  <span className="rounded bg-amber-500/20 px-1.5 py-0.2 text-amber-300">
                    {state!.unstagedCount} modified
                  </span>
                )}
                {(state?.untrackedCount ?? 0) > 0 && (
                  <span className="rounded bg-sky-500/20 px-1.5 py-0.2 text-sky-300">
                    {state!.untrackedCount} untracked
                  </span>
                )}
              </div>
            )}
          </div>
        </button>

        {isLoading && commits.length === 0 ? (
          <div className="py-12 text-center font-sans text-xs text-slate-500">
            Loading commit history...
          </div>
        ) : filteredCommits.length === 0 ? (
          <div className="py-12 text-center font-sans text-xs text-slate-500">
            No commits match the filter.
          </div>
        ) : (
          <div>
            {filteredCommits.map((commit: GitCommitNode, idx: number) => {
              const row = layout.rows[idx]
              const isSelected = selectedTarget === commit.oid
              const cx = 9 + row.col * LANE_W
              const cy = ROW_H / 2

              return (
                <button
                  key={commit.oid}
                  type="button"
                  onClick={() => onSelectTarget(commit.oid)}
                  className={cn(
                    'flex w-full items-center gap-2 border-b border-white/[0.03] px-2.5 text-left transition',
                    isSelected
                      ? 'bg-sky-500/22 text-white'
                      : 'text-slate-300 hover:bg-white/[0.035]',
                  )}
                  style={{ height: ROW_H }}
                >
                  {/* Short SHA */}
                  <span className="w-[54px] shrink-0 text-[10.5px] text-slate-500">
                    {commit.shortOid}
                  </span>

                  {/* SVG Graph lanes */}
                  <svg
                    width={svgWidth}
                    height={ROW_H}
                    className="shrink-0 overflow-visible"
                  >
                    {row.topEdges.map((e, ei) => {
                      const x1 = 9 + e.fromCol * LANE_W
                      const x2 = 9 + e.toCol * LANE_W
                      if (x1 === x2) {
                        return (
                          <line
                            key={`t-${ei}`}
                            x1={x1}
                            y1={0}
                            x2={x2}
                            y2={cy}
                            stroke={e.color}
                            strokeWidth={1.6}
                          />
                        )
                      }
                      return (
                        <path
                          key={`t-${ei}`}
                          d={`M ${x1} 0 C ${x1} ${cy * 0.65}, ${x2} ${cy * 0.35}, ${x2} ${cy}`}
                          fill="none"
                          stroke={e.color}
                          strokeWidth={1.6}
                        />
                      )
                    })}

                    {row.bottomEdges.map((e, ei) => {
                      const x1 = 9 + e.fromCol * LANE_W
                      const x2 = 9 + e.toCol * LANE_W
                      if (x1 === x2) {
                        return (
                          <line
                            key={`b-${ei}`}
                            x1={x1}
                            y1={cy}
                            x2={x2}
                            y2={ROW_H}
                            stroke={e.color}
                            strokeWidth={1.6}
                          />
                        )
                      }
                      return (
                        <path
                          key={`b-${ei}`}
                          d={`M ${x1} ${cy} C ${x1} ${cy + (ROW_H - cy) * 0.65}, ${x2} ${cy + (ROW_H - cy) * 0.35}, ${x2} ${ROW_H}`}
                          fill="none"
                          stroke={e.color}
                          strokeWidth={1.6}
                        />
                      )
                    })}

                    <circle
                      cx={cx}
                      cy={cy}
                      r={row.isMerge ? NODE_R + 0.5 : NODE_R}
                      fill={row.isMerge ? '#0e131e' : row.color}
                      stroke={row.color}
                      strokeWidth={row.isMerge ? 2 : 1.5}
                    />
                  </svg>

                  {/* Refs + Subject */}
                  <div className="flex min-w-0 flex-1 items-center gap-1.5 font-sans text-[12px]">
                    {commit.refs.slice(0, 3).map((ref) => (
                      <span
                        key={`${ref.kind}:${ref.name}`}
                        className={cn(
                          'inline-flex shrink-0 items-center gap-0.5 rounded border px-1.5 py-0 font-mono text-[10px] leading-4',
                          refPillClass(ref),
                        )}
                      >
                        {ref.kind === 'tag' && <Tag className="h-2.5 w-2.5" />}
                        {ref.name}
                      </span>
                    ))}
                    {commit.refs.length > 3 && (
                      <span className="shrink-0 rounded bg-white/8 px-1 font-mono text-[9.5px] text-slate-400">
                        +{commit.refs.length - 3}
                      </span>
                    )}
                    <span
                      className={cn(
                        'truncate',
                        isSelected ? 'font-medium text-white' : 'text-slate-200',
                      )}
                      title={`${commit.subject}\nby ${commit.authorName} · ${commit.committedAt}`}
                    >
                      {commit.subject}
                    </span>
                  </div>

                  {/* Author + Date */}
                  <span
                    className="hidden shrink-0 max-w-[90px] truncate font-sans text-[10px] text-slate-500 xl:inline"
                    title={commit.authorName}
                  >
                    {commit.authorName}
                  </span>
                  <span
                    className="w-[74px] shrink-0 text-right text-[10px] text-slate-500"
                    title={`${formatRelativeTime(commit.committedAt)} (${new Date(commit.committedAt).toLocaleString()})`}
                  >
                    {formatGraphTimestamp(commit.committedAt)}
                  </span>
                </button>
              )
            })}

            {state?.hasMoreCommits && !filter && (
              <div className="flex justify-center border-t border-white/6 py-2">
                <button
                  type="button"
                  onClick={onLoadMore}
                  className="rounded border border-white/10 bg-white/5 px-3 py-1 font-sans text-[11px] text-slate-300 hover:bg-white/10 hover:text-white"
                >
                  Load more commits
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
