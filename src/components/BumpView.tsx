import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertTriangle, Ban, ExternalLink, Info, Play, RefreshCw, Search } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { getBumpInfoFn, listBumpJobsFn, startBumpsFn } from '../functions/bump'
import {
  BUMP_TARGETS,
  bumpModes,
  isActive,
  isLockOnlyRelease,
  isPreselected,
  toBumpDep,
  type BumpCandidate,
  type BumpCommit,
  type BumpDep,
  type BumpItem,
  type BumpNote,
  type BumpTarget,
  type RepoBumpState,
} from '../lib/bump'
import { cn, formatRelativeTime } from '../lib/utils'
import { BumpDiffPane, BumpJobPane, JobStatus, TARGET_LABELS } from './BumpJobPane'
import { DepsViewSwitch, SeverityBadge } from './DepsView'
import { SortableTable, type Column } from './SortableTable'
import { CiStatusBadge, TechBadge } from './StatusBadges'
import type { RepoRecord } from '../lib/types'

type Mode = BumpDep['mode']
/** The user's choices that differ from the defaults: a mode, or null for "not this one" */
type Choices = Record<string, Record<string, Mode | null>>

interface Row {
  repo: RepoRecord
  info: RepoBumpState | null
  error: string | null
  deps: BumpDep[]
  notes: BumpNote[]
}

type Tab = 'info' | 'run' | 'diff'

const depKey = (dep: { ecosystem: string; name: string }) => `${dep.ecosystem}:${dep.name}`

const MODE_LABELS: Record<Mode, string> = { lock: 'lock file', raise: 'raise minimum' }

function chosenMode(dep: BumpCandidate, choices: Choices): Mode | null {
  const choice = choices[dep.repoKey]?.[depKey(dep)]
  if (choice !== undefined) return choice
  return isPreselected(dep) ? bumpModes(dep)[0]! : null
}

function chosenDeps(info: RepoBumpState, choices: Choices): BumpDep[] {
  return info.candidates.flatMap((dep) => {
    const mode = chosenMode(dep, choices)
    return mode ? [toBumpDep(dep, mode)] : []
  })
}

/** The repo's notes with the ones that follow from the chosen packages. */
function allNotes(info: RepoBumpState, deps: BumpDep[]): BumpNote[] {
  const notes = [...info.notes]
  const major = deps.filter((d) => d.isMajor).map((d) => d.name)
  if (major.length > 0) notes.push({ level: 'confirm', text: `major update of ${major.join(', ')}` })
  if (isLockOnlyRelease(deps)) {
    notes.push({ level: 'warn', text: 'only the lock file changes: a released package would be the same as before' })
  }
  if (info.unchecked.length > 0) {
    const names = info.unchecked.map((u) => `${u.name} (${u.error})`).join(', ')
    notes.push({ level: 'warn', text: `not checked for updates: ${names}` })
  }
  const order = ['block', 'confirm', 'warn', 'info']
  return notes.sort((a, b) => order.indexOf(a.level) - order.indexOf(b.level))
}

const textsOf = (notes: BumpNote[], level: BumpNote['level']) =>
  notes.filter((n) => n.level === level).map((n) => n.text)

/** A drag handle's position in percent of its container. */
function useSplit(initial: number, axis: 'x' | 'y') {
  const [percent, setPercent] = useState(initial)
  const container = useRef<HTMLDivElement | null>(null)
  const onMouseDown = useCallback(
    (event: React.MouseEvent) => {
      event.preventDefault()
      const rect = container.current?.getBoundingClientRect()
      if (!rect) return
      const onMove = (e: MouseEvent) => {
        const part = axis === 'x' ? (e.clientX - rect.left) / rect.width : (e.clientY - rect.top) / rect.height
        setPercent(Math.min(Math.max(part * 100, 20), 80))
      }
      const onUp = () => {
        window.removeEventListener('mousemove', onMove)
        window.removeEventListener('mouseup', onUp)
      }
      window.addEventListener('mousemove', onMove)
      window.addEventListener('mouseup', onUp)
    },
    [axis],
  )
  return { percent, container, onMouseDown }
}

const handleClass = 'shrink-0 bg-white/10 transition hover:bg-sky-500/60'

