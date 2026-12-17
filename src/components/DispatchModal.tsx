import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertTriangle,
  Bot,
  CircleDot,
  Cpu,
  Download,
  FolderGit2,
  GitBranch,
  GitPullRequest,
  Loader2,
  Network,
  Play,
  Scale,
  Server,
  Settings,
  X,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import {
  cloneOrRegisterT3ProjectFn,
  createAcpRunFn,
  discoverT3HubFn,
  dispatchT3TaskFn,
  getRunners,
} from '../functions/runners'
import {
  applyDispatchOptionsToPrompt,
  isRemoteDispatchTarget,
  type AgentRunRecord,
  type DispatchDeliveryMode,
  type DispatchDraft,
  type DispatchSyncStrategy,
  type RunnerSummary,
  type T3ProjectInfo,
} from '../lib/runner-types'
import { cn } from '../lib/utils'

interface DispatchModalProps {
  draft: DispatchDraft | null
  isServerMirror?: boolean
  onClose: () => void
  onOpenRunnersSettings: () => void
  onLaunched: (run: AgentRunRecord) => void
}

function guessMatchingProject(
  projects: T3ProjectInfo[],
  repoKey: string,
  localPath?: string | null,
): string | null {
  const lowerKey = repoKey.toLowerCase()
  const lowerPath = localPath?.toLowerCase()
  for (const p of projects) {
    if (lowerPath && p.workspaceRoot?.toLowerCase() === lowerPath) return p.id
  }
  for (const p of projects) {
    if (p.name.toLowerCase() === lowerKey) return p.id
    if (p.workspaceRoot?.toLowerCase().endsWith(`/${lowerKey}`)) return p.id
  }
  return null
}

