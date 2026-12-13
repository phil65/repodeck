import {
  Archive,
  Bot,
  EyeOff,
  GitBranch,
  Network,
  Plug,
  RotateCcw,
  Search,
  X,
} from 'lucide-react'
import { cn } from '../lib/utils'
import { TECH_META } from './StatusBadges'
import type {
  AttentionFilter,
  FocusDirection,
  ForgeAccountStatus,
  RepoRecord,
  StackSummary,
  TechTag,
} from '../lib/types'

const ALL_TECHS: TechTag[] = ['python', 'rust', 'ts', 'py+rs', 'rs+ts', 'other']

interface FilterBarProps {
  accounts: ForgeAccountStatus[]
  selectedAccount: string | undefined
  stacks: StackSummary[]
  allRepos: RepoRecord[]
  selectedStack: string | undefined
  selectedTechs: TechTag[]
  focusRepo: string | undefined
  focusDir: FocusDirection
  attention: AttentionFilter[]
  scope: 'workspace' | 'all'
  showArchived: boolean
  query: string
  isServerMirror?: boolean
  onChangeAccount: (accountId: string | undefined) => void
  onChangeStack: (stack: string | undefined) => void
  onToggleTech: (tech: TechTag) => void
  onChangeFocus: (repoKey: string | undefined, dir?: FocusDirection) => void
  onToggleAttention: (a: AttentionFilter) => void
  onChangeScope: (scope: 'workspace' | 'all') => void
  onToggleArchived: () => void
  hiddenCount: number
  onOpenHidden: () => void
  onChangeQuery: (q: string) => void
  onResetAll: () => void
}

