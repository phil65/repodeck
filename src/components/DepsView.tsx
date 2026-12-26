import { useMutation, useQueryClient } from '@tanstack/react-query'
import {
  ArrowRight,
  ArrowUpCircle,
  Bot,
  CheckCircle2,
  ExternalLink,
  Layers,
  Lock,
  Package,
  Play,
  RefreshCw,
  X,
  XCircle,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import { getOutdatedDepsSnapshot, triggerDepUpdate, triggerSolverDryRun } from '../functions/deps'
import { buildRepoDispatchDraft, type DispatchDraft } from '../lib/runner-types'
import { DEP_TOOLS, canRaiseLimit } from '../lib/dep-tools'
import { cn } from '../lib/utils'
import { TechBadge } from './StatusBadges'
import type { RepoRecord } from '../lib/types'
import type {
  BumpSeverity,
  DepEcosystem,
  DepGroup,
  DepUpdateMode,
  DepUpdateResult,
  DryRunResult,
  OutdatedDepEntry,
  OutdatedDepsSnapshot,
} from '../server/deps'

type BucketFilter = 'all' | 'own' | 'major' | 'in-range' | 'constrained'
type GroupMode = 'by-repo' | 'by-package'

export function SeverityBadge({
  severity,
  constrained,
  isOwnStack,
}: {
  severity: BumpSeverity
  constrained: boolean
  isOwnStack: boolean
}) {
  return (
    <span className="inline-flex items-center gap-1">
      {isOwnStack && (
        <span className="rounded bg-emerald-500/20 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-emerald-300">
          own
        </span>
      )}
      <span
        className={cn(
          'rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase',
          severity === 'major'
            ? 'bg-rose-500/20 text-rose-300'
            : severity === 'minor'
              ? 'bg-amber-500/18 text-amber-300'
              : severity === 'commit'
                ? 'bg-violet-500/18 text-violet-300'
                : 'bg-sky-500/15 text-sky-300',
        )}
      >
        {severity}
      </span>
      {constrained && (
        <span
          title="Latest version is outside your manifest version constraint"
          className="inline-flex items-center gap-0.5 rounded bg-white/8 px-1 py-0.5 text-[10px] text-slate-400"
        >
          <Lock className="h-2.5 w-2.5" />
          capped
        </span>
      )}
    </span>
  )
}

/** Switches between the list of outdated packages and the Bump view. */
export function DepsViewSwitch({ view, onChange }: { view: 'outdated' | 'bump'; onChange: () => void }) {
  return (
    <div className="inline-flex rounded-md border border-white/10 bg-[#0b0e14] p-0.5 text-[11px]">
      {(['outdated', 'bump'] as const).map((v) => (
        <button
          key={v}
          type="button"
          aria-pressed={view === v}
          onClick={() => view !== v && onChange()}
          className={cn(
            'rounded px-2 py-0.5 font-medium transition',
            view === v ? 'bg-white/12 text-white' : 'text-slate-400 hover:text-slate-200',
          )}
        >
          {v === 'outdated' ? 'Outdated' : 'Bump'}
        </button>
      ))}
    </div>
  )
}

interface DepsViewProps {
  repos: RepoRecord[]
  snapshot: OutdatedDepsSnapshot | undefined
  isLoading: boolean
  error?: string | null
  isServerMirror?: boolean
  onSelectRepo: (repoKey: string) => void
  onDispatch?: (draft: DispatchDraft) => void
  onShowBump: () => void
}

export function DepsView({
  repos,
  snapshot,
  isLoading,
  error = null,
  isServerMirror = false,
  onSelectRepo,
  onDispatch,
  onShowBump,
}: DepsViewProps) {
  const queryClient = useQueryClient()
  const [bucket, setBucket] = useState<BucketFilter>('all')
  const [ecoFilter, setEcoFilter] = useState<DepEcosystem | 'all'>('all')
  const [includeDev, setIncludeDev] = useState(false)
  const [groupMode, setGroupMode] = useState<GroupMode>('by-repo')
  const [isRefreshing, setIsRefreshing] = useState(false)
  const [refreshError, setRefreshError] = useState<string | null>(null)
  const [dryRuns, setDryRuns] = useState<Record<string, DryRunResult>>({})
  const [updateResults, setUpdateResults] = useState<Record<string, DepUpdateResult>>({})

  const repoByKey = useMemo(() => new Map(repos.map((r) => [r.key, r])), [repos])

  const allEntries = useMemo(() => {
    if (!snapshot) return []
    const out: OutdatedDepEntry[] = []
    for (const r of repos) {
      const summary = snapshot.byRepo[r.key]
      if (!summary) continue
      for (const item of summary.outdated) {
        if (!includeDev && (item.group === 'dev' || item.group === 'build')) continue
        out.push(item)
      }
    }
    return out
  }, [snapshot, repos, includeDev])

  // Deps whose registry lookup failed, by `ecosystem:name`: they must not pass as up to date.
  const unchecked = useMemo(() => {
    const out = new Map<string, string>()
    for (const r of repos) {
      for (const u of snapshot?.byRepo[r.key]?.unchecked ?? []) {
        if (!includeDev && (u.group === 'dev' || u.group === 'build')) continue
        if (ecoFilter !== 'all' && u.ecosystem !== ecoFilter) continue
        out.set(`${u.ecosystem}:${u.name.toLowerCase()}`, u.error)
      }
    }
    return out
  }, [snapshot, repos, includeDev, ecoFilter])

  const filteredEntries = useMemo(() => {
    return allEntries.filter((e) => {
      if (ecoFilter !== 'all' && e.ecosystem !== ecoFilter) return false
      if (bucket === 'own' && !e.isOwnStack) return false
      if (bucket === 'major' && e.severity !== 'major') return false
      if (bucket === 'in-range' && e.constrained) return false
      if (bucket === 'constrained' && !e.constrained) return false
      return true
    })
  }, [allEntries, ecoFilter, bucket])

  const groupedByRepo = useMemo(() => {
    const map = new Map<string, OutdatedDepEntry[]>()
    for (const e of filteredEntries) {
      const list = map.get(e.repoKey) ?? []
      list.push(e)
      map.set(e.repoKey, list)
    }
    return [...map.entries()].sort((a, b) => {
      const ownA = a[1].filter((x) => x.isOwnStack).length
      const ownB = b[1].filter((x) => x.isOwnStack).length
      if (ownB !== ownA) return ownB - ownA
      return b[1].length - a[1].length
    })
  }, [filteredEntries])

  const groupedByPackage = useMemo(() => {
    const map = new Map<
      string,
      {
        ecosystem: DepEcosystem
        name: string
        latest: string
        isOwnStack: boolean
        ownRepoKey: string | null
        registryUrl: string
        entries: OutdatedDepEntry[]
      }
    >()
    for (const e of filteredEntries) {
      const k = `${e.ecosystem}:${e.name.toLowerCase()}`
      const cur = map.get(k)
      if (cur) {
        cur.entries.push(e)
      } else {
        map.set(k, {
          ecosystem: e.ecosystem,
          name: e.name,
          latest: e.latest,
          isOwnStack: e.isOwnStack,
          ownRepoKey: e.ownRepoKey,
          registryUrl: e.registryUrl,
          entries: [e],
        })
      }
    }
    return [...map.values()].sort((a, b) => {
      if (a.isOwnStack !== b.isOwnStack) return a.isOwnStack ? -1 : 1
      if (b.entries.length !== a.entries.length) return b.entries.length - a.entries.length
      return a.name.localeCompare(b.name)
    })
  }, [filteredEntries])

  const dryRunMutation = useMutation({
    mutationFn: (vars: { repoKey: string; ecosystem: DepEcosystem }) => triggerSolverDryRun({ data: vars }),
    onSuccess: (res) => {
      setDryRuns((prev) => ({
        ...prev,
        [`${res.repoKey}:${res.ecosystem}`]: res,
      }))
    },
  })

  const updateMutation = useMutation({
    mutationFn: (vars: {
      repoKey: string
      ecosystem: DepEcosystem
      mode?: DepUpdateMode
      packageName?: string
      targetVersion?: string
      group?: DepGroup
    }) => triggerDepUpdate({ data: vars }),
    onSuccess: ({ result, snapshot: fresh }) => {
      setUpdateResults((prev) => ({
        ...prev,
        [`${result.repoKey}:${result.ecosystem}`]: result,
      }))
      if (fresh) {
        queryClient.setQueryData(['outdated-deps-snapshot'], fresh)
      }
      queryClient.invalidateQueries({ queryKey: ['dashboard-snapshot'] })
    },
  })

  const handleForceRefresh = async () => {
    setIsRefreshing(true)
    setRefreshError(null)
    try {
      const fresh = await getOutdatedDepsSnapshot({ data: { force: true } })
      queryClient.setQueryData(['outdated-deps-snapshot'], fresh)
    } catch (err) {
      setRefreshError(err instanceof Error ? err.message : String(err))
    } finally {
      setIsRefreshing(false)
    }
  }

  const ownCount = allEntries.filter((e) => e.isOwnStack).length
  const majorCount = allEntries.filter((e) => e.severity === 'major').length
  const inRangeCount = allEntries.filter((e) => !e.constrained).length
  const constrainedCount = allEntries.filter((e) => e.constrained).length

  return (
    <div className="space-y-4">
      {/* Controls bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-white/8 bg-[#111622] px-4 py-3">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          {!isServerMirror && <DepsViewSwitch view="outdated" onChange={onShowBump} />}
          {(
            [
              ['all', `All (${allEntries.length})`],
              ['own', `Own Stack (${ownCount})`],
              ['in-range', `In-Range (${inRangeCount})`],
              ['major', `Major (${majorCount})`],
              ['constrained', `Capped (${constrainedCount})`],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setBucket(id)}
              className={cn(
                'rounded-md border px-2 py-0.5 text-[11px] font-medium transition',
                bucket === id
                  ? id === 'own'
                    ? 'border-emerald-500/50 bg-emerald-500/20 text-emerald-200'
                    : 'border-sky-500/40 bg-sky-500/20 text-sky-200'
                  : 'border-white/8 bg-[#0b0e14] text-slate-400 hover:text-slate-200',
              )}
            >
              {label}
            </button>
          ))}

          <div className="mx-1 h-4 w-px bg-white/10" />

          {(['all', 'pypi', 'crates', 'npm', 'blood'] as const).map((eco) => (
            <button
              key={eco}
              type="button"
              onClick={() => setEcoFilter(eco)}
              className={cn(
                'rounded-md border px-2 py-0.5 font-mono text-[11px] transition',
                ecoFilter === eco
                  ? 'border-indigo-500/40 bg-indigo-500/20 text-indigo-200'
                  : 'border-white/8 bg-[#0b0e14] text-slate-400 hover:text-slate-200',
              )}
            >
              {eco === 'all' ? 'all registries' : eco}
            </button>
          ))}

          <label className="ml-1 flex cursor-pointer items-center gap-1.5 text-[11px] text-slate-300">
            <input
              type="checkbox"
              checked={includeDev}
              onChange={(e) => setIncludeDev(e.target.checked)}
              className="accent-sky-500"
            />
            Include dev deps
          </label>
        </div>

        <div className="flex items-center gap-2">
          <div className="inline-flex rounded-lg border border-white/10 bg-[#0b0e14] p-0.5 text-[11px]">
            <button
              type="button"
              onClick={() => setGroupMode('by-repo')}
              className={cn(
                'inline-flex items-center gap-1 rounded-md px-2 py-1 font-medium transition',
                groupMode === 'by-repo' ? 'bg-white/12 text-white' : 'text-slate-400',
              )}
            >
              <Layers className="h-3 w-3" />
              By Repo
            </button>
            <button
              type="button"
              onClick={() => setGroupMode('by-package')}
              className={cn(
                'inline-flex items-center gap-1 rounded-md px-2 py-1 font-medium transition',
                groupMode === 'by-package' ? 'bg-white/12 text-white' : 'text-slate-400',
              )}
            >
              <Package className="h-3 w-3" />
              By Package
            </button>
          </div>

          {snapshot && (
            <span className="hidden font-mono text-[10px] text-slate-500 lg:inline">
              {snapshot.uniquePackagesChecked} pkgs · {snapshot.durationMs}ms
            </span>
          )}

          <button
            type="button"
            onClick={handleForceRefresh}
            disabled={isRefreshing || isLoading}
            className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/35 bg-sky-500/15 px-2.5 py-1 text-xs font-medium text-sky-200 hover:bg-sky-500/25 disabled:opacity-50"
          >
            <RefreshCw className={cn('h-3.5 w-3.5', (isRefreshing || isLoading) && 'animate-spin')} />
            Check registries
          </button>
        </div>
      </div>

      {(error || refreshError) && (
        <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-2.5 text-xs text-rose-200">
          Dependency check failed: {refreshError ?? error}
        </div>
      )}

      {unchecked.size > 0 && (
        <div
          className="rounded-xl border border-amber-500/25 bg-amber-500/[0.06] px-4 py-2 text-xs text-amber-200"
          title={[...unchecked].map(([pkg, reason]) => `${pkg}: ${reason}`).join('\n')}
        >
          Could not check {unchecked.size} package(s):{' '}
          <span className="font-mono">{[...unchecked.keys()].slice(0, 6).join(', ')}</span>
          {unchecked.size > 6 && ' and more'}. They may be outdated; check lockfiles or use “Check registries” to try
          again.
        </div>
      )}

      {isLoading && !snapshot ? (
        <div className="rounded-xl border border-white/8 bg-[#111622] py-16 text-center text-xs text-slate-400">
          Checking lockfiles against PyPI, crates.io, npm and Git...
        </div>
      ) : !snapshot ? (
        <div className="rounded-xl border border-white/8 bg-[#111622] py-16 text-center text-xs text-slate-500">
          {error || refreshError ? 'Dependency check did not complete.' : 'No dependency snapshot available yet.'}
        </div>
      ) : filteredEntries.length === 0 ? (
        <div className="rounded-xl border border-white/8 bg-[#111622] py-16 text-center text-xs text-slate-500">
          {unchecked.size > 0
            ? 'No outdated dependencies among the packages that could be checked.'
            : snapshot.uniquePackagesChecked === 0
              ? 'No locked direct dependencies were checked.'
              : 'All direct dependencies in the current filter are up to date.'}
        </div>
      ) : groupMode === 'by-repo' ? (
        <div className="space-y-3">
          {groupedByRepo.map(([repoKey, entries]) => {
            const repo = repoByKey.get(repoKey)
            const ecosystems = [...new Set(entries.map((e) => e.ecosystem))]
            return (
              <div key={repoKey} className="overflow-hidden rounded-xl border border-white/8 bg-[#111622]">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/8 bg-[#0e131e] px-4 py-2.5">
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => onSelectRepo(repoKey)}
                      className="font-mono text-xs font-bold text-sky-300 hover:underline"
                    >
                      {repoKey}
                    </button>
                    {repo && <TechBadge tech={repo.tech} compact />}
                    <span className="font-mono text-[11px] text-slate-400">{entries.length} outdated</span>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {onDispatch && repo && (
                      <button
                        type="button"
                        onClick={() => {
                          const depLines = entries
                            .slice(0, 15)
                            .map(
                              (e) =>
                                `- \`${e.name}\` (${e.ecosystem}/${e.group}): \`${e.locked}\` → \`${e.latest}\` (${e.spec}${e.constrained ? ', capped' : ''})`,
                            )
                            .join('\n')
                          const base = buildRepoDispatchDraft(
                            repo.key,
                            repo.fullName,
                            isServerMirror ? null : (repo.local?.localPath ?? null),
                            repo.url,
                          )
                          onDispatch({
                            ...base,
                            kind: 'deps',
                            title: `Update ${entries.length} outdated dep(s) in ${repo.key}`,
                            prompt: `Update outdated direct dependencies in \`${repo.fullName}\`, run the test suite & typechecks, and verify nothing breaks:\n\n${depLines}`,
                          })
                        }}
                        className="inline-flex items-center gap-1 rounded-md border border-violet-500/35 bg-violet-500/15 px-2 py-1 font-mono text-[10px] font-medium text-violet-200 hover:bg-violet-500/25"
                        title="Dispatch dependency update task to an ACP or T3 Network agent"
                      >
                        <Bot className="h-3 w-3" />
                        Dispatch
                      </button>
                    )}
                    {!isServerMirror &&
                      ecosystems.map((eco) => {
                        const runKey = `${repoKey}:${eco}`
                        const isDryRunning =
                          dryRunMutation.isPending &&
                          dryRunMutation.variables?.repoKey === repoKey &&
                          dryRunMutation.variables?.ecosystem === eco
                        const isUpdatingAll =
                          updateMutation.isPending &&
                          updateMutation.variables?.repoKey === repoKey &&
                          updateMutation.variables?.ecosystem === eco &&
                          !updateMutation.variables?.packageName
                        const toolLabel = DEP_TOOLS[eco].tool
                        return (
                          <div key={eco} className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              disabled={isDryRunning || isUpdatingAll}
                              onClick={() => dryRunMutation.mutate({ repoKey, ecosystem: eco })}
                              className="inline-flex items-center gap-1 rounded-md border border-white/10 bg-white/5 px-2 py-1 font-mono text-[10px] text-slate-300 hover:border-sky-500/40 hover:text-sky-200 disabled:opacity-50"
                              title={`Run ${DEP_TOOLS[eco].dryRun}`}
                            >
                              {isDryRunning ? (
                                <RefreshCw className="h-3 w-3 animate-spin" />
                              ) : (
                                <Play className="h-2.5 w-2.5" />
                              )}
                              dry-run ({toolLabel}){dryRuns[runKey] ? ' ✓' : ''}
                            </button>
                            <button
                              type="button"
                              disabled={isDryRunning || isUpdatingAll}
                              onClick={() =>
                                updateMutation.mutate({
                                  repoKey,
                                  ecosystem: eco,
                                  mode: 'in-range',
                                })
                              }
                              className="inline-flex items-center gap-1 rounded-md border border-emerald-500/35 bg-emerald-500/15 px-2 py-1 font-mono text-[10px] font-medium text-emerald-200 hover:bg-emerald-500/25 disabled:opacity-50"
                              title={`Run ${DEP_TOOLS[eco].update}`}
                            >
                              {isUpdatingAll && updateMutation.variables?.mode === 'in-range' ? (
                                <RefreshCw className="h-3 w-3 animate-spin" />
                              ) : (
                                <ArrowUpCircle className="h-3 w-3" />
                              )}
                              Update ({toolLabel})
                            </button>
                            {eco === 'npm' && (
                              <button
                                type="button"
                                disabled={isDryRunning || isUpdatingAll}
                                onClick={() =>
                                  updateMutation.mutate({
                                    repoKey,
                                    ecosystem: eco,
                                    mode: 'latest',
                                  })
                                }
                                className="inline-flex items-center gap-1 rounded-md border border-amber-500/35 bg-amber-500/15 px-2 py-1 font-mono text-[10px] font-medium text-amber-200 hover:bg-amber-500/25 disabled:opacity-50"
                                title="Run bun update --latest (updates package.json ranges + lockfile)"
                              >
                                {isUpdatingAll && updateMutation.variables?.mode === 'latest' ? (
                                  <RefreshCw className="h-3 w-3 animate-spin" />
                                ) : (
                                  <ArrowUpCircle className="h-3 w-3" />
                                )}
                                --latest
                              </button>
                            )}
                          </div>
                        )
                      })}
                  </div>
                </div>

                {/* Expandable solver dry-run / update output if run */}
                {ecosystems.map((eco) => {
                  const k = `${repoKey}:${eco}`
                  const dry = dryRuns[k]
                  const upd = updateResults[k]
                  return (
                    <div key={eco}>
                      {upd && (
                        <div
                          className={cn(
                            'border-b border-white/8 px-4 py-2.5 text-[11px]',
                            upd.ok ? 'bg-emerald-500/[0.06]' : 'bg-rose-500/[0.08]',
                          )}
                        >
                          <div className="mb-1 flex items-center justify-between gap-2 font-mono text-[10px]">
                            <span
                              className={cn(
                                'flex items-center gap-1.5 font-semibold',
                                upd.ok ? 'text-emerald-300' : 'text-rose-300',
                              )}
                            >
                              {upd.ok ? <CheckCircle2 className="h-3.5 w-3.5" /> : <XCircle className="h-3.5 w-3.5" />}${' '}
                              {upd.cmd} ({upd.durationMs}ms · exit {upd.exitCode})
                            </span>
                            <button
                              type="button"
                              onClick={() =>
                                setUpdateResults((prev) => {
                                  const next = { ...prev }
                                  delete next[k]
                                  return next
                                })
                              }
                              className="rounded p-0.5 text-slate-400 hover:bg-white/10 hover:text-white"
                            >
                              <X className="h-3 w-3" />
                            </button>
                          </div>
                          {upd.changedFiles.length > 0 && (
                            <div className="mb-1 flex flex-wrap gap-1 font-mono text-[10px] text-slate-400">
                              <span>Modified:</span>
                              {upd.changedFiles.slice(0, 6).map((f) => (
                                <span key={f} className="rounded bg-white/8 px-1.5 text-slate-300">
                                  {f}
                                </span>
                              ))}
                            </div>
                          )}
                          <pre className="max-h-48 overflow-auto font-mono text-[11px] text-slate-300">
                            {upd.output || '(completed with no output)'}
                          </pre>
                        </div>
                      )}
                      {dry && (
                        <div className="border-b border-white/8 bg-[#0b0e14] px-4 py-2.5 text-[11px]">
                          <div className="mb-1 flex items-center justify-between font-mono text-[10px] text-slate-400">
                            <span>
                              $ {dry.cmd} ({dry.durationMs}ms · {dry.ok ? 'ok' : `exit ${dry.exitCode}`})
                            </span>
                            <button
                              type="button"
                              onClick={() =>
                                setDryRuns((prev) => {
                                  const next = { ...prev }
                                  delete next[k]
                                  return next
                                })
                              }
                              className="rounded p-0.5 text-slate-400 hover:bg-white/10 hover:text-white"
                            >
                              <X className="h-3 w-3" />
                            </button>
                          </div>
                          <pre className="max-h-48 overflow-auto font-mono text-[11px] text-slate-300">
                            {dry.output || '(no changes proposed by solver)'}
                          </pre>
                        </div>
                      )}
                    </div>
                  )
                })}

                <div className="divide-y divide-white/5">
                  {entries.map((e) => {
                    const canBumpConstraint = canRaiseLimit(e)
                    const updateMode: DepUpdateMode = canBumpConstraint ? 'latest' : 'in-range'
                    const isUpdatingThis =
                      updateMutation.isPending &&
                      updateMutation.variables?.repoKey === repoKey &&
                      updateMutation.variables?.ecosystem === e.ecosystem &&
                      updateMutation.variables?.packageName === e.name
                    return (
                      <div
                        key={`${e.ecosystem}:${e.name}`}
                        className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 text-xs hover:bg-white/[0.02]"
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <a
                            href={e.registryUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="font-mono font-medium text-slate-100 hover:text-sky-300"
                          >
                            {e.name}
                          </a>
                          <span className="rounded bg-white/5 px-1.5 py-0.2 font-mono text-[10px] text-slate-500">
                            {e.group}
                          </span>
                          <span className="font-mono text-[10px] text-slate-500">{e.spec}</span>
                        </div>

                        <div className="flex items-center gap-2.5">
                          <span className="inline-flex items-center gap-1.5 font-mono text-[11px]">
                            <span className="text-slate-400">{e.locked}</span>
                            <ArrowRight className="h-3 w-3 text-slate-600" />
                            <span className="font-semibold text-amber-300">{e.latest}</span>
                          </span>
                          <SeverityBadge severity={e.severity} constrained={e.constrained} isOwnStack={e.isOwnStack} />
                          {!isServerMirror && (!e.constrained || canBumpConstraint) && (
                            <button
                              type="button"
                              disabled={updateMutation.isPending}
                              onClick={() =>
                                updateMutation.mutate({
                                  repoKey,
                                  ecosystem: e.ecosystem,
                                  mode: updateMode,
                                  packageName: e.name,
                                  targetVersion: e.latest,
                                  group: e.group,
                                })
                              }
                              title={
                                canBumpConstraint
                                  ? `Bump manifest constraint & lockfile for ${e.name} to ${e.latest}`
                                  : `Upgrade ${e.name} in lockfile within current range`
                              }
                              className={cn(
                                'inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-mono text-[10px] font-medium transition disabled:opacity-50',
                                canBumpConstraint
                                  ? 'border-amber-500/35 bg-amber-500/15 text-amber-200 hover:bg-amber-500/25'
                                  : 'border-emerald-500/35 bg-emerald-500/15 text-emerald-200 hover:bg-emerald-500/25',
                              )}
                            >
                              {isUpdatingThis ? (
                                <RefreshCw className="h-2.5 w-2.5 animate-spin" />
                              ) : (
                                <ArrowUpCircle className="h-2.5 w-2.5" />
                              )}
                              {canBumpConstraint ? 'Bump' : 'Update'}
                            </button>
                          )}
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>
            )
          })}
        </div>
      ) : (
        /* By Package view: shows cross-repo spread of each outdated dep */
        <div className="divide-y divide-white/6 overflow-hidden rounded-xl border border-white/8 bg-[#111622]">
          {groupedByPackage.map((pkg) => (
            <div key={`${pkg.ecosystem}:${pkg.name}`} className="px-4 py-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <a
                    href={pkg.registryUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 font-mono text-xs font-semibold text-slate-100 hover:text-sky-300"
                  >
                    {pkg.name}
                    <ExternalLink className="h-3 w-3 text-slate-500" />
                  </a>
                  <span className="rounded bg-white/6 px-1.5 py-0.5 font-mono text-[10px] text-slate-400">
                    {pkg.ecosystem}
                  </span>
                  {pkg.isOwnStack && (
                    <span className="rounded bg-emerald-500/20 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-emerald-300">
                      own stack
                    </span>
                  )}
                </div>
                <span className="font-mono text-xs text-amber-300">
                  latest: <strong>{pkg.latest}</strong> · {pkg.entries.length} repo(s)
                </span>
              </div>

              <div className="mt-2 flex flex-wrap gap-1.5">
                {pkg.entries.map((e) => {
                  const canBump = canRaiseLimit(e)
                  const isUpdatingThis =
                    updateMutation.isPending &&
                    updateMutation.variables?.repoKey === e.repoKey &&
                    updateMutation.variables?.ecosystem === e.ecosystem &&
                    updateMutation.variables?.packageName === e.name
                  return (
                    <div
                      key={e.repoKey}
                      className="inline-flex items-center gap-1 rounded-md border border-white/8 bg-[#0b0e14] pl-2 pr-1 py-0.5 font-mono text-[11px]"
                    >
                      <button
                        type="button"
                        onClick={() => onSelectRepo(e.repoKey)}
                        className="inline-flex items-center gap-1.5 text-slate-300 hover:text-sky-200"
                      >
                        <span>{e.repoKey}</span>
                        <span className="text-slate-500">{e.locked}</span>
                      </button>
                      {!isServerMirror && (!e.constrained || canBump) && (
                        <button
                          type="button"
                          disabled={updateMutation.isPending}
                          onClick={() =>
                            updateMutation.mutate({
                              repoKey: e.repoKey,
                              ecosystem: e.ecosystem,
                              mode: canBump ? 'latest' : 'in-range',
                              packageName: e.name,
                              targetVersion: e.latest,
                              group: e.group,
                            })
                          }
                          title={
                            canBump
                              ? `Bump ${e.name} → ${e.latest} in ${e.repoKey}`
                              : `Update ${e.name} in ${e.repoKey}`
                          }
                          className={cn(
                            'rounded p-0.5 transition disabled:opacity-50',
                            canBump
                              ? 'text-amber-300 hover:bg-amber-500/20'
                              : 'text-emerald-300 hover:bg-emerald-500/20',
                          )}
                        >
                          {isUpdatingThis ? (
                            <RefreshCw className="h-3 w-3 animate-spin" />
                          ) : (
                            <ArrowUpCircle className="h-3 w-3" />
                          )}
                        </button>
                      )}
                    </div>
                  )
                })}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
