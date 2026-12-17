import { useMemo, useState } from 'react'
import { flexRender } from '@tanstack/react-table'
import {
  getCoreRowModel,
  getSortedRowModel,
  legacyCreateColumnHelper,
  useLegacyTable,
} from '@tanstack/react-table/legacy'
import type { LegacyColumnDef } from '@tanstack/react-table/legacy'
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ExternalLink,
  GitPullRequest,
  Lock,
  Network,
} from 'lucide-react'
import { cn, formatRelativeTime } from '../lib/utils'
import { McpBadge } from './PublishedMcp'
import { CiStatusBadge, ForgeBadge, StackBadge, TechBadge } from './StatusBadges'
import type { SortingState } from '@tanstack/table-core'
import type { RepoRecord } from '../lib/types'
import type { RepoDepsSummary } from '../server/deps'

const columnHelper = legacyCreateColumnHelper<RepoRecord>()

const CI_SORT_WEIGHT: Record<string, number> = {
  FAILURE: 0,
  ERROR: 1,
  PENDING: 2,
  EXPECTED: 3,
  SUCCESS: 4,
  NONE: 5,
}

interface RepoTableProps {
  repos: RepoRecord[]
  depsByRepo?: Record<string, RepoDepsSummary>
  selectedRepoKey: string | undefined
  focusedRepoKey: string | undefined
  isServerMirror?: boolean
  onSelectRepo: (repoKey: string) => void
  onFocusTree: (repoKey: string) => void
  onSelectStack: (stack: string) => void
}