const NOTE_STYLE = {
  block: { icon: Ban, className: 'text-rose-300' },
  confirm: { icon: AlertTriangle, className: 'text-amber-200' },
  warn: { icon: AlertTriangle, className: 'text-amber-300/80' },
  info: { icon: Info, className: 'text-slate-400' },
} as const

const COMMIT_TONE: Record<BumpCommit['kind'], string> = {
  breaking: 'bg-rose-500/20 text-rose-300',
  feat: 'bg-amber-500/18 text-amber-300',
  untyped: 'bg-violet-500/18 text-violet-300',
  fix: 'bg-emerald-500/15 text-emerald-300',
  deps: 'bg-sky-500/15 text-sky-300',
  internal: 'bg-white/8 text-slate-400',
}
const COMMIT_ORDER = Object.keys(COMMIT_TONE)

interface BumpViewProps {
  repos: RepoRecord[]
  selectedRepoKey: string | undefined
  onSelectRepoKey: (repoKey: string) => void
  onOpenRepo: (repoKey: string) => void
  onShowOutdated: () => void
}

/** Updates dependencies of many repos and takes them up to a patch release. */
export function BumpView({ repos, selectedRepoKey, onSelectRepoKey, onOpenRepo, onShowOutdated }: BumpViewProps) {
  const queryClient = useQueryClient()
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set())
  const [choices, setChoices] = useState<Choices>({})
  const [target, setTarget] = useState<BumpTarget>('push')
  const [isConfirmed, setIsConfirmed] = useState(false)
  const [filter, setFilter] = useState('')
  const [isShowingAll, setIsShowingAll] = useState(false)
  const [tab, setTab] = useState<Tab>('info')
  /** The repos in the order they are shown */
  const [order, setOrder] = useState<string[]>([])
  const rowsSplit = useSplit(52, 'y')
  const topSplit = useSplit(54, 'x')
  const infoSplit = useSplit(42, 'x')

  const repoKeys = useMemo(() => repos.map((r) => r.key).sort(), [repos])
  // What was fetched last is there at once, what the remotes have now takes some seconds
  const known = useQuery({
    queryKey: ['bump-info', 'known', repoKeys],
    queryFn: () => getBumpInfoFn({ data: { repoKeys, fetch: false } }),
    enabled: repoKeys.length > 0,
    placeholderData: keepPreviousData,
    staleTime: Infinity,
  })
  const fresh = useQuery({
    queryKey: ['bump-info', 'fresh', repoKeys],
    queryFn: () => getBumpInfoFn({ data: { repoKeys, fetch: true } }),
    enabled: known.isSuccess,
    placeholderData: keepPreviousData,
    staleTime: 5 * 60_000,
  })
  const results = fresh.data ?? known.data

  const jobsQuery = useQuery({
    queryKey: ['bump-jobs'],
    queryFn: () => listBumpJobsFn(),
    refetchInterval: ({ state }) => (state.data?.some(isActive) ? 1500 : 15_000),
  })
  const jobByRepo = useMemo(() => new Map((jobsQuery.data ?? []).map((job) => [job.repoKey, job])), [jobsQuery.data])

  // A job that ended changed the remote: everything about the repos is old then
  const activeJobs = (jobsQuery.data ?? []).filter(isActive).length
  const lastActive = useRef(0)
  const refetchInfo = fresh.refetch
  useEffect(() => {
    if (activeJobs < lastActive.current) {
      void refetchInfo()
      void queryClient.invalidateQueries({ queryKey: ['outdated-deps-snapshot'] })
      void queryClient.invalidateQueries({ queryKey: ['dashboard-snapshot'] })
    }
    lastActive.current = activeJobs
  }, [activeJobs, refetchInfo, queryClient])

  const rows = useMemo(() => {
    const byKey = new Map((results ?? []).map((r) => [r.ok ? r.info.repoKey : r.repoKey, r]))
    return repos.map((repo): Row => {
      const result = byKey.get(repo.key)
      if (!result) return { repo, info: null, error: null, deps: [], notes: [] }
      if (!result.ok) return { repo, info: null, error: result.error, deps: [], notes: [] }
      const deps = chosenDeps(result.info, choices)
      return { repo, info: result.info, error: null, deps, notes: allNotes(result.info, deps) }
    })
  }, [repos, results, choices])

  const visible = useMemo(() => {
    const q = filter.trim().toLowerCase()
    return rows.filter(({ repo, info, error }) => {
      if (q && !repo.key.includes(q) && !info?.candidates.some((d) => d.name.toLowerCase().includes(q))) return false
      return isShowingAll || error !== null || Boolean(info?.candidates.length) || jobByRepo.has(repo.key)
    })
  }, [rows, filter, isShowingAll, jobByRepo])

  const byKey = (key: string | undefined) => visible.find((r) => r.repo.key === key)
  const active = byKey(selectedRepoKey) ?? byKey(order[0]) ?? null
  const activeKey = active?.repo.key ?? null
  const activeJob = activeKey ? jobByRepo.get(activeKey) : undefined

  const canTick = useCallback(
    (row: Row) => {
      const job = jobByRepo.get(row.repo.key)
      return row.deps.length > 0 && !(job && isActive(job))
    },
    [jobByRepo],
  )
  const toggleRepo = useCallback(
    (key: string) =>
      setTicked((previous) => {
        const next = new Set(previous)
        if (!next.delete(key)) next.add(key)
        return next
      }),
    [],
  )
  const choose = (dep: BumpCandidate, mode: Mode | null) => {
    setChoices((previous) => ({ ...previous, [dep.repoKey]: { ...previous[dep.repoKey], [depKey(dep)]: mode } }))
    if (mode) setTicked((previous) => new Set(previous).add(dep.repoKey))
  }

  const chosen = visible.filter((row) => ticked.has(row.repo.key) && canTick(row))
  const isRelease = target === 'release'
  const blocked = isRelease ? chosen.filter((row) => textsOf(row.notes, 'block').length > 0) : []
  const runnable = chosen.filter((row) => !blocked.includes(row))
  const unconfirmed = isRelease ? runnable.filter((row) => textsOf(row.notes, 'confirm').length > 0) : []
  const warned = isRelease ? runnable.filter((row) => textsOf(row.notes, 'warn').length > 0) : []
  const names = (list: Row[]) => list.map((row) => row.repo.name).join(', ')

  const start = useMutation({
    mutationFn: () =>
      startBumpsFn({
        data: {
          target,
          items: runnable.map(({ repo, info, deps }): BumpItem => ({
            repoKey: repo.key,
            deps,
            seenHead: info!.head,
            isConfirmed,
          })),
        },
      }),
    onSuccess: ({ started, errors }) => {
      const failed = new Set(errors.map((e) => e.repoKey))
      const next = runnable.filter((row) => !failed.has(row.repo.key))
      setTicked(new Set([...ticked].filter((key) => failed.has(key) || !runnable.some((r) => r.repo.key === key))))
      setIsConfirmed(false)
      if (started.length > 0) {
        setTab('run')
        if (activeKey && !next.some((row) => row.repo.key === activeKey)) onSelectRepoKey(next[0]!.repo.key)
      }
      void jobsQuery.refetch()
    },
  })

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return
      if (event.target instanceof HTMLElement && event.target.closest('input, select, textarea, button')) return
      const step = { ArrowDown: 1, j: 1, ArrowUp: -1, k: -1 }[event.key]
      if (step) {
        event.preventDefault()
        const next = order[order.indexOf(activeKey ?? '') + step]
        if (next) onSelectRepoKey(next)
      } else if (event.key === ' ' && active && canTick(active)) {
        event.preventDefault()
        toggleRepo(active.repo.key)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [active, activeKey, canTick, onSelectRepoKey, order, toggleRepo])

  const tickable = visible.filter(canTick)
  const isAllTicked = tickable.length > 0 && tickable.every((row) => ticked.has(row.repo.key))
  const kindCount = (row: Row, kind: BumpCommit['kind']) => row.info?.commits.filter((c) => c.kind === kind).length ?? 0

  const repoColumns: Array<Column<Row>> = [
    {
      id: 'tick',
      label: (
        <input
          type="checkbox"
          aria-label="Select all repos"
          checked={isAllTicked}
          onChange={() => setTicked(isAllTicked ? new Set() : new Set(tickable.map((row) => row.repo.key)))}
        />
      ),
      cell: (row) => (
        <input
          type="checkbox"
          aria-label={`Select ${row.repo.name}`}
          checked={ticked.has(row.repo.key) && canTick(row)}
          disabled={!canTick(row)}
          onClick={(e) => e.stopPropagation()}
          onChange={() => toggleRepo(row.repo.key)}
        />
      ),
    },
    {
      id: 'repo',
      label: 'Repo',
      isWide: true,
      sortBy: (row) => row.repo.name,
      cell: (row) => (
        <span title={row.error ?? row.repo.key} className={row.error ? 'text-rose-300' : 'text-slate-100'}>
          {row.repo.name}
          {row.error && ` · ${row.error}`}
        </span>
      ),
    },
    {
      id: 'tech',
      label: 'Lang',
      sortBy: (row) => row.repo.tech,
      cell: (row) => <TechBadge tech={row.repo.tech} compact />,
    },
    {
      id: 'deps',
      label: 'Deps',
      title: 'Chosen / outdated packages',
      isRight: true,
      sortBy: (row) => row.info?.candidates.length ?? null,
      cell: (row) =>
        row.info && (
          <span className={row.deps.length > 0 ? 'text-slate-200' : 'text-slate-500'}>
            {row.deps.length}/{row.info.candidates.length}
          </span>
        ),
    },
    {
      id: 'own',
      label: 'Own',
      title: 'Outdated packages of your own',
      isRight: true,
      sortBy: (row) => row.info?.candidates.filter((d) => d.isOwnStack).length ?? null,
      cell: (row) => (
        <span className="text-emerald-300">{row.info?.candidates.filter((d) => d.isOwnStack).length || ''}</span>
      ),
    },
    {
      id: 'version',
      label: 'Version',
      sortBy: (row) => row.info?.version ?? null,
      cell: (row) => (
        <span className={textsOf(row.notes, 'block').length > 0 ? 'text-slate-600 line-through' : 'text-slate-300'}>
          {row.info?.version && `${row.info.version} → ${row.info.nextVersion ?? '?'}`}
        </span>
      ),
    },
    {
      id: 'commits',
      label: 'Unrel.',
      title: 'Unreleased commits, without merges',
      isRight: true,
      sortBy: (row) => (row.info?.lastTag ? row.info.commits.length : null),
      cell: (row) => <span className="text-slate-400">{row.info?.lastTag && (row.info.commits.length || '')}</span>,
    },
    {
      id: 'feat',
      label: 'Feat',
      title: 'Unreleased features',
      isRight: true,
      sortBy: (row) => (row.info ? kindCount(row, 'feat') : null),
      cell: (row) => <span className="text-amber-300">{kindCount(row, 'feat') || ''}</span>,
    },
    {
      id: 'breaking',
      label: 'Brk',
      title: 'Unreleased breaking changes',
      isRight: true,
      sortBy: (row) => (row.info ? kindCount(row, 'breaking') : null),
      cell: (row) => <span className="text-rose-300">{kindCount(row, 'breaking') || ''}</span>,
    },
    {
      id: 'ci',
      label: 'CI',
      sortBy: (row) => row.repo.ciState,
      cell: (row) => <CiStatusBadge state={row.repo.ciState} compact />,
    },
    {
      id: 'job',
      label: 'Status',
      sortBy: (row) => jobByRepo.get(row.repo.key)?.status ?? (textsOf(row.notes, 'block').length > 0 ? 'zz' : null),
      cell: (row) => {
        const job = jobByRepo.get(row.repo.key)
        if (job) return <JobStatus job={job} />
        const reasons = textsOf(row.notes, 'block')
        return reasons.length > 0 ? (
          <span className="text-slate-500" title={reasons.join('\n')}>
            no release
          </span>
        ) : null
      },
    },
  ]

  const depColumns: Array<Column<BumpCandidate>> = [
    {
      id: 'tick',
      label: '',
      cell: (dep) => {
        const [first] = bumpModes(dep)
        return (
          <input
            type="checkbox"
            aria-label={`Update ${dep.name}`}
            disabled={!first}
            checked={chosenMode(dep, choices) !== null}
            onChange={(e) => choose(dep, e.target.checked ? first! : null)}
          />
        )
      },
    },
    {
      id: 'name',
      label: 'Package',
      isWide: true,
      sortBy: (dep) => dep.name.toLowerCase(),
      cell: (dep) => (
        <a
          href={dep.registryUrl}
          target="_blank"
          rel="noreferrer"
          title={dep.name}
          className="text-slate-100 hover:text-sky-300"
        >
          {dep.name}
        </a>
      ),
    },
    {
      id: 'from',
      label: 'Now',
      title: 'The locked version, or the lowest allowed one (≥) without a lock file in git',
      sortBy: (dep) => dep.locked,
      cell: (dep) => (
        <span className="text-slate-400">
          {!dep.isLocked && '≥'}
          {dep.locked}
        </span>
      ),
    },
    {
      id: 'to',
      label: 'Latest',
      sortBy: (dep) => dep.latest,
      cell: (dep) => <span className="text-amber-300">{dep.latest}</span>,
    },
    {
      id: 'severity',
      label: 'Step',
      sortBy: (dep) => ['major', 'minor', 'commit', 'patch'].indexOf(dep.severity),
      cell: (dep) => <SeverityBadge {...dep} />,
    },
    { id: 'group', label: 'Group', sortBy: (dep) => dep.group, cell: (dep) => dep.depGroupName ?? dep.group },
    {
      id: 'spec',
      label: 'Allowed',
      sortBy: (dep) => dep.spec,
      cell: (dep) => (
        <span className="inline-block max-w-28 truncate align-bottom text-slate-500" title={dep.spec}>
          {dep.spec}
        </span>
      ),
    },
    {
      id: 'mode',
      label: 'How',
      cell: (dep) => {
        const modes = bumpModes(dep)
        if (modes.length === 0) return <span className="text-slate-500">by hand</span>
        const mode = chosenMode(dep, choices)
        if (modes.length === 1) return <span className="text-slate-400">{MODE_LABELS[modes[0]!]}</span>
        return (
          <select
            aria-label={`How to update ${dep.name}`}
            value={mode ?? modes[0]}
            onChange={(e) => choose(dep, e.target.value as Mode)}
            className="rounded border border-white/10 bg-[#0b0e14] px-0.5 text-[10.5px] text-slate-300"
          >
            {modes.map((m) => (
              <option key={m} value={m}>
                {MODE_LABELS[m]}
              </option>
            ))}
          </select>
        )
      },
    },
  ]

  const commitColumns: Array<Column<BumpCommit>> = [
    {
      id: 'kind',
      label: 'Type',
      sortBy: (c) => COMMIT_ORDER.indexOf(c.kind),
      cell: (c) => <span className={cn('rounded px-1 text-[10px]', COMMIT_TONE[c.kind])}>{c.kind}</span>,
    },
    {
      id: 'subject',
      label: 'Unreleased commits',
      isWide: true,
      sortBy: (c) => c.subject,
      cell: (c) => (
        <a
          href={`${active?.repo.url}/commit/${c.oid}`}
          target="_blank"
          rel="noreferrer"
          title={c.subject}
          className="text-slate-200 hover:text-sky-300"
        >
          {c.subject}
        </a>
      ),
    },
    {
      id: 'author',
      label: 'Author',
      sortBy: (c) => c.author,
      cell: (c) => <span className="inline-block max-w-32 truncate align-bottom text-slate-500">{c.author}</span>,
    },
    {
      id: 'date',
      label: 'When',
      sortBy: (c) => c.committedAt,
      cell: (c) => <span className="text-slate-500">{formatRelativeTime(c.committedAt)}</span>,
    },
  ]

  const route = active?.info?.route
  const shownTab = activeJob ? tab : 'info'

  return (
    <div className="flex min-h-0 w-full flex-1 flex-col overflow-hidden bg-[#0b0e14]">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-white/10 bg-[#111622] px-3 py-1.5 text-[11px]">
        <DepsViewSwitch view="bump" onChange={onShowOutdated} />
        <div className="relative">
          <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-slate-500" />
          <input
            type="text"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Repo or package"
            className="w-44 rounded border border-white/10 bg-[#0e131e] py-0.5 pl-6 pr-2 text-slate-200 placeholder:text-slate-500 focus:border-sky-500/50 focus:outline-none"
          />
        </div>
        <label className="flex items-center gap-1 text-slate-400">
          <input type="checkbox" checked={isShowingAll} onChange={(e) => setIsShowingAll(e.target.checked)} />
          up-to-date repos too
        </label>
        <button
          type="button"
          onClick={() => void fresh.refetch()}
          disabled={fresh.isFetching || known.isLoading}
          title="git fetch in all repos, then compare again"
          className="inline-flex items-center gap-1 rounded border border-white/10 bg-[#0b0e14] px-2 py-0.5 text-slate-300 hover:text-white disabled:opacity-60"
        >
          <RefreshCw className={cn('h-3 w-3', (fresh.isFetching || known.isLoading) && 'animate-spin')} />
          {fresh.isFetching ? 'Fetching…' : 'Fetch'}
        </button>

        <span className="ml-auto text-slate-400">
          {chosen.length} repos, {chosen.reduce((n, row) => n + row.deps.length, 0)} packages
        </span>
        <div
          className="inline-flex rounded border border-white/10 bg-[#0b0e14] p-0.5"
          role="group"
          aria-label="Go up to"
        >
          {BUMP_TARGETS.map((t) => (
            <button
              key={t}
              type="button"
              aria-pressed={target === t}
              onClick={() => setTarget(t)}
              className={cn(
                'rounded px-2 py-0.5 font-medium',
                target !== t
                  ? 'text-slate-400 hover:text-slate-200'
                  : t === 'release'
                    ? 'bg-amber-500/25 text-amber-100'
                    : 'bg-sky-500/25 text-sky-100',
              )}
            >
              {TARGET_LABELS[t]}
            </button>
          ))}
        </div>
        <button
          type="button"
          disabled={runnable.length === 0 || start.isPending || (unconfirmed.length > 0 && !isConfirmed)}
          onClick={() => start.mutate()}
          className="inline-flex items-center gap-1 rounded border border-emerald-500/40 bg-emerald-500/20 px-2.5 py-0.5 font-semibold text-emerald-100 hover:bg-emerald-500/30 disabled:opacity-40"
        >
          <Play className="h-3 w-3" />
          {isRelease ? 'Release' : 'Run'} {runnable.length || ''}
        </button>
      </div>

      {(blocked.length > 0 || unconfirmed.length > 0 || warned.length > 0) && (
        <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-0.5 border-b border-amber-500/20 bg-amber-500/[0.06] px-3 py-1 text-[11px]">
          {blocked.length > 0 && <span className="text-rose-300">Left out, no release possible: {names(blocked)}</span>}
          {warned.length > 0 && <span className="text-amber-300/90">Look at the warnings of {names(warned)}</span>}
          {unconfirmed.length > 0 && (
            <label className="flex items-center gap-1 font-medium text-amber-100">
              <input type="checkbox" checked={isConfirmed} onChange={(e) => setIsConfirmed(e.target.checked)} />
              Release breaking changes as a patch: {names(unconfirmed)}
            </label>
          )}
        </div>
      )}
      {[start.error, fresh.error ?? known.error, jobsQuery.error].map(
        (error, i) =>
          error && (
            <div key={i} className="shrink-0 bg-rose-500/10 px-3 py-1 text-[11px] text-rose-200">
              {error.message}
            </div>
          ),
      )}
      {start.data?.errors.map((e) => (
        <div key={e.repoKey} className="shrink-0 bg-rose-500/10 px-3 py-1 text-[11px] text-rose-200">
          {e.repoKey}: {e.error}
        </div>
      ))}

      <div ref={rowsSplit.container} className="flex min-h-0 flex-1 flex-col">
        <div ref={topSplit.container} className="flex min-h-0" style={{ height: `${rowsSplit.percent}%` }}>
          <div className="min-w-0 overflow-auto" style={{ width: `${topSplit.percent}%` }}>
            <SortableTable
              rows={visible}
              columns={repoColumns}
              rowKey={(row) => row.repo.key}
              initialSort={{ id: 'own', isDescending: true }}
              activeKey={activeKey}
              onActivate={(row) => onSelectRepoKey(row.repo.key)}
              onOrder={setOrder}
              empty={
                results
                  ? 'No repo matches.'
                  : repos.length > 0
                    ? 'Comparing the repos with the registries…'
                    : 'Loading the workspace…'
              }
            />
          </div>
          <div onMouseDown={topSplit.onMouseDown} className={cn('w-1 cursor-col-resize', handleClass)} />
          <div className="min-w-0 flex-1 overflow-auto">
            <SortableTable
              key={activeKey}
              rows={active?.info?.candidates ?? []}
              columns={depColumns}
              rowKey={depKey}
              empty={active?.info ? 'All packages are up to date.' : (active?.error ?? '')}
            />
          </div>
        </div>
        <div onMouseDown={rowsSplit.onMouseDown} className={cn('h-1 cursor-row-resize', handleClass)} />

        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex shrink-0 items-center gap-1 border-b border-white/8 bg-[#111622] px-2 py-0.5 text-[11px]">
            {active && (
              <button
                type="button"
                onClick={() => onOpenRepo(active.repo.key)}
                title="Open the repo"
                className="mr-2 inline-flex items-center gap-1 font-mono font-semibold text-white hover:text-sky-300"
              >
                {active.repo.key}
                <ExternalLink className="h-2.5 w-2.5" />
              </button>
            )}
            {(['info', 'run', 'diff'] as const).map((t) => (
              <button
                key={t}
                type="button"
                disabled={t !== 'info' && !activeJob}
                aria-pressed={shownTab === t}
                onClick={() => setTab(t)}
                className={cn(
                  'rounded px-2 py-0.5 font-medium disabled:opacity-30',
                  shownTab === t ? 'bg-white/12 text-white' : 'text-slate-400 hover:text-slate-200',
                )}
              >
                {{ info: 'Release info', run: 'Steps', diff: 'Changes' }[t]}
              </button>
            ))}
          </div>
          <div className="min-h-0 flex-1">
            {shownTab === 'info' && active?.info && (
              <div ref={infoSplit.container} className="flex h-full">
                <div className="space-y-1 overflow-auto p-2 text-[11px]" style={{ width: `${infoSplit.percent}%` }}>
                  {active.notes.map((note) => {
                    const { icon: Icon, className } = NOTE_STYLE[note.level]
                    return (
                      <div key={note.text} className={cn('flex items-start gap-1.5', className)}>
                        <Icon className="mt-0.5 h-3 w-3 shrink-0" />
                        <span>
                          {note.level === 'block' && 'No release: '}
                          {note.text}
                        </span>
                      </div>
                    )
                  })}
                  <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 pt-1 font-mono text-slate-300 [&>dt]:text-slate-500">
                    <dt>branch</dt>
                    <dd>
                      {active.info.branch} at {active.info.head.slice(0, 9)}
                      {active.info.fetchedAt && `, fetched ${formatRelativeTime(active.info.fetchedAt)}`}
                    </dd>
                    <dt>checks</dt>
                    <dd>{active.info.checks.join(', ') || 'none before the push'}</dd>
                    <dt>release</dt>
                    <dd>
                      {route
                        ? [
                            route.tag.length > 0 && `tag → ${route.tag.join(', ')}`,
                            route.release.length > 0 && `GitHub release → ${route.release.join(', ')}`,
                          ]
                            .filter(Boolean)
                            .join('; ')
                        : 'no workflow'}
                    </dd>
                  </dl>
                </div>
                <div onMouseDown={infoSplit.onMouseDown} className={cn('w-1 cursor-col-resize', handleClass)} />
                <div className="min-w-0 flex-1 overflow-auto">
                  <SortableTable
                    key={activeKey}
                    rows={active.info.commits}
                    columns={commitColumns}
                    rowKey={(c) => c.oid}
                    empty={active.info.lastTag ? `No commits since ${active.info.lastTag}.` : 'Never released.'}
                  />
                </div>
              </div>
            )}
            {shownTab === 'run' && activeJob && active && (
              <BumpJobPane
                key={activeJob.id}
                job={activeJob}
                seenHead={active.info?.head ?? activeJob.seenHead}
                blocked={textsOf(active.info?.notes ?? [], 'block')[0] ?? null}
                confirmations={[
                  ...textsOf(active.info?.notes ?? [], 'confirm'),
                  ...activeJob.deps.filter((d) => d.isMajor).map((d) => `major update of ${d.name}`),
                ]}
                onChanged={() => void jobsQuery.refetch()}
              />
            )}
            {shownTab === 'diff' && activeJob && <BumpDiffPane job={activeJob} />}
          </div>
        </div>
      </div>
    </div>
  )
}
