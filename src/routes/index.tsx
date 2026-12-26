import { useMemo, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { createFileRoute } from '@tanstack/react-router'
import {
  Activity,
  AlertTriangle,
  Bot,
  CircleDot,
  FlaskConical,
  Clock,
  Cloud,
  FolderGit2,
  Gauge,
  GitBranch,
  GitPullRequest,
  Layers,
  LayoutGrid,
  Network,
  Package,
  Play,
  Radar,
  RefreshCw,
  Server,
  Tag,
} from 'lucide-react'
import { AccountsModal } from '../components/AccountsModal'
import { CiRunsFeedView, IssuesFeedView, PrFeedView, ReleasesFeedView } from '../components/ActivityFeeds'
import { ActivityTimelineView } from '../components/ActivityTimelineView'
import { BumpView } from '../components/BumpView'
import { DepGraphView } from '../components/DepGraphView'
import { DepsView } from '../components/DepsView'
import { DispatchModal } from '../components/DispatchModal'
import { EvalsView } from '../components/EvalsView'
import { FilterBar } from '../components/FilterBar'
import { GitWorkbench } from '../components/GitWorkbench'
import { HiddenReposModal } from '../components/HiddenReposModal'
import { KpiStrip } from '../components/KpiStrip'
import { QuotaQueueView } from '../components/QuotaQueueView'
import { RepoTable } from '../components/RepoTable'
import { RepoView } from '../components/RepoView'
import { RunDrawer } from '../components/RunDrawer'
import { RunnersModal } from '../components/RunnersModal'
import { WatchersView } from '../components/WatchersView'
import { WorkspacesModal } from '../components/WorkspacesModal'
import {
  getActivitySnapshot,
  getCachedDashboardSnapshot,
  getDashboardSnapshot,
  getRepoDetail,
} from '../functions/dashboard'
import { repoDetailQuery } from '../lib/forge-data'
import { getOutdatedDepsSnapshot } from '../functions/deps'
import { getQuotaOverviewFn, getWorkQueueFn, markQueueItemStatusFn } from '../functions/quota'
import { getAgentRunsFn, getRunners } from '../functions/runners'
import { getWatchersSnapshot } from '../functions/watchers'
import { getFocusedRepoKeys } from '../lib/graph'
import { formatDurationCompact } from '../lib/quota-policy'
import { needsLocalCheck } from '../lib/local-git'
import { dashboardSearchSchema } from '../lib/types'
import { cn, formatRelativeTime, parseCsvParam, toCsvParam } from '../lib/utils'
import type { DispatchDraft } from '../lib/runner-types'
import type { AttentionFilter, DashboardSearch, DashboardView, FocusDirection, TechTag } from '../lib/types'

export const Route = createFileRoute('/')({
  validateSearch: (search) => dashboardSearchSchema.parse(search),
  loader: async ({ context }) => {
    // Non-blocking SSR: seed immediately from disk cache if present (SWR refreshes in background);
    // on a brand-new cold cache, render the shell immediately instead of stalling HTML TTFB.
    const cached = await getCachedDashboardSnapshot()
    if (cached) {
      context.queryClient.setQueryData(['dashboard-snapshot'], cached)
    }
  },
  component: DashboardPage,
})

function DashboardPage() {
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  const queryClient = useQueryClient()
  const [isForceRefreshing, setIsForceRefreshing] = useState(false)
  const [accountsOpen, setAccountsOpen] = useState(false)
  const [workspacesOpen, setWorkspacesOpen] = useState(false)
  const [hiddenReposOpen, setHiddenReposOpen] = useState(false)
  const [runnersOpen, setRunnersOpen] = useState(false)
  const [dispatchDraft, setDispatchDraft] = useState<DispatchDraft | null>(null)
  const [runDrawerOpen, setRunDrawerOpen] = useState(false)
  const [activeRunId, setActiveRunId] = useState<string | null>(null)

  const runnersQuery = useQuery({
    queryKey: ['runners-list'],
    queryFn: () => getRunners(),
    staleTime: 60_000,
  })

  const agentRunsQuery = useQuery({
    queryKey: ['agent-runs'],
    queryFn: () => getAgentRunsFn(),
    staleTime: 15_000,
  })

  const activeRunsCount = useMemo(
    () =>
      (agentRunsQuery.data ?? []).filter(
        (r) => r.status === 'starting' || r.status === 'running' || r.status === 'waiting',
      ).length,
    [agentRunsQuery.data],
  )

  const snapshotQuery = useQuery({
    queryKey: ['dashboard-snapshot'],
    queryFn: () => getDashboardSnapshot({ data: { force: false } }),
    staleTime: 60_000,
  })

  const watchersQuery = useQuery({
    queryKey: ['watchers-snapshot'],
    queryFn: () => getWatchersSnapshot({ data: { force: false } }),
    staleTime: 5 * 60_000,
  })

  const depsQuery = useQuery({
    queryKey: ['outdated-deps-snapshot'],
    queryFn: () => getOutdatedDepsSnapshot({ data: { force: false } }),
    staleTime: 10 * 60_000,
  })

  const quotaQuery = useQuery({
    queryKey: ['quota-overview'],
    queryFn: () => getQuotaOverviewFn({ data: { refresh: false } }),
    staleTime: 60_000,
  })

  const workQueueQuery = useQuery({
    queryKey: ['work-queue'],
    queryFn: () => getWorkQueueFn(),
    staleTime: 30_000,
  })

  const primaryQuotaVerdict = useMemo(() => {
    const verdicts = quotaQuery.data?.verdicts ?? []
    return (
      verdicts.find((v) => v.state === 'surplus_ready') ??
      verdicts.find((v) => v.state === 'exhausted') ??
      verdicts.find((v) => v.state === 'blocked_short_window') ??
      verdicts.find((v) => v.shortWindow || v.longWindow) ??
      null
    )
  }, [quotaQuery.data?.verdicts])

  const queuedWorkCount = useMemo(
    () => (workQueueQuery.data?.items ?? []).filter((i) => i.status === 'queued').length,
    [workQueueQuery.data?.items],
  )

  const activeView: DashboardView = search.view ?? 'overview'

  const activityQuery = useQuery({
    queryKey: ['activity-snapshot'],
    queryFn: () => getActivitySnapshot({ data: { force: false } }),
    enabled: activeView === 'activity' || Boolean(search.repo),
    staleTime: 2 * 60_000,
    // CI runs move; the server's GitHub caches keep their own TTLs
    refetchInterval: 60_000,
  })

  const snapshot = snapshotQuery.data
  const watchersSnapshot = watchersQuery.data
  const depsSnapshot = depsQuery.data
  const activitySnapshot = activityQuery.data

  const updateSearch = (patch: Partial<DashboardSearch>, options: { replace?: boolean } = {}) => {
    const replace = options.replace ?? true
    if (!replace) {
      const changed = (Object.keys(patch) as Array<keyof DashboardSearch>).some((key) => search[key] !== patch[key])
      if (!changed) return
    }
    navigate({
      search: (prev) => ({
        ...prev,
        ...patch,
      }),
      replace,
    })
  }

  const pushSearch = (patch: Partial<DashboardSearch>) => updateSearch(patch, { replace: false })
  const openRepo = (repoKey: string) => pushSearch({ repo: repoKey })

  const isServerMirror = snapshot?.isServerMirror ?? false
  // Every view works on `allRepos`; hidden repos are only in the dialog that manages them.
  const reposWithHidden = useMemo(() => snapshot?.repos ?? [], [snapshot?.repos])
  const allRepos = useMemo(() => reposWithHidden.filter((r) => !r.isHidden), [reposWithHidden])
  const hasLocalRepos = useMemo(() => allRepos.some((r) => r.local), [allRepos])
  const defaultScope: 'workspace' | 'all' = isServerMirror && !hasLocalRepos ? 'all' : 'workspace'

  const scope = search.scope ?? defaultScope
  const showArchived = search.archived ?? false
  const showBots = search.bots ?? false
  const focusDir: FocusDirection = search.dir ?? 'both'
  const queryText = search.q ?? ''

  const selectedTechs = useMemo(() => parseCsvParam(search.tech) as TechTag[], [search.tech])
  const activeAttention = useMemo(() => parseCsvParam(search.attention) as AttentionFilter[], [search.attention])

  const enabledFolders = useMemo(
    () => (snapshot?.workspaceFolders ?? []).filter((f) => f.enabled),
    [snapshot?.workspaceFolders],
  )

  // Step 1: Apply structural filters (scope, archived, stack, tech, dep-tree focus, search text)
  const structurallyFilteredRepos = useMemo(() => {
    const focusSet = search.focus ? getFocusedRepoKeys(allRepos, search.focus, focusDir) : null
    const qLower = queryText.trim().toLowerCase()

    return allRepos.filter((r) => {
      if (scope === 'workspace' && !r.local) return false
      if (!showArchived && r.isArchived) return false
      if (search.account && r.accountId !== search.account) return false
      if (search.forge && r.forge !== search.forge) return false
      if (search.stack && !r.stacks.includes(search.stack)) return false
      if (selectedTechs.length > 0 && !selectedTechs.includes(r.tech)) return false
      if (focusSet && !focusSet.has(r.key)) return false
      if (qLower) {
        const hay = [r.key, r.name, r.fullName, r.description ?? '', ...r.topics, ...r.stacks].join(' ').toLowerCase()
        if (!hay.includes(qLower)) return false
      }
      return true
    })
  }, [
    allRepos,
    scope,
    showArchived,
    search.account,
    search.forge,
    search.stack,
    selectedTechs,
    search.focus,
    focusDir,
    queryText,
  ])

  // Step 2: Apply attention filters (failing, unreleased, prs, issues, dirty, behind, agents, mcp)
  const filteredRepos = useMemo(() => {
    if (activeAttention.length === 0) return structurallyFilteredRepos
    return structurallyFilteredRepos.filter((r) =>
      activeAttention.every((att) => {
        switch (att) {
          case 'failing':
            return r.ciState === 'FAILURE' || r.ciState === 'ERROR'
          case 'unreleased':
            return (r.unreleasedCommits ?? 0) > 0
          case 'outdated':
            return (depsSnapshot?.byRepo[r.key]?.outdatedCount ?? 0) > 0
          case 'prs':
            return r.openPrCount > 0
          case 'issues':
            return r.openIssueCount > 0
          case 'dirty':
            return needsLocalCheck(r.local)
          case 'behind':
            return (r.local?.behind ?? 0) > 0
          case 'agents':
            return (r.agentSetup?.warnings.length ?? 0) > 0
          case 'mcp':
            return r.publishedMcp !== null
          default:
            return true
        }
      }),
    )
  }, [structurallyFilteredRepos, activeAttention, depsSnapshot])

  const selectedRepo = useMemo(
    () => (search.repo ? (reposWithHidden.find((r) => r.key === search.repo) ?? null) : null),
    [reposWithHidden, search.repo],
  )

  const selectedRepoNav = useMemo(() => {
    if (!selectedRepo) return { prev: null, next: null, position: null }
    const idx = filteredRepos.findIndex((r) => r.key === selectedRepo.key)
    if (idx === -1) return { prev: null, next: null, position: null }
    return {
      prev: idx > 0 ? filteredRepos[idx - 1].key : null,
      next: idx < filteredRepos.length - 1 ? filteredRepos[idx + 1].key : null,
      position: `${idx + 1} / ${filteredRepos.length}`,
    }
  }, [filteredRepos, selectedRepo])

  const handleForceRefresh = async () => {
    setIsForceRefreshing(true)
    try {
      const fresh = await getDashboardSnapshot({ data: { force: true } })
      queryClient.setQueryData(['dashboard-snapshot'], fresh)
      if (activeView === 'activity' || Boolean(search.repo)) {
        const freshActivity = await getActivitySnapshot({ data: { force: true } })
        queryClient.setQueryData(['activity-snapshot'], freshActivity)
      }
      if (selectedRepo) {
        const { queryKey, data } = repoDetailQuery(fresh.repos.find((r) => r.key === selectedRepo.key) ?? selectedRepo)
        // The page shows the error of a failed request
        await queryClient
          .fetchQuery({ queryKey, queryFn: () => getRepoDetail({ data: { ...data, force: true } }) })
          .catch(() => {})
      }
    } finally {
      setIsForceRefreshing(false)
    }
  }

  const toggleTech = (tech: TechTag) => {
    const next = selectedTechs.includes(tech) ? selectedTechs.filter((t) => t !== tech) : [...selectedTechs, tech]
    updateSearch({ tech: toCsvParam(next) })
  }

  const toggleAttention = (att: AttentionFilter) => {
    const next = activeAttention.includes(att) ? activeAttention.filter((a) => a !== att) : [...activeAttention, att]
    updateSearch({ attention: toCsvParam(next) })
  }

  const prTotal = filteredRepos.reduce((sum, r) => sum + r.openPrCount, 0)
  const issueTotal = filteredRepos.reduce((sum, r) => sum + r.openIssueCount, 0)
  const failingCiTotal = filteredRepos.filter((r) => r.ciState === 'FAILURE' || r.ciState === 'ERROR').length
  const unreleasedTotal = filteredRepos.filter((r) => (r.unreleasedCommits ?? 0) > 0).length

  const filteredKeySet = useMemo(() => new Set(filteredRepos.map((r) => r.key)), [filteredRepos])
  const driftedWatchersTotal = useMemo(
    () =>
      (watchersSnapshot?.watchers ?? []).filter(
        (w) => filteredKeySet.has(w.repoKey) && (w.status === 'drifted' || w.status === 'overdue'),
      ).length,
    [watchersSnapshot?.watchers, filteredKeySet],
  )

  const outdatedDepsTotal = useMemo(() => {
    if (!depsSnapshot) return 0
    let sum = 0
    for (const r of filteredRepos) {
      sum += depsSnapshot.byRepo[r.key]?.outdatedCount ?? 0
    }
    return sum
  }, [depsSnapshot, filteredRepos])

  const ownOutdatedDepsTotal = useMemo(() => {
    if (!depsSnapshot) return 0
    let sum = 0
    for (const r of filteredRepos) {
      sum += depsSnapshot.byRepo[r.key]?.ownStackOutdatedCount ?? 0
    }
    return sum
  }, [depsSnapshot, filteredRepos])

  const localRepos = useMemo(() => allRepos.filter((r) => Boolean(r.local)), [allRepos])
  const bumpRepos = useMemo(() => localRepos.filter((r) => !r.isArchived && !r.isHidden), [localRepos])
  const dirtyReposCount = useMemo(() => localRepos.filter((r) => (r.local?.dirtyCount ?? 0) > 0).length, [localRepos])

  const tabs: Array<{
    id: DashboardView
    label: string
    icon: React.ReactNode
    badge?: number
    badgeTone?: string
  }> = [
    {
      id: 'overview',
      label: 'Overview',
      icon: <LayoutGrid className="h-3.5 w-3.5" />,
      badge: filteredRepos.length,
    },
    {
      id: 'activity',
      label: 'Activity',
      icon: <Clock className="h-3.5 w-3.5" />,
    },
    ...(!isServerMirror
      ? [
          {
            id: 'git' as const,
            label: 'Git',
            icon: <GitBranch className="h-3.5 w-3.5" />,
            badge: dirtyReposCount > 0 ? dirtyReposCount : undefined,
            badgeTone: 'bg-amber-500/20 text-amber-300',
          },
        ]
      : []),
    {
      id: 'quota',
      label: 'Quota',
      icon: <Gauge className="h-3.5 w-3.5" />,
      badge: queuedWorkCount > 0 ? queuedWorkCount : undefined,
      badgeTone:
        primaryQuotaVerdict?.state === 'surplus_ready'
          ? 'bg-emerald-500/25 text-emerald-200'
          : 'bg-sky-500/20 text-sky-300',
    },
    {
      id: 'graph',
      label: 'Dep Graph',
      icon: <Network className="h-3.5 w-3.5" />,
    },
    {
      id: 'deps',
      label: 'Deps',
      icon: <Package className="h-3.5 w-3.5" />,
      badge: outdatedDepsTotal > 0 ? outdatedDepsTotal : undefined,
      badgeTone: ownOutdatedDepsTotal > 0 ? 'bg-emerald-500/20 text-emerald-300' : 'bg-amber-500/20 text-amber-300',
    },
    {
      id: 'watchers',
      label: 'Watchers',
      icon: <Radar className="h-3.5 w-3.5" />,
      badge: driftedWatchersTotal > 0 ? driftedWatchersTotal : undefined,
      badgeTone: 'bg-amber-500/20 text-amber-300',
    },
    {
      id: 'prs',
      label: 'PRs',
      icon: <GitPullRequest className="h-3.5 w-3.5" />,
      badge: prTotal,
      badgeTone: prTotal > 0 ? 'bg-violet-500/20 text-violet-300' : undefined,
    },
    {
      id: 'ci',
      label: 'CI Runs',
      icon: <Activity className="h-3.5 w-3.5" />,
      badge: failingCiTotal > 0 ? failingCiTotal : undefined,
      badgeTone: 'bg-rose-500/25 text-rose-300',
    },
    {
      id: 'releases',
      label: 'Releases',
      icon: <Tag className="h-3.5 w-3.5" />,
      badge: unreleasedTotal > 0 ? unreleasedTotal : undefined,
      badgeTone: 'bg-amber-500/20 text-amber-300',
    },
    {
      id: 'issues',
      label: 'Issues',
      icon: <CircleDot className="h-3.5 w-3.5" />,
      badge: issueTotal > 0 ? issueTotal : undefined,
      badgeTone: 'bg-cyan-500/20 text-cyan-300',
    },
    // A server shows the results synced from a laptop, read-only (docs/evals.md, "Remote")
    { id: 'evals' as const, label: 'Evals', icon: <FlaskConical className="h-3.5 w-3.5" /> },
  ]

  const isBumpView = activeView === 'deps' && search.deps === 'bump' && !isServerMirror
  // These fill the window below the header, however many lines that has, and scroll in their panes
  const isFullHeight = !selectedRepo && ((activeView === 'git' && !isServerMirror) || isBumpView)

  return (
    <div className={cn('bg-[#0b0e14] text-slate-100', isFullHeight ? 'flex h-dvh flex-col' : 'min-h-screen')}>
      {/* Top Navbar */}
      <header className="sticky top-0 z-30 border-b border-white/8 bg-[#0b0e14]/90 backdrop-blur-md">
        <div className="mx-auto flex max-w-[1600px] flex-wrap items-center justify-between gap-3 px-4 py-2.5 sm:px-6">
          {/* Brand */}
          <div className="flex items-center gap-3">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-gradient-to-br from-sky-500 to-indigo-600 shadow-lg shadow-sky-500/20">
              <Layers className="h-4 w-4 text-white" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <span className="text-sm font-bold tracking-tight text-white">RepoDeck</span>
                {snapshot?.githubUser && (
                  <span className="rounded bg-white/8 px-1.5 py-0.5 font-mono text-[10px] text-sky-300">
                    @{snapshot.githubUser}
                  </span>
                )}
                {isServerMirror && (
                  <span
                    className="inline-flex items-center gap-1 rounded bg-sky-500/15 px-1.5 py-0.5 font-mono text-[10px] text-sky-300 ring-1 ring-sky-400/30"
                    title="Running in server mirror mode (shallow origin/main clones; local disk actions hidden)"
                  >
                    <Cloud className="h-2.5 w-2.5" />
                    server mirror
                  </span>
                )}
              </div>
              {isServerMirror ? (
                <p className="hidden font-mono text-[10px] text-slate-500 sm:block">
                  shallow origin/main mirror · dispatch via ACP / T3
                </p>
              ) : (
                <p
                  className="hidden max-w-[260px] truncate font-mono text-[10px] text-slate-500 sm:block"
                  title={enabledFolders.map((f) => f.path).join('\n') || snapshot?.workspaceRoot}
                >
                  {enabledFolders.length > 1
                    ? `${enabledFolders[0].path} +${enabledFolders.length - 1} more`
                    : (enabledFolders[0]?.path ?? snapshot?.workspaceRoot ?? 'loading workspace...')}
                </p>
              )}
            </div>
          </div>

          {/* View Tabs */}
          <nav className="flex flex-wrap items-center gap-1 rounded-xl border border-white/8 bg-[#111622] p-1">
            {tabs.map((tab) => {
              const active = !selectedRepo && activeView === tab.id
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() =>
                    pushSearch({
                      view: tab.id === 'overview' ? undefined : tab.id,
                      repo: undefined,
                    })
                  }
                  className={cn(
                    'inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition',
                    active
                      ? 'bg-sky-500/20 text-sky-200 shadow-sm'
                      : 'text-slate-400 hover:bg-white/5 hover:text-slate-200',
                  )}
                >
                  {tab.icon}
                  <span>{tab.label}</span>
                  {tab.badge !== undefined && (
                    <span
                      className={cn(
                        'rounded-full px-1.5 py-0.2 font-mono text-[10px]',
                        tab.badgeTone ?? 'bg-white/8 text-slate-400',
                      )}
                    >
                      {tab.badge}
                    </span>
                  )}
                </button>
              )
            })}
          </nav>

          {/* Status & Refresh */}
          <div className="flex items-center gap-2 text-[11px]">
            {primaryQuotaVerdict && (
              <button
                type="button"
                onClick={() => pushSearch({ view: 'quota', repo: undefined })}
                title={`${primaryQuotaVerdict.runnerLabel}: ${primaryQuotaVerdict.summary}`}
                className={cn(
                  'hidden items-center gap-1.5 rounded-lg border px-2.5 py-1.5 font-mono text-[11px] transition xl:inline-flex',
                  primaryQuotaVerdict.state === 'surplus_ready'
                    ? 'border-emerald-500/35 bg-emerald-500/15 text-emerald-200 hover:bg-emerald-500/25'
                    : primaryQuotaVerdict.state === 'exhausted'
                      ? 'border-rose-500/35 bg-rose-500/15 text-rose-200 hover:bg-rose-500/25'
                      : primaryQuotaVerdict.state === 'blocked_short_window'
                        ? 'border-amber-500/35 bg-amber-500/15 text-amber-200 hover:bg-amber-500/25'
                        : 'border-white/10 bg-[#111622] text-slate-200 hover:border-white/20',
                )}
              >
                <span
                  className={cn(
                    'h-1.5 w-1.5 rounded-full',
                    primaryQuotaVerdict.state === 'surplus_ready'
                      ? 'bg-emerald-400'
                      : primaryQuotaVerdict.state === 'exhausted'
                        ? 'bg-rose-400'
                        : primaryQuotaVerdict.state === 'blocked_short_window'
                          ? 'bg-amber-400'
                          : 'bg-sky-400',
                  )}
                />
                {primaryQuotaVerdict.shortWindow && (
                  <span>5h {Math.round(primaryQuotaVerdict.shortWindow.usedPercent)}%</span>
                )}
                {primaryQuotaVerdict.shortWindow && primaryQuotaVerdict.longWindow && (
                  <span className="text-slate-500">·</span>
                )}
                {primaryQuotaVerdict.longWindow && (
                  <span>
                    7d {Math.round(primaryQuotaVerdict.longWindow.usedPercent)}%
                    {primaryQuotaVerdict.longWindow.hoursToReset != null
                      ? ` (${formatDurationCompact(primaryQuotaVerdict.longWindow.hoursToReset)})`
                      : ''}
                  </span>
                )}
              </button>
            )}
            <button
              type="button"
              onClick={() => setRunDrawerOpen(true)}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition',
                activeRunsCount > 0
                  ? 'border-violet-500/40 bg-violet-500/20 text-violet-100 hover:bg-violet-500/30'
                  : 'border-white/10 bg-[#111622] text-slate-200 hover:border-white/20 hover:bg-white/10',
              )}
              title="Open Agent Runs monitor (ACP & T3 Network)"
            >
              <Play className="h-3.5 w-3.5 text-violet-400" />
              <span>Runs</span>
              {(agentRunsQuery.data?.length ?? 0) > 0 && (
                <span
                  className={cn(
                    'rounded-full px-1.5 font-mono text-[10px]',
                    activeRunsCount > 0 ? 'bg-violet-400/30 text-violet-100' : 'bg-white/10 text-slate-400',
                  )}
                >
                  {activeRunsCount > 0 ? activeRunsCount : agentRunsQuery.data?.length}
                </span>
              )}
            </button>
            <button
              type="button"
              onClick={() => setRunnersOpen(true)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-[#111622] px-2.5 py-1.5 text-xs font-medium text-slate-200 transition hover:border-white/20 hover:bg-white/10"
              title="Configure ACP servers & T3 Network hubs"
            >
              <Bot className="h-3.5 w-3.5 text-violet-400" />
              <span>
                {(runnersQuery.data ?? []).length} runner
                {(runnersQuery.data ?? []).length === 1 ? '' : 's'}
              </span>
            </button>
            {!isServerMirror && (
              <button
                type="button"
                onClick={() => setWorkspacesOpen(true)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-[#111622] px-2.5 py-1.5 text-xs font-medium text-slate-200 transition hover:border-white/20 hover:bg-white/10"
                title="Manage local dev folders scanned by RepoDeck"
              >
                <FolderGit2 className="h-3.5 w-3.5 text-emerald-400" />
                <span>
                  {enabledFolders.length} folder{enabledFolders.length === 1 ? '' : 's'}
                </span>
              </button>
            )}
            <button
              type="button"
              onClick={() => setAccountsOpen(true)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-[#111622] px-2.5 py-1.5 text-xs font-medium text-slate-200 transition hover:border-white/20 hover:bg-white/10"
              title="Manage forge providers and accounts"
            >
              <Server className="h-3.5 w-3.5 text-sky-400" />
              <span>
                {(snapshot?.accounts ?? []).filter((a) => a.enabled).length || 1} provider
                {((snapshot?.accounts ?? []).filter((a) => a.enabled).length || 1) === 1 ? '' : 's'}
              </span>
            </button>
            {snapshot?.generatedAt && (
              <span className="hidden text-slate-500 lg:inline">
                {snapshot.fromCache ? 'cached' : 'live'} {formatRelativeTime(snapshot.generatedAt)}
              </span>
            )}
            <button
              type="button"
              onClick={handleForceRefresh}
              disabled={isForceRefreshing || snapshotQuery.isFetching}
              className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/35 bg-sky-500/15 px-2.5 py-1.5 text-xs font-medium text-sky-200 transition hover:bg-sky-500/25 disabled:opacity-50"
            >
              <RefreshCw
                className={cn('h-3.5 w-3.5', (isForceRefreshing || snapshotQuery.isFetching) && 'animate-spin')}
              />
              Sync
            </button>
          </div>
        </div>
      </header>

      {/* Main Content */}
      {selectedRepo ? (
        <RepoView
          repo={selectedRepo}
          backLabel={tabs.find((t) => t.id === activeView)?.label ?? 'Overview'}
          prevRepoKey={selectedRepoNav.prev}
          nextRepoKey={selectedRepoNav.next}
          positionLabel={selectedRepoNav.position}
          watchers={(watchersSnapshot?.watchers ?? []).filter((w) => w.repoKey === selectedRepo.key)}
          runs={(agentRunsQuery.data ?? []).filter((r) => r.repoKey === selectedRepo.key)}
          depsSummary={depsSnapshot?.byRepo[selectedRepo.key] ?? null}
          activitySnapshot={activitySnapshot}
          isActivityLoading={activityQuery.isLoading}
          isServerMirror={isServerMirror}
          mirrorKnown={Boolean(snapshot)}
          disableEscape={
            accountsOpen || workspacesOpen || hiddenReposOpen || runnersOpen || Boolean(dispatchDraft) || runDrawerOpen
          }
          onClose={() => pushSearch({ repo: undefined })}
          onSelectRepo={openRepo}
          onFocusTree={(repoKey) => {
            pushSearch({ focus: repoKey, dir: 'both', repo: undefined })
          }}
          onDispatch={(draft) => setDispatchDraft(draft)}
          onOpenRun={(runId) => {
            setActiveRunId(runId)
            setRunDrawerOpen(true)
          }}
          onOpenInGit={(repoKey) => pushSearch({ view: 'git', gitRepo: repoKey, repo: undefined })}
        />
      ) : activeView === 'git' && !isServerMirror ? (
        <GitWorkbench
          localRepos={localRepos}
          selectedRepoKey={search.gitRepo}
          onSelectRepoKey={(gitRepo) => updateSearch({ gitRepo })}
          onOpenRepoInspector={openRepo}
        />
      ) : isBumpView ? (
        <BumpView
          repos={bumpRepos}
          selectedRepoKey={search.bumpRepo}
          onSelectRepoKey={(bumpRepo) => updateSearch({ bumpRepo })}
          onOpenRepo={openRepo}
          onShowOutdated={() => pushSearch({ deps: undefined, bumpRepo: undefined })}
        />
      ) : (
        <main
          className={cn(
            'mx-auto space-y-4 px-4 py-4 sm:px-6',
            activeView === 'activity' ? 'max-w-none' : 'max-w-[1600px]',
          )}
        >
          {snapshot?.githubError && (
            <div className="flex items-center gap-2 rounded-xl border border-amber-500/35 bg-amber-500/10 px-4 py-2.5 text-xs text-amber-200">
              <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" />
              <span>GitHub sync failed (showing local workspace data): {snapshot.githubError}</span>
            </div>
          )}

          {activeView !== 'quota' && activeView !== 'evals' && (
            <>
              {/* The timeline takes the room the cards would */}
              {activeView !== 'activity' && (
                <KpiStrip
                  repos={structurallyFilteredRepos}
                  activeAttention={activeAttention}
                  isServerMirror={isServerMirror}
                  onToggleAttention={toggleAttention}
                  onClearAttention={() => updateSearch({ attention: undefined })}
                />
              )}

              <FilterBar
                accounts={snapshot?.accounts ?? []}
                selectedAccount={search.account}
                stacks={snapshot?.stacks ?? []}
                allRepos={allRepos}
                selectedStack={search.stack}
                selectedTechs={selectedTechs}
                focusRepo={search.focus}
                focusDir={focusDir}
                attention={activeAttention}
                scope={scope}
                showArchived={showArchived}
                query={queryText}
                isServerMirror={isServerMirror}
                onChangeAccount={(account) => updateSearch({ account })}
                onChangeStack={(stack) => updateSearch({ stack })}
                onToggleTech={toggleTech}
                onChangeFocus={(focus, dir) =>
                  updateSearch({
                    focus,
                    dir: focus ? (dir ?? focusDir) : undefined,
                  })
                }
                onToggleAttention={toggleAttention}
                onChangeScope={(nextScope) =>
                  updateSearch({ scope: nextScope === defaultScope ? undefined : nextScope })
                }
                onToggleArchived={() => updateSearch({ archived: !showArchived || undefined })}
                hiddenCount={reposWithHidden.length - allRepos.length}
                onOpenHidden={() => setHiddenReposOpen(true)}
                onChangeQuery={(q) => updateSearch({ q: q || undefined })}
                onResetAll={() =>
                  navigate({
                    search: { view: search.view },
                    replace: true,
                  })
                }
              />
            </>
          )}

          {/* Active View */}
          {activeView === 'quota' && (
            <QuotaQueueView
              quota={quotaQuery.data}
              queue={workQueueQuery.data}
              repos={allRepos}
              isLoadingQuota={quotaQuery.isLoading}
              isLoadingQueue={workQueueQuery.isLoading}
              onDispatch={(draft) => setDispatchDraft(draft)}
              onOpenRun={(runId) => {
                setActiveRunId(runId)
                setRunDrawerOpen(true)
              }}
              onOpenRunnersSettings={() => setRunnersOpen(true)}
            />
          )}
          {activeView === 'overview' &&
            (!snapshot && snapshotQuery.isLoading ? (
              <div className="flex items-center gap-3 rounded-xl border border-white/8 bg-[#111622] px-5 py-8 text-xs text-slate-300">
                <RefreshCw className="h-4 w-4 animate-spin text-sky-400" />
                <span>Syncing workspace and forge repositories for the first time...</span>
              </div>
            ) : (
              <RepoTable
                repos={filteredRepos}
                depsByRepo={depsSnapshot?.byRepo}
                selectedRepoKey={search.repo}
                focusedRepoKey={search.focus}
                isServerMirror={isServerMirror}
                onSelectRepo={openRepo}
                onFocusTree={(repoKey) =>
                  updateSearch({
                    focus: search.focus === repoKey ? undefined : repoKey,
                    dir: search.focus === repoKey ? undefined : 'both',
                  })
                }
                onSelectStack={(stack) => updateSearch({ stack: search.stack === stack ? undefined : stack })}
              />
            ))}

          {activeView === 'activity' && (
            <ActivityTimelineView
              repos={filteredRepos}
              allRepos={allRepos}
              snapshot={activitySnapshot}
              isLoading={activityQuery.isLoading}
              isServerMirror={isServerMirror}
              mirrorKnown={Boolean(snapshot)}
              showBots={showBots}
              onToggleBots={() => updateSearch({ bots: !showBots || undefined })}
              onSelectRepo={openRepo}
              onOpenRun={(runId) => {
                setActiveRunId(runId)
                setRunDrawerOpen(true)
              }}
            />
          )}

          {activeView === 'graph' && (
            <DepGraphView
              repos={filteredRepos}
              selectedRepoKey={search.repo}
              focusedRepoKey={search.focus}
              onSelectRepo={openRepo}
              onFocusTree={(repoKey) =>
                updateSearch({
                  focus: search.focus === repoKey ? undefined : repoKey,
                  dir: search.focus === repoKey ? undefined : 'both',
                })
              }
            />
          )}

          {activeView === 'deps' && (
            <DepsView
              repos={filteredRepos}
              snapshot={depsSnapshot}
              isLoading={depsQuery.isLoading}
              error={
                depsQuery.error
                  ? depsQuery.error instanceof Error
                    ? depsQuery.error.message
                    : String(depsQuery.error)
                  : null
              }
              isServerMirror={isServerMirror}
              onSelectRepo={openRepo}
              onDispatch={(draft) => setDispatchDraft(draft)}
              onShowBump={() => pushSearch({ deps: 'bump' })}
            />
          )}

          {activeView === 'evals' && (
            <EvalsView
              selection={{ experiment: search.exp, run: search.run }}
              isServerMirror={isServerMirror}
              onChange={(next) => pushSearch({ exp: next.experiment, run: next.run })}
            />
          )}

          {activeView === 'watchers' && (
            <WatchersView
              repos={filteredRepos}
              snapshot={watchersSnapshot}
              runs={agentRunsQuery.data ?? []}
              isLoading={watchersQuery.isLoading}
              isServerMirror={isServerMirror}
              onSelectRepo={openRepo}
              onDispatch={(draft) => setDispatchDraft(draft)}
              onOpenRun={(runId) => {
                setActiveRunId(runId)
                setRunDrawerOpen(true)
              }}
            />
          )}

          {activeView === 'prs' && (
            <PrFeedView
              repos={filteredRepos}
              showBots={showBots}
              onToggleBots={() => updateSearch({ bots: !showBots || undefined })}
              accounts={snapshot?.accounts ?? []}
              author={search.author}
              onChangeAuthor={(author) => updateSearch({ author })}
              onSelectRepo={openRepo}
            />
          )}

          {activeView === 'ci' && <CiRunsFeedView repos={filteredRepos} onSelectRepo={openRepo} />}

          {activeView === 'releases' && (
            <ReleasesFeedView repos={filteredRepos} allRepos={allRepos} onSelectRepo={openRepo} />
          )}

          {activeView === 'issues' && (
            <IssuesFeedView
              repos={filteredRepos}
              accounts={snapshot?.accounts ?? []}
              author={search.author}
              onChangeAuthor={(author) => updateSearch({ author })}
              onSelectRepo={openRepo}
            />
          )}
        </main>
      )}

      <WorkspacesModal
        open={workspacesOpen}
        folders={snapshot?.workspaceFolders ?? []}
        onClose={() => setWorkspacesOpen(false)}
      />
      <HiddenReposModal open={hiddenReposOpen} repos={reposWithHidden} onClose={() => setHiddenReposOpen(false)} />
      <AccountsModal open={accountsOpen} accounts={snapshot?.accounts ?? []} onClose={() => setAccountsOpen(false)} />
      <RunnersModal open={runnersOpen} isServerMirror={isServerMirror} onClose={() => setRunnersOpen(false)} />
      <DispatchModal
        draft={dispatchDraft}
        isServerMirror={isServerMirror}
        onClose={() => setDispatchDraft(null)}
        onOpenRunnersSettings={() => setRunnersOpen(true)}
        onLaunched={(run) => {
          const queueItemId = dispatchDraft?.queueItemId
          if (queueItemId) {
            void markQueueItemStatusFn({
              data: { id: queueItemId, status: 'dispatched', lastRunId: run.id },
            }).then(() => {
              queryClient.invalidateQueries({ queryKey: ['work-queue'] })
            })
          }
          setDispatchDraft(null)
          setActiveRunId(run.id)
          setRunDrawerOpen(true)
        }}
      />
      <RunDrawer
        open={runDrawerOpen}
        activeRunId={activeRunId}
        onSelectRun={(id) => setActiveRunId(id)}
        onClose={() => setRunDrawerOpen(false)}
      />
    </div>
  )
}