export function RepoTable({
  repos,
  depsByRepo,
  selectedRepoKey,
  focusedRepoKey,
  isServerMirror = false,
  onSelectRepo,
  onFocusTree,
  onSelectStack,
}: RepoTableProps) {
  const [sorting, setSorting] = useState<SortingState>([
    { id: 'pushedAt', desc: true },
  ])

  const columns = useMemo<LegacyColumnDef<RepoRecord, any>[]>(
    () => [
      columnHelper.accessor('key', {
        header: 'Repository',
        cell: (info) => {
          const r = info.row.original
          return (
            <div className="min-w-[220px] max-w-[320px]">
              <div className="flex items-center gap-1.5">
                <ForgeBadge forge={r.forge} host={r.host} />
                <span
                  className="min-w-0 truncate font-semibold text-slate-100 group-hover:text-sky-300"
                  title={r.key}
                >
                  <span className="font-normal text-slate-500">{r.owner}/</span>
                  {r.name}
                </span>
                {r.local && r.local.folderName.toLowerCase() !== r.name.toLowerCase() && (
                  <span
                    className="truncate font-mono text-[10px] text-slate-500"
                    title={`Local folder: ${r.local.folderName}`}
                  >
                    ({r.local.folderName})
                  </span>
                )}
                {r.isPrivate && (
                  <span title="Private repository" className="shrink-0">
                    <Lock className="h-3 w-3 text-amber-400/70" />
                  </span>
                )}
                {r.publishedMcp && <McpBadge server={r.publishedMcp} />}
                {r.isArchived && (
                  <span className="shrink-0 rounded bg-slate-700/60 px-1 py-0.2 text-[9px] uppercase text-slate-400">
                    archived
                  </span>
                )}
                <a
                  href={r.url}
                  target="_blank"
                  rel="noreferrer"
                  onClick={(e) => e.stopPropagation()}
                  className="shrink-0 opacity-0 transition group-hover:opacity-100 text-slate-400 hover:text-sky-300"
                  title="Open on GitHub"
                >
                  <ExternalLink className="h-3 w-3" />
                </a>
                {r.stacks.length > 0 && (
                  <div className="ml-auto flex shrink-0 items-center justify-end gap-1">
                    {r.stacks.map((s) => (
                      <StackBadge
                        key={s}
                        stack={s}
                        compact
                        onClick={(e) => {
                          e.stopPropagation()
                          onSelectStack(s)
                        }}
                      />
                    ))}
                  </div>
                )}
              </div>
              {r.description && (
                <p className="mt-0.5 truncate text-[11px] text-slate-500">
                  {r.description}
                </p>
              )}
            </div>
          )
        },
      }),
      columnHelper.accessor('tech', {
        header: 'Tech',
        cell: (info) => <TechBadge tech={info.getValue()} compact />,
      }),
      columnHelper.accessor('ciState', {
        header: 'CI (main)',
        sortFn: (a, b) =>
          (CI_SORT_WEIGHT[a.original.ciState] ?? 9) -
          (CI_SORT_WEIGHT[b.original.ciState] ?? 9),
        cell: (info) => {
          const r = info.row.original
          return (
            <div className="flex flex-col gap-1">
              <CiStatusBadge state={r.ciState} />
              {r.workflows.length > 0 && (
                <div className="flex flex-wrap gap-1">
                  {r.workflows.slice(0, 3).map((wf) => {
                    const fail =
                      wf.conclusion === 'FAILURE' || wf.conclusion === 'TIMED_OUT'
                    const running =
                      wf.status === 'IN_PROGRESS' || wf.status === 'QUEUED'
                    return (
                      <a
                        key={wf.id}
                        href={wf.url}
                        target="_blank"
                        rel="noreferrer"
                        onClick={(e) => e.stopPropagation()}
                        title={`${wf.workflowName} #${wf.runNumber} (${wf.conclusion ?? wf.status})`}
                        className={cn(
                          'max-w-[96px] truncate rounded px-1 py-0.2 font-mono text-[10px] hover:underline',
                          fail
                            ? 'bg-rose-500/15 text-rose-300'
                            : running
                              ? 'bg-amber-500/15 text-amber-300'
                              : 'bg-white/5 text-slate-400',
                        )}
                      >
                        {wf.workflowName}
                      </a>
                    )
                  })}
                </div>
              )}
            </div>
          )
        },
      }),
      columnHelper.accessor((r) => r.latestRelease?.publishedAt ?? '', {
        id: 'release',
        header: 'Release',
        cell: (info) => {
          const rel = info.row.original.latestRelease
          if (!rel) return <span className="text-xs text-slate-600">—</span>
          return (
            <div className="flex flex-col">
              <a
                href={rel.url}
                target="_blank"
                rel="noreferrer"
                onClick={(e) => e.stopPropagation()}
                className="font-mono text-xs font-medium text-sky-300 hover:underline"
              >
                {rel.tagName}
              </a>
              <span className="text-[10px] text-slate-500">
                {formatRelativeTime(rel.publishedAt)}
              </span>
            </div>
          )
        },
      }),
      columnHelper.accessor((r) => r.unreleasedCommits ?? -1, {
        id: 'unreleased',
        header: 'Unreleased',
        cell: (info) => {
          const r = info.row.original
          if (r.unreleasedCommits === null) {
            return <span className="text-xs text-slate-600">—</span>
          }
          if (r.unreleasedCommits === 0) {
            return (
              <span className="font-mono text-[11px] text-emerald-400/70">
                clean
              </span>
            )
          }
          const compareUrl =
            r.latestRelease && r.defaultBranch
              ? `${r.url}/compare/${encodeURIComponent(r.latestRelease.tagName)}...${encodeURIComponent(r.defaultBranch)}`
              : r.url
          return (
            <a
              href={compareUrl}
              target="_blank"
              rel="noreferrer"
              onClick={(e) => e.stopPropagation()}
              className="inline-flex items-center rounded-md border border-amber-500/35 bg-amber-500/15 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-amber-300 hover:bg-amber-500/25"
              title="Compare commits since latest release"
            >
              +{r.unreleasedCommits}
              {r.unreleasedCapped ? '+' : ''}
            </a>
          )
        },
      }),
      columnHelper.accessor((r) => depsByRepo?.[r.key]?.outdatedCount ?? -1, {
        id: 'outdated',
        header: 'Deps',
        cell: (info) => {
          const summary = depsByRepo?.[info.row.original.key]
          if (!summary || summary.totalDirect === 0) {
            return <span className="text-xs text-slate-600">—</span>
          }
          const unchecked = summary.unchecked.length > 0 && (
            <span
              title={`Registry lookup failed for ${summary.unchecked.map((u) => u.name).join(', ')}`}
              className="text-amber-300"
            >
              {summary.unchecked.length}?
            </span>
          )
          if (summary.outdatedCount === 0) {
            return (
              <span className="font-mono text-[11px] text-emerald-400/70">{unchecked || 'ok'}</span>
            )
          }
          return (
            <div className="flex items-center gap-1 font-mono text-[11px]">
              {summary.ownStackOutdatedCount > 0 && (
                <span
                  title="Own-stack dependencies behind latest published version"
                  className="rounded bg-emerald-500/20 px-1.5 py-0.5 font-semibold text-emerald-300"
                >
                  {summary.ownStackOutdatedCount} own
                </span>
              )}
              <span
                className={cn(
                  'rounded px-1.5 py-0.5 font-medium',
                  summary.majorOutdatedCount > 0
                    ? 'bg-amber-500/18 text-amber-300'
                    : 'bg-white/8 text-slate-300',
                )}
              >
                {summary.outdatedCount}
              </span>
              {unchecked}
            </div>
          )
        },
      }),
      columnHelper.accessor('openPrCount', {
        header: 'PRs',
        cell: (info) => {
          const r = info.row.original
          if (r.openPrCount === 0) {
            return <span className="font-mono text-xs text-slate-600">0</span>
          }
          const hasFailingPr = r.openPrs.some(
            (p) => p.ciState === 'FAILURE' || p.ciState === 'ERROR',
          )
          return (
            <span
              className={cn(
                'inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-mono text-xs font-medium',
                hasFailingPr
                  ? 'bg-rose-500/15 text-rose-300'
                  : 'bg-violet-500/15 text-violet-300',
              )}
            >
              <GitPullRequest className="h-3 w-3" />
              {r.openPrCount}
            </span>
          )
        },
      }),
      columnHelper.accessor('openIssueCount', {
        header: 'Issues',
        cell: (info) => {
          const n = info.getValue()
          return (
            <span
              className={cn(
                'font-mono text-xs',
                n > 0 ? 'font-medium text-cyan-300' : 'text-slate-600',
              )}
            >
              {n}
            </span>
          )
        },
      }),
      columnHelper.accessor((r) => r.requiredDeps.length + r.usedBy.length, {
        id: 'deps',
        header: 'Graph',
        cell: (info) => {
          const r = info.row.original
          const hasGraph = r.requiredDeps.length > 0 || r.usedBy.length > 0
          const isFocused = focusedRepoKey === r.key
          if (!hasGraph) {
            return <span className="text-xs text-slate-600">—</span>
          }
          return (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation()
                onFocusTree(r.key)
              }}
              title={`Focus dependency tree of ${r.key} (${r.requiredDeps.length} deps, ${r.usedBy.length} dependents)`}
              className={cn(
                'inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 font-mono text-[11px] transition',
                isFocused
                  ? 'border-sky-400/60 bg-sky-500/25 text-sky-200'
                  : 'border-white/10 bg-white/4 text-slate-300 hover:border-sky-500/40 hover:text-sky-200',
              )}
            >
              <Network className="h-3 w-3 text-sky-400" />
              <span>{r.requiredDeps.length}↓</span>
              <span className="text-slate-600">/</span>
              <span>{r.usedBy.length}↑</span>
            </button>
          )
        },
      }),
      ...(!isServerMirror
        ? [
            columnHelper.accessor((r) => r.local?.dirtyCount ?? -1, {
              id: 'local',
              header: 'Local Git',
              cell: (info) => {
                const loc = info.row.original.local
                if (!loc) {
                  return <span className="text-[11px] text-slate-600">remote only</span>
                }
                return (
                  <div className="flex flex-wrap items-center gap-1 font-mono text-[11px]">
                    <span
                      className={cn(
                        'max-w-[90px] truncate rounded px-1 py-0.2',
                        loc.branch === 'main' || loc.branch === 'master'
                          ? 'bg-white/5 text-slate-400'
                          : 'bg-sky-500/15 text-sky-300',
                      )}
                      title={loc.branch}
                    >
                      {loc.branch}
                    </span>
                    {loc.dirtyCount > 0 && (
                      <span className="rounded bg-amber-500/20 px-1 text-amber-300">
                        *{loc.dirtyCount}
                      </span>
                    )}
                    {loc.ahead > 0 && (
                      <span className="text-emerald-400">↑{loc.ahead}</span>
                    )}
                    {loc.behind > 0 && (
                      <span className="text-rose-400">↓{loc.behind}</span>
                    )}
                  </div>
                )
              },
            }),
          ]
        : []),
      columnHelper.accessor((r) => r.pushedAt ?? '', {
        id: 'pushedAt',
        header: 'Pushed',
        cell: (info) => (
          <span className="whitespace-nowrap font-mono text-[11px] text-slate-400">
            {formatRelativeTime(info.getValue())}
          </span>
        ),
      }),
    ],
    [depsByRepo, focusedRepoKey, isServerMirror, onFocusTree, onSelectStack],
  )

  const table = useLegacyTable({
    data: repos,
    columns,
    state: { sorting },
    onSortingChange: setSorting,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
  })

  if (repos.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center rounded-xl border border-white/8 bg-[#111622] py-16 text-center">
        <p className="text-sm font-medium text-slate-300">No repositories match the active filters</p>
        <p className="mt-1 text-xs text-slate-500">Try clearing a stack, tech, or attention filter.</p>
      </div>
    )
  }

  return (
    <div className="overflow-hidden rounded-xl border border-white/8 bg-[#111622]">
      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-left text-xs">
          <thead>
            {table.getHeaderGroups().map((hg) => (
              <tr key={hg.id} className="border-b border-white/8 bg-[#0e131e]">
                {hg.headers.map((header) => {
                  const sorted = header.column.getIsSorted()
                  return (
                    <th
                      key={header.id}
                      onClick={header.column.getToggleSortingHandler()}
                      className="cursor-pointer select-none whitespace-nowrap px-3 py-2.5 text-[10px] font-semibold uppercase tracking-wider text-slate-400 hover:text-slate-200"
                    >
                      <div className="inline-flex items-center gap-1">
                        {flexRender(header.column.columnDef.header, header.getContext())}
                        {sorted === 'asc' ? (
                          <ArrowUp className="h-3 w-3 text-sky-400" />
                        ) : sorted === 'desc' ? (
                          <ArrowDown className="h-3 w-3 text-sky-400" />
                        ) : (
                          <ArrowUpDown className="h-3 w-3 opacity-30" />
                        )}
                      </div>
                    </th>
                  )
                })}
              </tr>
            ))}
          </thead>
          <tbody className="divide-y divide-white/6">
            {table.getRowModel().rows.map((row) => {
              const r = row.original
              const isSelected = selectedRepoKey === r.key
              return (
                <tr
                  key={row.id}
                  onClick={() => onSelectRepo(r.key)}
                  className={cn(
                    'group cursor-pointer transition',
                    isSelected
                      ? 'bg-sky-500/12'
                      : 'hover:bg-white/[0.03]',
                  )}
                >
                  {row.getVisibleCells().map((cell) => (
                    <td key={cell.id} className="px-3 py-2 align-middle">
                      {flexRender(cell.column.columnDef.cell, cell.getContext())}
                    </td>
                  ))}
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </div>
  )
}