export function DispatchModal({
  draft,
  isServerMirror = false,
  onClose,
  onOpenRunnersSettings,
  onLaunched,
}: DispatchModalProps) {
  const queryClient = useQueryClient()
  const [selectedRunnerId, setSelectedRunnerId] = useState<string>('')
  const [title, setTitle] = useState('')
  const [prompt, setPrompt] = useState('')
  const [acpCwd, setAcpCwd] = useState('')
  const [syncStrategy, setSyncStrategy] = useState<DispatchSyncStrategy>('triage')
  const [deliveryMode, setDeliveryMode] = useState<DispatchDeliveryMode>('local')
  const [deliveryTouched, setDeliveryTouched] = useState(false)

  // T3-specific selection state
  const [t3EnvId, setT3EnvId] = useState<string>('')
  const [t3ProjectId, setT3ProjectId] = useState<string>('') // '' = auto / scratch
  const [t3WorkspaceStrategy, setT3WorkspaceStrategy] = useState<
    'worktree' | 'default' | 'scratch'
  >('worktree')
  const [t3BaseRef, setT3BaseRef] = useState('origin/main')
  const [t3ModelKey, setT3ModelKey] = useState<string>('') // `${instanceId}::${model}`
  const [clonePanelOpen, setClonePanelOpen] = useState(false)
  const [cloneDestPath, setCloneDestPath] = useState('')
  const [cloneSkipGit, setCloneSkipGit] = useState(false)

  const [error, setError] = useState<string | null>(null)

  const runnersQuery = useQuery({
    queryKey: ['runners-list'],
    queryFn: () => getRunners(),
    enabled: Boolean(draft),
  })

  const runners: RunnerSummary[] = (runnersQuery.data ?? []).filter((r) => r.enabled)
  const hasSyncStrategy = draft?.kind === 'sync' || draft?.kind === 'deps'

  useEffect(() => {
    if (!draft) return
    const initialStrategy: DispatchSyncStrategy | null =
      draft.kind === 'sync' || draft.kind === 'deps' ? 'triage' : null
    const initialDelivery: DispatchDeliveryMode = isServerMirror ? 'draft-pr' : 'local'
    setTitle(draft.title)
    setSyncStrategy('triage')
    setDeliveryMode(initialDelivery)
    setDeliveryTouched(false)
    setPrompt(
      applyDispatchOptionsToPrompt(draft.prompt, {
        kind: draft.kind,
        strategy: initialStrategy,
        delivery: initialDelivery,
      }),
    )
    setAcpCwd(draft.localPath ?? '')
    setClonePanelOpen(false)
    setCloneDestPath(draft.localPath ?? `~/dev/oss/${draft.repoKey}`)
    setCloneSkipGit(Boolean(draft.localPath))
    setError(null)
  }, [draft, isServerMirror])

  useEffect(() => {
    if (!draft || runners.length === 0) return
    if (!selectedRunnerId || !runners.some((r) => r.id === selectedRunnerId)) {
      setSelectedRunnerId(runners[0].id)
    }
  }, [draft, runners, selectedRunnerId])

  useEffect(() => {
    if (!draft) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [draft, onClose])

  const selectedRunner = runners.find((r) => r.id === selectedRunnerId) ?? null

  const t3DiscoveryQuery = useQuery({
    queryKey: ['t3-hub-discovery', selectedRunner?.id],
    queryFn: () => discoverT3HubFn({ data: { runnerId: selectedRunner!.id } }),
    enabled: Boolean(draft && selectedRunner?.kind === 't3'),
    staleTime: 30_000,
  })

  const t3Discovery = t3DiscoveryQuery.data

  // Auto-select first online T3 environment when discovery arrives
  useEffect(() => {
    if (!t3Discovery || t3Discovery.environments.length === 0) return
    const existing = t3Discovery.environments.find((e) => e.environmentId === t3EnvId && e.online)
    if (existing) return
    const firstOnline =
      t3Discovery.environments.find((e) => e.online) ?? t3Discovery.environments[0]
    setT3EnvId(firstOnline.environmentId)
  }, [t3Discovery, t3EnvId])

  const activeT3Env = useMemo(
    () => t3Discovery?.environments.find((e) => e.environmentId === t3EnvId) ?? null,
    [t3Discovery, t3EnvId],
  )

  const isRemoteTarget = isRemoteDispatchTarget({
    isServerMirror,
    runner: selectedRunner,
    t3Env: selectedRunner?.kind === 't3' ? activeT3Env : null,
  })

  // Auto-select Draft PR for remote runners / machines (e.g. phil65.cloud) until the user overrides
  useEffect(() => {
    if (!draft || deliveryTouched) return
    const autoDelivery: DispatchDeliveryMode = isRemoteTarget ? 'draft-pr' : 'local'
    if (deliveryMode === autoDelivery) return
    setDeliveryMode(autoDelivery)
    setPrompt((prev) =>
      applyDispatchOptionsToPrompt(prev, {
        kind: draft.kind,
        strategy: hasSyncStrategy ? syncStrategy : null,
        delivery: autoDelivery,
      }),
    )
  }, [draft, deliveryTouched, isRemoteTarget, deliveryMode, hasSyncStrategy, syncStrategy])

  const envProjects = useMemo(
    () => (t3EnvId && t3Discovery ? t3Discovery.projectsByEnv[t3EnvId] ?? [] : []),
    [t3Discovery, t3EnvId],
  )

  const envProviders = useMemo(
    () => (t3EnvId && t3Discovery ? t3Discovery.providersByEnv[t3EnvId] ?? [] : []),
    [t3Discovery, t3EnvId],
  )

  // Auto-match T3 project for this repo on the chosen environment
  useEffect(() => {
    if (!draft || !t3EnvId) return
    const matched = guessMatchingProject(envProjects, draft.repoKey, draft.localPath)
    if (matched) {
      setT3ProjectId(matched)
      if (t3WorkspaceStrategy === 'scratch') setT3WorkspaceStrategy('worktree')
    } else if (envProjects.length === 0) {
      setT3ProjectId('')
      setT3WorkspaceStrategy('scratch')
    } else {
      setT3ProjectId('')
    }
  }, [draft, t3EnvId, envProjects])

  const modelOptions = useMemo(() => {
    const opts: Array<{ key: string; instanceId: string; model: string; label: string }> = []
    for (const prov of envProviders) {
      for (const m of prov.models) {
        opts.push({
          key: `${prov.providerInstanceId}::${m.id}`,
          instanceId: prov.providerInstanceId,
          model: m.id,
          label: `${prov.label} / ${m.name}`,
        })
      }
    }
    return opts
  }, [envProviders])

  const launchT3Mutation = useMutation({
    mutationFn: dispatchT3TaskFn,
    onSuccess: (run) => {
      queryClient.invalidateQueries({ queryKey: ['agent-runs'] })
      onLaunched(run)
    },
    onError: (err) => setError(err instanceof Error ? err.message : String(err)),
  })

  const launchAcpMutation = useMutation({
    mutationFn: createAcpRunFn,
    onSuccess: (run) => {
      queryClient.invalidateQueries({ queryKey: ['agent-runs'] })
      onLaunched(run)
    },
    onError: (err) => setError(err instanceof Error ? err.message : String(err)),
  })

  const cloneProjectMutation = useMutation({
    mutationFn: cloneOrRegisterT3ProjectFn,
    onSuccess: (created) => {
      setError(null)
      setClonePanelOpen(false)
      setT3ProjectId(created.id)
      setT3WorkspaceStrategy('worktree')
      if (selectedRunner) {
        queryClient.invalidateQueries({ queryKey: ['t3-hub-discovery', selectedRunner.id] })
      }
    },
    onError: (err) => {
      const msg = err instanceof Error ? err.message : String(err)
      setError(
        msg.includes('capability_denied')
          ? `${msg} — registering projects on T3 requires a full-access pairing.`
          : msg,
      )
    },
  })

  if (!draft) return null

  const isLaunching = launchT3Mutation.isPending || launchAcpMutation.isPending

  const handleLaunch = (e: React.FormEvent) => {
    e.preventDefault()
    setError(null)
    if (!selectedRunner) {
      setError('Add and select a runner first.')
      return
    }
    if (!prompt.trim()) {
      setError('Prompt cannot be empty.')
      return
    }

    if (selectedRunner.kind === 'acp') {
      launchAcpMutation.mutate({
        data: {
          runnerId: selectedRunner.id,
          repoKey: draft.repoKey,
          repoFullName: draft.repoFullName ?? null,
          localPath: draft.localPath ?? null,
          watcherId: draft.watcherId ?? null,
          taskId: draft.taskId ?? null,
          title: title.trim() || draft.title,
          prompt: prompt.trim(),
          acpCwd: acpCwd.trim() || selectedRunner.defaultCwd || draft.localPath || null,
        },
      })
      return
    }

    const env = t3Discovery?.environments.find((e) => e.environmentId === t3EnvId)
    const chosenModel = modelOptions.find((m) => m.key === t3ModelKey) ?? null
    launchT3Mutation.mutate({
      data: {
        runnerId: selectedRunner.id,
        environmentId: env?.environmentId ?? selectedRunner.environmentId,
        environmentLabel: env?.label ?? selectedRunner.label,
        isHub: env ? env.isHub : true,
        projectId: t3WorkspaceStrategy === 'scratch' ? null : t3ProjectId || null,
        workspaceStrategy: !t3ProjectId ? 'scratch' : t3WorkspaceStrategy,
        baseRef: t3WorkspaceStrategy === 'worktree' ? t3BaseRef.trim() || null : null,
        modelSelection: chosenModel
          ? {
              instanceId: chosenModel.instanceId,
              model: chosenModel.model,
              label: chosenModel.label,
            }
          : null,
        repoKey: draft.repoKey,
        repoFullName: draft.repoFullName ?? null,
        localPath: draft.localPath ?? null,
        watcherId: draft.watcherId ?? null,
        taskId: draft.taskId ?? null,
        title: title.trim() || draft.title,
        prompt: prompt.trim(),
      },
    })
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-[2px]">
      <div className="fixed inset-0" onClick={onClose} />
      <form
        onSubmit={handleLaunch}
        className="relative z-10 flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-white/10 bg-[#0e131e] shadow-2xl"
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-white/8 px-5 py-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-sky-500/20 text-sky-300 ring-1 ring-sky-400/30">
              <Bot className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-sm font-bold text-white">Dispatch Agent Task</h2>
              <p className="font-mono text-[11px] text-slate-400">
                {draft.repoKey}
                {draft.watcherId ? ` · watcher: ${draft.watcherId}` : ''}
                {draft.taskId ? ` · task: ${draft.taskId}` : ''}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-white/10 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {runners.length === 0 ? (
            <div className="rounded-xl border border-amber-500/25 bg-amber-500/10 p-4 text-xs text-amber-200">
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-2">
                  <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" />
                  <span>
                    No ACP or T3 runners configured yet. Configure a runner first to dispatch tasks.
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    onClose()
                    onOpenRunnersSettings()
                  }}
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-amber-500/25 px-3 py-1.5 font-semibold text-amber-100 hover:bg-amber-500/35"
                >
                  <Settings className="h-3.5 w-3.5" />
                  Configure Runners
                </button>
              </div>
            </div>
          ) : (
            <>
              {/* Runner selector */}
              <div>
                <div className="mb-1.5 flex items-center justify-between">
                  <label className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                    Target Runner
                  </label>
                  <button
                    type="button"
                    onClick={() => {
                      onClose()
                      onOpenRunnersSettings()
                    }}
                    className="text-[10px] text-sky-400 hover:underline"
                  >
                    Manage runners
                  </button>
                </div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {runners.map((r) => (
                    <button
                      key={r.id}
                      type="button"
                      onClick={() => setSelectedRunnerId(r.id)}
                      className={cn(
                        'flex items-center gap-2.5 rounded-xl border px-3 py-2 text-left transition',
                        selectedRunnerId === r.id
                          ? r.kind === 't3'
                            ? 'border-violet-500/50 bg-violet-500/15 text-white'
                            : 'border-sky-500/50 bg-sky-500/15 text-white'
                          : 'border-white/8 bg-[#111622] text-slate-300 hover:border-white/15',
                      )}
                    >
                      {r.kind === 't3' ? (
                        <Network className="h-4 w-4 shrink-0 text-violet-400" />
                      ) : (
                        <Server className="h-4 w-4 shrink-0 text-sky-400" />
                      )}
                      <div className="min-w-0">
                        <div className="truncate text-xs font-semibold">{r.label}</div>
                        <div className="truncate font-mono text-[10px] text-slate-400">
                          {r.kind === 't3' ? `T3 · ${r.access}` : `ACP · ${r.transport}`}
                        </div>
                      </div>
                    </button>
                  ))}
                </div>
              </div>

              {/* T3 Target Machine, Project, Worktree & Model */}
              {selectedRunner?.kind === 't3' && (
                <div className="space-y-3 rounded-xl border border-violet-500/20 bg-violet-500/[0.04] p-3.5">
                  {t3DiscoveryQuery.isLoading ? (
                    <div className="flex items-center gap-2 text-xs text-slate-400">
                      <Loader2 className="h-3.5 w-3.5 animate-spin text-violet-400" />
                      Discovering T3 environments, projects, and models…
                    </div>
                  ) : t3Discovery?.error ? (
                    <div className="text-xs text-rose-300">
                      Hub discovery failed: {t3Discovery.error}
                    </div>
                  ) : (
                    <>
                      {/* Linked Machines */}
                      <div>
                        <label className="mb-1.5 block text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                          Target Machine (T3 Network)
                        </label>
                        <div className="flex flex-wrap gap-1.5">
                          {(t3Discovery?.environments ?? []).map((env) => {
                            const load =
                              env.loadAvg && env.loadAvg.length > 0
                                ? `load ${env.loadAvg[0].toFixed(2)}`
                                : null
                            return (
                              <button
                                key={env.environmentId}
                                type="button"
                                disabled={!env.online}
                                onClick={() => setT3EnvId(env.environmentId)}
                                className={cn(
                                  'inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs transition',
                                  t3EnvId === env.environmentId
                                    ? 'border-violet-400/60 bg-violet-500/25 text-white'
                                    : env.online
                                      ? 'border-white/10 bg-[#0b0e14] text-slate-300 hover:border-white/20'
                                      : 'cursor-not-allowed border-white/5 bg-[#0b0e14]/50 text-slate-500 opacity-60',
                                )}
                              >
                                <Cpu className="h-3.5 w-3.5 text-violet-300" />
                                <span className="font-medium">{env.label}</span>
                                {env.isHub && (
                                  <span className="rounded bg-white/10 px-1 text-[9px] text-sky-300">
                                    hub
                                  </span>
                                )}
                                {load && (
                                  <span className="font-mono text-[10px] text-slate-400">
                                    {load}
                                  </span>
                                )}
                                {!env.online && (
                                  <span className="text-[10px] text-rose-400">offline</span>
                                )}
                              </button>
                            )
                          })}
                        </div>
                      </div>

                      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                        <div>
                          <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                            T3 Project
                          </label>
                          <select
                            value={t3ProjectId}
                            onChange={(e) => {
                              setT3ProjectId(e.target.value)
                              if (!e.target.value) setT3WorkspaceStrategy('scratch')
                              else if (t3WorkspaceStrategy === 'scratch')
                                setT3WorkspaceStrategy('worktree')
                            }}
                            className="w-full rounded-lg border border-white/10 bg-[#0b0e14] px-2.5 py-1.5 text-xs text-slate-100 outline-none focus:border-violet-500/50"
                          >
                            <option value="">Scratch folder (no registered project)</option>
                            {envProjects.map((p) => (
                              <option key={p.id} value={p.id}>
                                {p.name}
                                {p.workspaceRoot ? ` (${p.workspaceRoot})` : ''}
                              </option>
                            ))}
                          </select>
                        </div>

                        <div>
                          <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                            Model (optional)
                          </label>
                          <select
                            value={t3ModelKey}
                            onChange={(e) => setT3ModelKey(e.target.value)}
                            className="w-full rounded-lg border border-white/10 bg-[#0b0e14] px-2.5 py-1.5 text-xs text-slate-100 outline-none focus:border-violet-500/50"
                          >
                            <option value="">Project / environment default</option>
                            {modelOptions.map((m) => (
                              <option key={m.key} value={m.key}>
                                {m.label}
                              </option>
                            ))}
                          </select>
                        </div>
                      </div>

                      {!t3ProjectId && selectedRunner.kind === 't3' && (
                        <div className="rounded-lg border border-white/8 bg-[#0b0e14]/90 p-2.5 text-[11px]">
                          {!clonePanelOpen ? (
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="text-slate-400">
                                <code className="text-slate-200">{draft.repoKey}</code> is not yet
                                registered as a T3 project on this machine.
                              </span>
                              <button
                                type="button"
                                onClick={() => {
                                  const activeEnv = t3Discovery?.environments.find(
                                    (e) => e.environmentId === t3EnvId,
                                  )
                                  const isLocalHub = activeEnv ? activeEnv.isHub : true
                                  setCloneSkipGit(Boolean(isLocalHub && draft.localPath))
                                  setCloneDestPath(
                                    isLocalHub && draft.localPath
                                      ? draft.localPath
                                      : `~/dev/oss/${draft.repoKey}`,
                                  )
                                  setClonePanelOpen(true)
                                }}
                                className="inline-flex items-center gap-1 rounded-md border border-violet-500/35 bg-violet-500/15 px-2 py-1 text-[10px] font-semibold text-violet-200 hover:bg-violet-500/25"
                              >
                                <Download className="h-3 w-3" />
                                Clone / Register Project
                              </button>
                            </div>
                          ) : (
                            <div className="space-y-2">
                              <div className="flex items-center justify-between">
                                <span className="font-semibold text-violet-200">
                                  Register {draft.repoKey} on target T3 machine
                                </span>
                                <button
                                  type="button"
                                  onClick={() => setClonePanelOpen(false)}
                                  className="text-slate-500 hover:text-slate-200"
                                >
                                  <X className="h-3.5 w-3.5" />
                                </button>
                              </div>
                              <div className="flex flex-wrap items-center gap-3 text-[10px] text-slate-300">
                                <label className="flex cursor-pointer items-center gap-1.5">
                                  <input
                                    type="radio"
                                    checked={cloneSkipGit}
                                    onChange={() => setCloneSkipGit(true)}
                                    className="accent-violet-500"
                                  />
                                  Register existing checkout
                                </label>
                                <label className="flex cursor-pointer items-center gap-1.5">
                                  <input
                                    type="radio"
                                    checked={!cloneSkipGit}
                                    onChange={() => setCloneSkipGit(false)}
                                    className="accent-violet-500"
                                  />
                                  Clone from remote first
                                </label>
                              </div>
                              <input
                                type="text"
                                value={cloneDestPath}
                                onChange={(e) => setCloneDestPath(e.target.value)}
                                placeholder="/path/to/repo"
                                className="w-full rounded border border-white/10 bg-[#111622] px-2 py-1 font-mono text-[11px] text-slate-100 outline-none focus:border-violet-500/50"
                              />
                              <div className="flex items-center justify-between gap-2">
                                <span className="truncate font-mono text-[10px] text-slate-500">
                                  {cloneSkipGit
                                    ? 'Calls t3_project_create'
                                    : `Remote: ${draft.repoUrl ?? (draft.repoFullName ? `https://github.com/${draft.repoFullName}.git` : 'missing URL')}`}
                                </span>
                                <button
                                  type="button"
                                  disabled={cloneProjectMutation.isPending || !cloneDestPath.trim()}
                                  onClick={() => {
                                    const activeEnv = t3Discovery?.environments.find(
                                      (e) => e.environmentId === t3EnvId,
                                    )
                                    const remoteUrl =
                                      draft.repoUrl ??
                                      (draft.repoFullName
                                        ? `https://github.com/${draft.repoFullName}.git`
                                        : null)
                                    cloneProjectMutation.mutate({
                                      data: {
                                        runnerId: selectedRunner.id,
                                        environmentId:
                                          activeEnv?.environmentId ?? selectedRunner.environmentId,
                                        isHub: activeEnv ? activeEnv.isHub : true,
                                        title: draft.repoKey,
                                        destinationPath: cloneDestPath.trim(),
                                        remoteUrl: cloneSkipGit ? null : remoteUrl,
                                        skipClone: cloneSkipGit,
                                      },
                                    })
                                  }}
                                  className="inline-flex shrink-0 items-center gap-1 rounded-md bg-violet-500/25 px-2.5 py-1 text-[11px] font-semibold text-violet-100 hover:bg-violet-500/35 disabled:opacity-50"
                                >
                                  {cloneProjectMutation.isPending ? (
                                    <Loader2 className="h-3 w-3 animate-spin" />
                                  ) : (
                                    <Download className="h-3 w-3" />
                                  )}
                                  {cloneSkipGit ? 'Register' : 'Clone & Register'}
                                </button>
                              </div>
                            </div>
                          )}
                        </div>
                      )}

                      {t3ProjectId && (
                        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                          <div>
                            <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                              Workspace Isolation
                            </label>
                            <div className="flex gap-1.5">
                              {(
                                [
                                  ['worktree', 'Isolated Worktree'],
                                  ['default', 'Project Checkout'],
                                ] as const
                              ).map(([val, lbl]) => (
                                <button
                                  key={val}
                                  type="button"
                                  onClick={() => setT3WorkspaceStrategy(val)}
                                  className={cn(
                                    'flex-1 rounded-lg border px-2.5 py-1.5 text-[11px] font-medium transition',
                                    t3WorkspaceStrategy === val
                                      ? 'border-violet-400/50 bg-violet-500/20 text-violet-100'
                                      : 'border-white/8 bg-[#0b0e14] text-slate-400',
                                  )}
                                >
                                  <GitBranch className="mr-1 inline h-3 w-3" />
                                  {lbl}
                                </button>
                              ))}
                            </div>
                          </div>

                          {t3WorkspaceStrategy === 'worktree' && (
                            <div>
                              <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                                Worktree Base Ref
                              </label>
                              <input
                                type="text"
                                value={t3BaseRef}
                                onChange={(e) => setT3BaseRef(e.target.value)}
                                placeholder="origin/main"
                                className="w-full rounded-lg border border-white/10 bg-[#0b0e14] px-2.5 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-violet-500/50"
                              />
                            </div>
                          )}
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}

              {/* ACP CWD */}
              {selectedRunner?.kind === 'acp' && (
                <div className="rounded-xl border border-sky-500/20 bg-sky-500/[0.04] p-3.5">
                  <label className="mb-1 flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                    <FolderGit2 className="h-3 w-3 text-sky-400" />
                    Session Working Directory (cwd)
                  </label>
                  <input
                    type="text"
                    value={acpCwd}
                    onChange={(e) => setAcpCwd(e.target.value)}
                    placeholder={selectedRunner.defaultCwd ?? '/home/phil65/dev/oss/...'}
                    className="w-full rounded-lg border border-white/10 bg-[#0b0e14] px-2.5 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-sky-500/50"
                  />
                  <p className="mt-1 text-[10px] text-slate-500">
                    Opens a live <code className="text-sky-300">acp-web</code> session drawer with
                    streaming output, tool diffs, approvals, and steer/queue.
                  </p>
                </div>
              )}
            </>
          )}

          {/* Sync Strategy & Delivery controls */}
          <div className="space-y-3 rounded-xl border border-white/8 bg-[#111622]/70 p-3.5">
            {hasSyncStrategy && (
              <div>
                <div className="mb-1.5 flex items-center justify-between">
                  <label className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                    Sync Strategy
                  </label>
                  <span className="text-[10px] text-slate-500">
                    {syncStrategy === 'triage'
                      ? 'Safe bumps → code/PR · breaking/major → GitHub issue'
                      : syncStrategy === 'implement-all'
                        ? 'Attempt full upgrade end-to-end'
                        : 'Read-only analysis · opens/updates GitHub issue only'}
                  </span>
                </div>
                <div className="grid grid-cols-3 gap-1.5">
                  {(
                    [
                      ['triage', 'Triage', Scale],
                      ['implement-all', 'Implement All', Play],
                      ['issue-only', 'Issue Only', CircleDot],
                    ] as const
                  ).map(([val, lbl, Icon]) => (
                    <button
                      key={val}
                      type="button"
                      onClick={() => {
                        setSyncStrategy(val)
                        setPrompt((prev) =>
                          applyDispatchOptionsToPrompt(prev, {
                            kind: draft.kind,
                            strategy: val,
                            delivery: deliveryMode,
                          }),
                        )
                      }}
                      className={cn(
                        'flex items-center justify-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[11px] font-medium transition',
                        syncStrategy === val
                          ? 'border-amber-400/50 bg-amber-500/15 text-amber-100'
                          : 'border-white/8 bg-[#0b0e14] text-slate-400 hover:border-white/15 hover:text-slate-200',
                      )}
                    >
                      <Icon className="h-3 w-3 shrink-0" />
                      {lbl}
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div>
              <div className="mb-1.5 flex items-center justify-between">
                <label className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                  Delivery
                </label>
                <span className="text-[10px] text-slate-500">
                  {hasSyncStrategy && syncStrategy === 'issue-only'
                    ? 'Read-only — no branch or PR created'
                    : !deliveryTouched
                      ? isRemoteTarget
                        ? 'auto: remote target → Draft PR'
                        : 'auto: local target → keep local'
                      : deliveryMode === 'local'
                        ? 'Leave changes in local working tree / worktree'
                        : deliveryMode === 'draft-pr'
                          ? 'Commit on branch, push & open Draft PR'
                          : 'Commit on branch, push & open Ready PR'}
                </span>
              </div>
              <div className="grid grid-cols-3 gap-1.5">
                {(
                  [
                    ['local', 'Local Only', GitBranch],
                    ['draft-pr', 'Draft PR', GitPullRequest],
                    ['pr', 'Ready PR', GitPullRequest],
                  ] as const
                ).map(([val, lbl, Icon]) => {
                  const disabled = Boolean(hasSyncStrategy && syncStrategy === 'issue-only')
                  return (
                    <button
                      key={val}
                      type="button"
                      disabled={disabled}
                      onClick={() => {
                        setDeliveryTouched(true)
                        setDeliveryMode(val)
                        setPrompt((prev) =>
                          applyDispatchOptionsToPrompt(prev, {
                            kind: draft.kind,
                            strategy: hasSyncStrategy ? syncStrategy : null,
                            delivery: val,
                          }),
                        )
                      }}
                      className={cn(
                        'flex items-center justify-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[11px] font-medium transition',
                        disabled
                          ? 'cursor-not-allowed border-white/5 bg-[#0b0e14]/50 text-slate-600 opacity-50'
                          : deliveryMode === val
                            ? 'border-sky-400/50 bg-sky-500/15 text-sky-100'
                            : 'border-white/8 bg-[#0b0e14] text-slate-400 hover:border-white/15 hover:text-slate-200',
                      )}
                    >
                      <Icon className="h-3 w-3 shrink-0" />
                      {lbl}
                    </button>
                  )
                })}
              </div>
            </div>
          </div>

          {/* Title & Prompt */}
          <div>
            <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-slate-500">
              Task Title
            </label>
            <input
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              className="w-full rounded-lg border border-white/10 bg-[#0b0e14] px-3 py-1.5 text-xs text-slate-100 outline-none focus:border-sky-500/50"
            />
          </div>

          <div>
            <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-slate-500">
              Prompt
            </label>
            <textarea
              rows={9}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              className="w-full rounded-lg border border-white/10 bg-[#0b0e14] p-3 font-mono text-[11px] leading-relaxed text-slate-200 outline-none focus:border-sky-500/50"
            />
          </div>

          {error && (
            <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
              {error}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between border-t border-white/8 bg-[#111622] px-5 py-3">
          <span className="text-[11px] text-slate-500">
            {selectedRunner?.kind === 't3'
              ? 'Launches a T3 thread & returns a deep-link to T3 Code.'
              : selectedRunner?.kind === 'acp'
                ? 'Starts a live ACP v2/v1 session right inside RepoDeck.'
                : 'Select a runner above.'}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-white/10 px-3 py-1.5 text-xs text-slate-300 hover:bg-white/5"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={!selectedRunner || isLaunching}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-lg px-4 py-1.5 text-xs font-semibold transition disabled:opacity-50',
                selectedRunner?.kind === 't3'
                  ? 'bg-violet-500/30 text-violet-100 ring-1 ring-violet-400/50 hover:bg-violet-500/40'
                  : 'bg-sky-500/30 text-sky-100 ring-1 ring-sky-400/50 hover:bg-sky-500/40',
              )}
            >
              {isLaunching ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Play className="h-3.5 w-3.5" />
              )}
              {selectedRunner?.kind === 't3' ? 'Launch on T3 Network' : 'Launch ACP Session'}
            </button>
          </div>
        </div>
      </form>
    </div>
  )
}