export function FilterBar({
  accounts,
  selectedAccount,
  stacks,
  allRepos,
  selectedStack,
  selectedTechs,
  focusRepo,
  focusDir,
  attention,
  scope,
  showArchived,
  query,
  isServerMirror = false,
  onChangeAccount,
  onChangeStack,
  onToggleTech,
  onChangeFocus,
  onToggleAttention,
  onChangeScope,
  onToggleArchived,
  hiddenCount,
  onOpenHidden,
  onChangeQuery,
  onResetAll,
}: FilterBarProps) {
  const hasFilters =
    Boolean(selectedAccount) ||
    Boolean(selectedStack) ||
    selectedTechs.length > 0 ||
    Boolean(focusRepo) ||
    attention.length > 0 ||
    Boolean(query) ||
    scope === 'all' ||
    showArchived

  // Only list repos that participate in the dependency graph (or all workspace repos) in the focus selector
  const focusableRepos = allRepos
    .filter((r) => r.local || r.requiredDeps.length > 0 || r.usedBy.length > 0)
    .slice()
    .sort((a, b) => a.key.localeCompare(b.key))

  // Compute live tech counts within current scope (before tech filter)
  const scopedRepos = allRepos.filter((r) => {
    if (scope === 'workspace' && !r.local) return false
    if (!showArchived && r.isArchived) return false
    return true
  })

  const techCounts = new Map<TechTag, number>()
  for (const r of scopedRepos) {
    techCounts.set(r.tech, (techCounts.get(r.tech) ?? 0) + 1)
  }

  return (
    <div className="space-y-2.5 rounded-xl border border-white/8 bg-[#111622] p-3">
      {/* Row 1: Search, Focus Package Tree, Scope & Reset */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-[200px] flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
          <input
            type="text"
            value={query}
            onChange={(e) => onChangeQuery(e.target.value)}
            placeholder="Filter repos, descriptions, topics..."
            className="w-full rounded-lg border border-white/10 bg-[#0b0e14] py-1.5 pl-8 pr-7 text-xs text-slate-100 placeholder:text-slate-500 focus:border-sky-500/50 focus:outline-none"
          />
          {query && (
            <button
              type="button"
              onClick={() => onChangeQuery('')}
              className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-300"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        {/* Dependency tree focus selector */}
        <div className="flex items-center gap-1 rounded-lg border border-white/10 bg-[#0b0e14] px-2 py-1">
          <Network className="h-3.5 w-3.5 shrink-0 text-sky-400" />
          <select
            value={focusRepo ?? ''}
            onChange={(e) => onChangeFocus(e.target.value || undefined, focusDir)}
            aria-label="Focus package dependency tree"
            className="bg-transparent text-xs text-slate-200 focus:outline-none"
          >
            <option value="" className="bg-[#111622]">
              Dep tree focus: Any package
            </option>
            {focusableRepos.map((r) => (
              <option key={r.key} value={r.key} className="bg-[#111622]">
                {r.key} ({r.requiredDeps.length}↓ / {r.usedBy.length}↑)
              </option>
            ))}
          </select>

          {focusRepo && (
            <>
              <div className="mx-1 h-3.5 w-px bg-white/10" />
              {(['both', 'upstream', 'downstream'] as FocusDirection[]).map((d) => (
                <button
                  key={d}
                  type="button"
                  onClick={() => onChangeFocus(focusRepo, d)}
                  className={cn(
                    'rounded px-1.5 py-0.5 text-[10px] font-medium capitalize transition',
                    focusDir === d
                      ? 'bg-sky-500/25 text-sky-200'
                      : 'text-slate-400 hover:text-slate-200',
                  )}
                >
                  {d === 'upstream' ? 'Deps ↓' : d === 'downstream' ? 'Users ↑' : 'Full tree'}
                </button>
              ))}
              <button
                type="button"
                onClick={() => onChangeFocus(undefined)}
                title="Clear package focus"
                className="ml-0.5 rounded p-0.5 text-slate-400 hover:bg-white/10 hover:text-slate-200"
              >
                <X className="h-3 w-3" />
              </button>
            </>
          )}
        </div>

        {/* Scope toggle: Local workspace vs All GitHub */}
        <div className="inline-flex rounded-lg border border-white/10 bg-[#0b0e14] p-0.5 text-[11px]">
          <button
            type="button"
            onClick={() => onChangeScope('workspace')}
            className={cn(
              'rounded-md px-2 py-1 font-medium transition',
              scope === 'workspace'
                ? 'bg-white/12 text-white'
                : 'text-slate-400 hover:text-slate-200',
            )}
          >
            {isServerMirror ? 'Mirrored' : 'Workspace'}
          </button>
          <button
            type="button"
            onClick={() => onChangeScope('all')}
            className={cn(
              'rounded-md px-2 py-1 font-medium transition',
              scope === 'all'
                ? 'bg-white/12 text-white'
                : 'text-slate-400 hover:text-slate-200',
            )}
          >
            All GitHub
          </button>
        </div>

        <button
          type="button"
          onClick={onToggleArchived}
          className={cn(
            'inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-medium transition',
            showArchived
              ? 'border-amber-500/40 bg-amber-500/15 text-amber-200'
              : 'border-white/10 bg-[#0b0e14] text-slate-400 hover:text-slate-200',
          )}
        >
          <Archive className="h-3 w-3" />
          Archived
        </button>

        <button
          type="button"
          onClick={onOpenHidden}
          title="Choose repos to leave out of RepoDeck"
          className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-[#0b0e14] px-2 py-1 text-[11px] font-medium text-slate-400 transition hover:text-slate-200"
        >
          <EyeOff className="h-3 w-3" />
          Hidden{hiddenCount > 0 && ` (${hiddenCount})`}
        </button>

        {hasFilters && (
          <button
            type="button"
            onClick={onResetAll}
            className="inline-flex items-center gap-1 rounded-lg border border-white/10 px-2 py-1 text-[11px] font-medium text-slate-300 hover:border-white/20 hover:bg-white/5"
          >
            <RotateCcw className="h-3 w-3" />
            Reset
          </button>
        )}
      </div>

      {/* Row 2: Accounts (when multiple), Product Stacks + Tech/Bindings + Behind filter */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-white/6 pt-2.5 text-xs">
        {accounts.filter((a) => a.enabled).length > 1 && (
          <>
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                Account
              </span>
              <button
                type="button"
                onClick={() => onChangeAccount(undefined)}
                className={cn(
                  'rounded-md border px-2 py-0.5 text-[11px] font-medium transition',
                  !selectedAccount
                    ? 'border-sky-500/40 bg-sky-500/20 text-sky-200'
                    : 'border-white/8 bg-[#0b0e14] text-slate-400 hover:text-slate-200',
                )}
              >
                All
              </button>
              {accounts
                .filter((a) => a.enabled)
                .map((acct) => {
                  const active = selectedAccount === acct.id
                  const count = scopedRepos.filter((r) => r.accountId === acct.id).length
                  return (
                    <button
                      key={acct.id}
                      type="button"
                      onClick={() => onChangeAccount(active ? undefined : acct.id)}
                      className={cn(
                        'inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium transition',
                        active
                          ? 'border-sky-500/50 bg-sky-500/20 text-sky-200'
                          : 'border-white/8 bg-[#0b0e14] text-slate-300 hover:border-white/15 hover:text-white',
                      )}
                    >
                      {acct.label}
                      <span className="font-mono text-[10px] text-slate-500">{count}</span>
                    </button>
                  )
                })}
            </div>
            <div className="hidden h-4 w-px bg-white/10 sm:block" />
          </>
        )}

        {/* Stacks */}
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
            Stack
          </span>
          <button
            type="button"
            onClick={() => onChangeStack(undefined)}
            className={cn(
              'rounded-md border px-2 py-0.5 text-[11px] font-medium transition',
              !selectedStack
                ? 'border-sky-500/40 bg-sky-500/20 text-sky-200'
                : 'border-white/8 bg-[#0b0e14] text-slate-400 hover:text-slate-200',
            )}
          >
            All
          </button>
          {stacks.map((s) => {
            const count = scopedRepos.filter((r) => r.stacks.includes(s.id)).length
            if (count === 0) return null
            const active = selectedStack === s.id
            return (
              <button
                key={s.id}
                type="button"
                onClick={() => onChangeStack(active ? undefined : s.id)}
                className={cn(
                  'inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium transition',
                  active
                    ? 'border-emerald-500/50 bg-emerald-500/20 text-emerald-200'
                    : 'border-white/8 bg-[#0b0e14] text-slate-300 hover:border-white/15 hover:text-white',
                )}
              >
                {s.label}
                <span className="font-mono text-[10px] text-slate-500">{count}</span>
              </button>
            )
          })}
        </div>

        <div className="hidden h-4 w-px bg-white/10 sm:block" />

        {/* Tech / Language bindings */}
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
            Tech
          </span>
          {ALL_TECHS.map((t) => {
            const count = techCounts.get(t) ?? 0
            if (count === 0) return null
            const active = selectedTechs.includes(t)
            const meta = TECH_META[t]
            return (
              <button
                key={t}
                type="button"
                onClick={() => onToggleTech(t)}
                className={cn(
                  'inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11px] font-medium transition',
                  active
                    ? meta.className + ' ring-1 ring-white/25'
                    : 'border-white/8 bg-[#0b0e14] text-slate-300 hover:border-white/15 hover:text-white',
                )}
              >
                <span
                  className="h-1.5 w-1.5 rounded-full"
                  style={{ backgroundColor: meta.dotColor }}
                />
                {meta.label}
                <span className="font-mono text-[10px] text-slate-500">{count}</span>
              </button>
            )
          })}
        </div>

        {!isServerMirror && (
          <>
            <div className="hidden h-4 w-px bg-white/10 sm:block" />

            {/* Quick local behind filter */}
            <button
              type="button"
              onClick={() => onToggleAttention('behind')}
              className={cn(
                'inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium transition',
                attention.includes('behind')
                  ? 'border-amber-500/50 bg-amber-500/20 text-amber-200'
                  : 'border-white/8 bg-[#0b0e14] text-slate-400 hover:text-slate-200',
              )}
            >
              <GitBranch className="h-3 w-3" />
              Behind origin
            </button>
          </>
        )}

        <button
          type="button"
          onClick={() => onToggleAttention('agents')}
          title="No AGENTS.md, or instructions and skills that not every agent finds"
          className={cn(
            'inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium transition',
            attention.includes('agents')
              ? 'border-amber-500/50 bg-amber-500/20 text-amber-200'
              : 'border-white/8 bg-[#0b0e14] text-slate-400 hover:text-slate-200',
          )}
        >
          <Bot className="h-3 w-3" />
          Agent setup
        </button>

        <button
          type="button"
          onClick={() => onToggleAttention('mcp')}
          title="Repos that provide an MCP server (server.json in the root)"
          className={cn(
            'inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium transition',
            attention.includes('mcp')
              ? 'border-sky-500/50 bg-sky-500/20 text-sky-200'
              : 'border-white/8 bg-[#0b0e14] text-slate-400 hover:text-slate-200',
          )}
        >
          <Plug className="h-3 w-3" />
          MCP server
        </button>
      </div>
    </div>
  )
}
