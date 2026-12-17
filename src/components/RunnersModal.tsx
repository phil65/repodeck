import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Bot,
  CheckCircle2,
  Cpu,
  Download,
  ExternalLink,
  KeyRound,
  Loader2,
  Network,
  Package,
  Plus,
  RefreshCw,
  Search,
  Server,
  Sparkles,
  Terminal,
  Trash2,
  X,
  XCircle,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import {
  autoPairLocalT3Fn,
  detectLocalRunnersFn,
  discoverT3HubFn,
  getRunners,
  installAcpRegistryAgentFn,
  listAcpRegistryFn,
  pairT3NativeQuotaFn,
  pairT3RunnerFn,
  removeRunnerFn,
  saveAcpRunnerFn,
  testAcpRunnerFn,
} from '../functions/runners'
import { cn, formatRelativeTime } from '../lib/utils'
import type {
  AcpTransportKind,
  RunnerSummary,
  T3AccessLevel,
  T3RunnerSummary,
} from '../lib/runner-types'

interface RunnersModalProps {
  open: boolean
  isServerMirror?: boolean
  onClose: () => void
}

const ACP_PRESETS: Array<{
  label: string
  transport: AcpTransportKind
  url?: string
  command?: string
  args?: string[]
  unsetEnv?: string[]
  defaultCwd?: string
  tokenEnv?: string
  localOnly?: boolean
  hint: string
}> = [
  {
    label: 'Antigravity (agy acp)',
    transport: 'stdio',
    command: 'agy',
    args: ['acp'],
    localOnly: true,
    hint: 'Local Antigravity CLI over stdio ACP (OAuth login)',
  },
  {
    label: 'agentpool (stdio)',
    transport: 'stdio',
    command: 'uvx',
    args: ['agentpool', 'serve-acp'],
    localOnly: true,
    hint: 'Local agentpool ACP server over stdio',
  },
  {
    label: 'Local acp-web bridge',
    transport: 'websocket',
    url: 'ws://127.0.0.1:4174',
    localOnly: true,
    hint: 'Run: bunx acp-web bridge --agent claude-agent-acp',
  },
  {
    label: 'phil65.cloud agentpool (tailnet HTTP)',
    transport: 'http-sse',
    url: 'http://phil65-cloud:8765/acp',
    defaultCwd: '/home/agent/work',
    tokenEnv: 'AGENTPOOL_ACP_TOKEN',
    hint: 'agentpool-acp.service on phil65-cloud (tailnet-only Streamable HTTP, detached sessions)',
  },
]

const T3_ACCESS_OPTIONS: Array<{ value: T3AccessLevel; label: string; desc: string }> = [
  { value: 'auto', label: 'auto', desc: 'Run edits & tools without asking (recommended for syncs)' },
  { value: 'auto-accept-edits', label: 'auto-accept-edits', desc: 'Auto-approve file edits; ask before shell commands' },
  { value: 'approval-required', label: 'approval-required', desc: 'Approve commands/edits in T3 Code UI' },
  { value: 'full-access', label: 'full-access', desc: 'Includes creating/cloning projects & full control' },
  { value: 'read-only', label: 'read-only', desc: 'Inspect & analyze only' },
]

function T3HubPeersPreview({ runner }: { runner: T3RunnerSummary }) {
  const query = useQuery({
    queryKey: ['t3-hub-discovery', runner.id],
    queryFn: () => discoverT3HubFn({ data: { runnerId: runner.id } }),
    staleTime: 30_000,
  })

  if (query.isLoading) {
    return (
      <div className="mt-2 flex items-center gap-1.5 text-[11px] text-slate-400">
        <Loader2 className="h-3 w-3 animate-spin text-sky-400" />
        Probing T3 hub & linked environments…
      </div>
    )
  }

  const data = query.data
  if (!data) return null

  if (data.error) {
    return (
      <div className="mt-2 rounded-md border border-rose-500/25 bg-rose-500/10 px-2.5 py-1.5 text-[11px] text-rose-300">
        {data.error}
      </div>
    )
  }

  return (
    <div className="mt-2 flex flex-wrap items-center gap-1.5">
      {data.environments.map((env) => {
        const projCount = data.projectsByEnv[env.environmentId]?.length ?? 0
        const load = env.loadAvg && env.loadAvg.length > 0 ? env.loadAvg[0].toFixed(2) : null
        return (
          <span
            key={env.environmentId}
            className={cn(
              'inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-[10px]',
              env.online
                ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200'
                : 'border-white/10 bg-white/5 text-slate-400',
            )}
            title={env.error ?? `${env.hostname ?? env.label} (${env.environmentId})`}
          >
            <span
              className={cn(
                'h-1.5 w-1.5 rounded-full',
                env.online ? 'bg-emerald-400' : 'bg-slate-500',
              )}
            />
            <span className="font-medium">{env.label}</span>
            {env.isHub && <span className="text-[9px] text-sky-300">hub</span>}
            {env.online && (
              <span className="font-mono text-[9px] text-slate-400">
                {projCount} proj{load ? ` · load ${load}` : ''}
              </span>
            )}
          </span>
        )
      })}
      <button
        type="button"
        onClick={() => query.refetch()}
        className="rounded p-0.5 text-slate-500 hover:bg-white/10 hover:text-slate-300"
        title="Refresh linked environments"
      >
        <RefreshCw className={cn('h-3 w-3', query.isFetching && 'animate-spin')} />
      </button>
    </div>
  )
}

export function RunnersModal({ open, isServerMirror = false, onClose }: RunnersModalProps) {
  const queryClient = useQueryClient()
  const [addKind, setAddKind] = useState<'t3' | 'registry' | 'acp'>(
    isServerMirror ? 't3' : 'registry',
  )

  // ACP Registry browser state
  const [registrySearch, setRegistrySearch] = useState('')
  const [installingId, setInstallingId] = useState<string | null>(null)

  // ACP form
  const [acpLabel, setAcpLabel] = useState('')
  const [acpTransport, setAcpTransport] = useState<AcpTransportKind>(
    isServerMirror ? 'http-sse' : 'stdio',
  )
  const [acpUrl, setAcpUrl] = useState('')
  const [acpCommand, setAcpCommand] = useState('')
  const [acpArgsText, setAcpArgsText] = useState('')
  const [acpUnsetEnvText, setAcpUnsetEnvText] = useState('')
  const [acpTokenEnv, setAcpTokenEnv] = useState('')
  const [acpBearerToken, setAcpBearerToken] = useState('')
  const [acpDefaultCwd, setAcpDefaultCwd] = useState('')

  // T3 form
  const [t3Label, setT3Label] = useState('Local T3 Hub')
  const [t3Url, setT3Url] = useState('http://127.0.0.1:3773')
  const [t3Code, setT3Code] = useState('')
  const [t3Access, setT3Access] = useState<T3AccessLevel>('auto')

  const [formError, setFormError] = useState<string | null>(null)
  const [nativeQuotaRunnerId, setNativeQuotaRunnerId] = useState<string | null>(null)
  const [nativeQuotaCode, setNativeQuotaCode] = useState('')
  const [testResults, setTestResults] = useState<Record<string, { ok: boolean; detail: string }>>(
    {},
  )

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  const runnersQuery = useQuery({
    queryKey: ['runners-list'],
    queryFn: () => getRunners(),
    enabled: open,
  })

  const detectedQuery = useQuery({
    queryKey: ['detected-local-runners'],
    queryFn: () => detectLocalRunnersFn(),
    enabled: open && !isServerMirror,
    staleTime: 10_000,
  })

  const registryQuery = useQuery({
    queryKey: ['acp-registry'],
    queryFn: () => listAcpRegistryFn({ data: { force: false } }),
    enabled: open && !isServerMirror && addKind === 'registry',
    staleTime: 5 * 60_000,
  })

  const installRegistryMutation = useMutation({
    mutationFn: (payload: { agentId: string; via?: 'binary' | 'npx' | 'uvx' }) => {
      setInstallingId(payload.agentId)
      return installAcpRegistryAgentFn({ data: payload })
    },
    onSuccess: ({ runners }) => {
      setInstallingId(null)
      queryClient.setQueryData(['runners-list'], runners)
      queryClient.invalidateQueries({ queryKey: ['acp-registry'] })
      queryClient.invalidateQueries({ queryKey: ['quota-overview'] })
      setFormError(null)
    },
    onError: (err) => {
      setInstallingId(null)
      setFormError(err instanceof Error ? err.message : String(err))
    },
  })

  const saveAcpMutation = useMutation({
    mutationFn: saveAcpRunnerFn,
    onSuccess: (updated) => {
      queryClient.setQueryData(['runners-list'], updated)
      queryClient.invalidateQueries({ queryKey: ['detected-local-runners'] })
      queryClient.invalidateQueries({ queryKey: ['quota-overview'] })
      setAcpLabel('')
      setAcpUrl('')
      setAcpCommand('')
      setAcpArgsText('')
      setAcpUnsetEnvText('')
      setAcpTokenEnv('')
      setAcpBearerToken('')
      setAcpDefaultCwd('')
      setFormError(null)
    },
    onError: (err) => setFormError(err instanceof Error ? err.message : String(err)),
  })

  const pairT3Mutation = useMutation({
    mutationFn: pairT3RunnerFn,
    onSuccess: ({ runners }) => {
      queryClient.setQueryData(['runners-list'], runners)
      queryClient.invalidateQueries({ queryKey: ['detected-local-runners'] })
      setT3Code('')
      setFormError(null)
    },
    onError: (err) => setFormError(err instanceof Error ? err.message : String(err)),
  })

  const autoPairT3Mutation = useMutation({
    mutationFn: autoPairLocalT3Fn,
    onSuccess: ({ runners }) => {
      queryClient.setQueryData(['runners-list'], runners)
      queryClient.invalidateQueries({ queryKey: ['detected-local-runners'] })
      setT3Code('')
      setFormError(null)
    },
    onError: (err) => setFormError(err instanceof Error ? err.message : String(err)),
  })

  const removeMutation = useMutation({
    mutationFn: removeRunnerFn,
    onSuccess: (updated) => {
      queryClient.setQueryData(['runners-list'], updated)
      queryClient.invalidateQueries({ queryKey: ['detected-local-runners'] })
    },
  })

  const testAcpMutation = useMutation({
    mutationFn: (id: string) => testAcpRunnerFn({ data: { id } }),
    onSuccess: (res, id) => {
      setTestResults((prev) => ({ ...prev, [id]: res }))
    },
  })

  const pairNativeQuotaMutation = useMutation({
    mutationFn: (payload: { runnerId: string; pairingCode?: string; autoLocal?: boolean }) =>
      pairT3NativeQuotaFn({ data: payload }),
    onSuccess: (updated) => {
      queryClient.setQueryData(['runners-list'], updated)
      queryClient.invalidateQueries({ queryKey: ['quota-overview'] })
      setNativeQuotaRunnerId(null)
      setNativeQuotaCode('')
      setFormError(null)
    },
    onError: (err) => setFormError(err instanceof Error ? err.message : String(err)),
  })

  const filteredRegistryAgents = useMemo(() => {
    const agents = registryQuery.data?.agents ?? []
    const q = registrySearch.trim().toLowerCase()
    if (!q) return agents
    return agents.filter(
      (a) =>
        a.name.toLowerCase().includes(q) ||
        a.id.toLowerCase().includes(q) ||
        a.description.toLowerCase().includes(q),
    )
  }, [registryQuery.data?.agents, registrySearch])

  if (!open) return null

  const runners: RunnerSummary[] = runnersQuery.data ?? []

  const handleAddAcp = (e: React.FormEvent) => {
    e.preventDefault()
    setFormError(null)
    if (acpTransport === 'stdio') {
      if (!acpLabel.trim() || !acpCommand.trim()) {
        setFormError('Label and command are required for a stdio ACP runner.')
        return
      }
      const args = acpArgsText
        .trim()
        .split(/\s+/)
        .filter(Boolean)
      const unsetEnv = acpUnsetEnvText
        .split(/[,\s]+/)
        .map((s) => s.trim())
        .filter(Boolean)
      saveAcpMutation.mutate({
        data: {
          label: acpLabel.trim(),
          transport: 'stdio',
          command: acpCommand.trim(),
          args: args.length > 0 ? args : undefined,
          unsetEnv: unsetEnv.length > 0 ? unsetEnv : undefined,
          defaultCwd: acpDefaultCwd.trim() || undefined,
        },
      })
      return
    }
    if (!acpLabel.trim() || !acpUrl.trim()) {
      setFormError('Label and endpoint URL are required.')
      return
    }
    saveAcpMutation.mutate({
      data: {
        label: acpLabel.trim(),
        transport: acpTransport,
        url: acpUrl.trim(),
        tokenEnv: acpTokenEnv.trim() || undefined,
        bearerToken: acpBearerToken.trim() || undefined,
        defaultCwd: acpDefaultCwd.trim() || undefined,
      },
    })
  }

  const handlePairT3 = (e: React.FormEvent) => {
    e.preventDefault()
    setFormError(null)
    if (!t3Label.trim() || !t3Url.trim() || !t3Code.trim()) {
      setFormError('Label, T3 server URL, and pairing code are required.')
      return
    }
    pairT3Mutation.mutate({
      data: {
        label: t3Label.trim(),
        baseUrl: t3Url.trim(),
        pairingCode: t3Code.trim(),
        access: t3Access,
      },
    })
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-[2px]">
      <div className="fixed inset-0" onClick={onClose} />
      <div className="relative z-10 flex max-h-[88vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-white/10 bg-[#0e131e] shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-white/8 px-5 py-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-violet-500/20 text-violet-300 ring-1 ring-violet-400/30">
              <Bot className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-sm font-bold text-white">Agent Runners &amp; T3 Network</h2>
              <p className="text-[11px] text-slate-400">
                Dispatch sync tasks via{' '}
                <code className="text-sky-300">acp-web</code> (ACP v2/v1) or{' '}
                <code className="text-violet-300">T3 Code /mcp</code> (multi-machine network)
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

        <div className="flex-1 space-y-5 overflow-y-auto px-5 py-4">
          {/* Auto-detected local loopback runners */}
          {!isServerMirror &&
            (detectedQuery.data ?? []).filter((d) => !d.alreadyConfigured).length > 0 && (
            <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/[0.07] p-3.5">
              <div className="mb-2 flex items-center justify-between text-[11px]">
                <span className="flex items-center gap-1.5 font-semibold text-emerald-200">
                  <Sparkles className="h-3.5 w-3.5 text-emerald-400" />
                  Detected Running Locally
                </span>
                <button
                  type="button"
                  onClick={() => detectedQuery.refetch()}
                  className="text-[10px] text-emerald-300/80 hover:text-emerald-200"
                >
                  Rescan
                </button>
              </div>
              <div className="space-y-1.5">
                {(detectedQuery.data ?? [])
                  .filter((d) => !d.alreadyConfigured)
                  .map((d) => (
                    <div
                      key={`${d.kind}:${d.url}`}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-white/8 bg-[#0b0e14]/80 px-3 py-2 text-xs"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className="font-semibold text-slate-100">{d.label}</span>
                          <span className="font-mono text-[10px] text-slate-400">{d.url}</span>
                        </div>
                        {d.detail && (
                          <p className="truncate font-mono text-[10px] text-slate-500">
                            {d.detail}
                          </p>
                        )}
                      </div>
                      <button
                        type="button"
                        disabled={autoPairT3Mutation.isPending || saveAcpMutation.isPending}
                        onClick={() => {
                          setFormError(null)
                          if (d.kind === 't3') {
                            autoPairT3Mutation.mutate({
                              data: {
                                label: d.label,
                                baseUrl: d.url,
                                access: t3Access,
                              },
                            })
                          } else {
                            saveAcpMutation.mutate({
                              data: {
                                label: d.label,
                                transport: d.transport ?? 'websocket',
                                url: d.url,
                              },
                            })
                          }
                        }}
                        className="inline-flex shrink-0 items-center gap-1 rounded-md bg-emerald-500/25 px-2.5 py-1 text-[11px] font-semibold text-emerald-100 hover:bg-emerald-500/35 disabled:opacity-50"
                      >
                        <Plus className="h-3 w-3" />
                        {d.kind === 't3' ? '1-Click Auto-Pair' : 'Add Runner'}
                      </button>
                    </div>
                  ))}
              </div>
            </div>
          )}

          {/* Configured runners */}
          <div className="space-y-2">
            <h3 className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
              Configured Runners ({runners.length})
            </h3>

            {runners.length === 0 ? (
              <div className="rounded-xl border border-dashed border-white/10 bg-[#111622] px-4 py-5 text-center text-xs text-slate-400">
                No runners configured yet. Pair a T3 Code server or add an ACP endpoint below to
                dispatch sync tasks directly from RepoDeck.
              </div>
            ) : (
              runners.map((r) => (
                <div
                  key={r.id}
                  className="rounded-xl border border-white/8 bg-[#111622] px-3.5 py-3"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={cn(
                            'inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase',
                            r.kind === 't3'
                              ? 'bg-violet-500/20 text-violet-300'
                              : 'bg-sky-500/20 text-sky-300',
                          )}
                        >
                          {r.kind === 't3' ? (
                            <>
                              <Network className="h-2.5 w-2.5" />
                              T3 Network
                            </>
                          ) : r.transport === 'stdio' ? (
                            <>
                              <Terminal className="h-2.5 w-2.5" />
                              ACP · stdio
                            </>
                          ) : (
                            <>
                              <Server className="h-2.5 w-2.5" />
                              ACP · {r.transport}
                            </>
                          )}
                        </span>
                        <span className="font-semibold text-slate-100">{r.label}</span>
                        {r.kind === 'acp' && r.registryId && (
                          <span className="inline-flex items-center gap-1 rounded bg-sky-500/15 px-1.5 py-0.5 font-mono text-[10px] text-sky-300">
                            <Package className="h-2.5 w-2.5" />
                            registry{r.registryVersion ? ` ${r.registryVersion}` : ''}
                          </span>
                        )}
                        {r.kind === 't3' && (
                          <>
                            <span className="rounded bg-white/6 px-1.5 py-0.5 font-mono text-[10px] text-slate-400">
                              {r.access}
                            </span>
                            {r.autoRenewLocal && (
                              <span
                                className="inline-flex items-center gap-1 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] text-emerald-300"
                                title="Token auto-renews via local t3 CLI before 30-day expiry or on 401"
                              >
                                <Sparkles className="h-2.5 w-2.5" />
                                auto-renew
                              </span>
                            )}
                            {r.hasNativeQuota && (
                              <span
                                className="inline-flex items-center gap-1 rounded bg-sky-500/15 px-1.5 py-0.5 text-[10px] text-sky-300"
                                title="T3 native WebSocket RPC paired for per-provider usage limits"
                              >
                                <CheckCircle2 className="h-2.5 w-2.5" />
                                quota
                              </span>
                            )}
                          </>
                        )}
                        {r.kind === 'acp' && r.hasToken && (
                          <span className="inline-flex items-center gap-1 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] text-emerald-300">
                            <KeyRound className="h-2.5 w-2.5" />
                            {r.tokenEnv ? `$${r.tokenEnv}` : 'Bearer'}
                          </span>
                        )}
                        {r.kind === 'acp' && r.unsetEnv && r.unsetEnv.length > 0 && (
                          <span className="rounded bg-amber-500/15 px-1.5 py-0.5 font-mono text-[10px] text-amber-300">
                            unset {r.unsetEnv.join(', ')}
                          </span>
                        )}
                      </div>

                      <div className="mt-1 truncate font-mono text-[11px] text-slate-400">
                        {r.kind === 't3'
                          ? r.baseUrl
                          : r.transport === 'stdio'
                            ? `${r.command ?? ''}${r.args?.length ? ` ${r.args.join(' ')}` : ''}`
                            : r.url}
                        {r.kind === 'acp' && r.defaultCwd && (
                          <span className="ml-2 text-slate-500">cwd: {r.defaultCwd}</span>
                        )}
                      </div>

                      {r.kind === 't3' && (
                        <div className="mt-1 text-[10px] text-slate-500">
                          env <code className="text-slate-400">{r.environmentId}</code> · token
                          expires {formatRelativeTime(r.expiresAt)}
                        </div>
                      )}
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5">
                      {r.kind === 't3' && !r.hasNativeQuota && (
                        <button
                          type="button"
                          disabled={pairNativeQuotaMutation.isPending}
                          onClick={() => {
                            if (r.autoRenewLocal && !isServerMirror) {
                              pairNativeQuotaMutation.mutate({
                                runnerId: r.id,
                                autoLocal: true,
                              })
                            } else {
                              setNativeQuotaRunnerId((cur) => (cur === r.id ? null : r.id))
                              setNativeQuotaCode('')
                            }
                          }}
                          className="rounded-md border border-sky-500/30 bg-sky-500/15 px-2 py-1 text-[11px] font-medium text-sky-200 hover:bg-sky-500/25"
                          title="Pair native WebSocket RPC token to read T3 provider usage limits"
                        >
                          {pairNativeQuotaMutation.isPending ? 'Pairing...' : 'Enable Quota'}
                        </button>
                      )}
                      {r.kind === 'acp' && (
                        <button
                          type="button"
                          onClick={() => testAcpMutation.mutate(r.id)}
                          disabled={testAcpMutation.isPending}
                          className="rounded-md border border-white/10 bg-white/5 px-2 py-1 text-[11px] text-slate-300 hover:bg-white/10"
                        >
                          Test
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() =>
                          removeMutation.mutate({ data: { id: r.id, revokeRemote: true } })
                        }
                        disabled={removeMutation.isPending}
                        className="rounded-md p-1.5 text-slate-500 hover:bg-rose-500/15 hover:text-rose-300"
                        title={
                          r.kind === 't3'
                            ? 'Remove runner & revoke T3 token'
                            : 'Remove runner'
                        }
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>

                  {r.kind === 't3' && nativeQuotaRunnerId === r.id && (
                    <form
                      onSubmit={(e) => {
                        e.preventDefault()
                        if (!nativeQuotaCode.trim()) return
                        pairNativeQuotaMutation.mutate({
                          runnerId: r.id,
                          pairingCode: nativeQuotaCode.trim(),
                        })
                      }}
                      className="mt-2.5 flex flex-wrap items-center gap-2 rounded-lg border border-sky-500/25 bg-[#0b0e14] p-2 text-xs"
                    >
                      <input
                        type="text"
                        value={nativeQuotaCode}
                        onChange={(e) => setNativeQuotaCode(e.target.value)}
                        placeholder="Paste T3 pairing code (t3 auth pairing create)"
                        className="min-w-[200px] flex-1 rounded border border-white/10 bg-[#111622] px-2 py-1 font-mono text-[11px] text-white outline-none focus:border-sky-500/50"
                      />
                      <button
                        type="submit"
                        disabled={pairNativeQuotaMutation.isPending || !nativeQuotaCode.trim()}
                        className="rounded bg-sky-500/25 px-2.5 py-1 text-[11px] font-semibold text-sky-100 hover:bg-sky-500/35 disabled:opacity-40"
                      >
                        Pair Quota
                      </button>
                      <button
                        type="button"
                        onClick={() => setNativeQuotaRunnerId(null)}
                        className="rounded bg-white/8 px-2 py-1 text-[11px] text-slate-400 hover:text-white"
                      >
                        Cancel
                      </button>
                    </form>
                  )}

                  {r.kind === 't3' && <T3HubPeersPreview runner={r} />}

                  {r.kind === 'acp' && testResults[r.id] && (
                    <div
                      className={cn(
                        'mt-2 flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-[11px]',
                        testResults[r.id].ok
                          ? 'border-emerald-500/25 bg-emerald-500/10 text-emerald-200'
                          : 'border-rose-500/25 bg-rose-500/10 text-rose-300',
                      )}
                    >
                      {testResults[r.id].ok ? (
                        <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                      ) : (
                        <XCircle className="h-3.5 w-3.5 shrink-0" />
                      )}
                      <span className="truncate">{testResults[r.id].detail}</span>
                    </div>
                  )}
                </div>
              ))
            )}
          </div>

          {/* Add new runner */}
          <div className="rounded-xl border border-white/8 bg-[#111622] p-4">
            <div className="mb-3 flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 text-xs font-semibold text-white">
                <Plus className="h-3.5 w-3.5 text-sky-400" />
                Add Runner
              </span>
              <div className="flex flex-wrap items-center rounded-lg border border-white/10 bg-[#0b0e14] p-0.5 text-[11px]">
                {!isServerMirror && (
                  <button
                    type="button"
                    onClick={() => {
                      setAddKind('registry')
                      setFormError(null)
                    }}
                    className={cn(
                      'rounded-md px-2.5 py-1 font-medium transition',
                      addKind === 'registry'
                        ? 'bg-emerald-500/25 text-emerald-200'
                        : 'text-slate-400 hover:text-slate-200',
                    )}
                  >
                    ACP Registry
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setAddKind('t3')
                    setFormError(null)
                  }}
                  className={cn(
                    'rounded-md px-2.5 py-1 font-medium transition',
                    addKind === 't3'
                      ? 'bg-violet-500/25 text-violet-200'
                      : 'text-slate-400 hover:text-slate-200',
                  )}
                >
                  T3 Network
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setAddKind('acp')
                    setFormError(null)
                  }}
                  className={cn(
                    'rounded-md px-2.5 py-1 font-medium transition',
                    addKind === 'acp'
                      ? 'bg-sky-500/25 text-sky-200'
                      : 'text-slate-400 hover:text-slate-200',
                  )}
                >
                  ACP Custom
                </button>
              </div>
            </div>

            {addKind === 'registry' && !isServerMirror ? (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400">
                  <span>
                    Official{' '}
                    <a
                      href="https://github.com/agentclientprotocol/registry"
                      target="_blank"
                      rel="noreferrer"
                      className="text-sky-300 hover:underline"
                    >
                      ACP Agent Registry
                    </a>{' '}
                    — spawns locally over stdio via{' '}
                    <code className="text-emerald-300">acp-web/stdio</code> (no manual bridge).
                  </span>
                  {registryQuery.data?.platform && (
                    <span className="font-mono text-[10px] text-slate-500">
                      {registryQuery.data.platform}
                      {registryQuery.data.availableLaunchers.length > 0
                        ? ` · ${registryQuery.data.availableLaunchers.join(', ')}`
                        : ''}
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-2">
                  <div className="relative flex-1">
                    <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
                    <input
                      type="text"
                      value={registrySearch}
                      onChange={(e) => setRegistrySearch(e.target.value)}
                      placeholder="Filter agents (Claude, Codex, Gemini, OpenCode, Goose...)"
                      className="w-full rounded-lg border border-white/10 bg-[#0b0e14] py-1.5 pr-3 pl-8 text-xs text-slate-100 outline-none focus:border-emerald-500/50"
                    />
                  </div>
                  <button
                    type="button"
                    onClick={() => registryQuery.refetch()}
                    disabled={registryQuery.isFetching}
                    className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-[#0b0e14] px-2.5 py-1.5 text-[11px] text-slate-300 hover:border-white/20"
                  >
                    <RefreshCw
                      className={cn('h-3 w-3', registryQuery.isFetching && 'animate-spin')}
                    />
                    Refresh
                  </button>
                </div>

                {formError && (
                  <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
                    {formError}
                  </div>
                )}

                {registryQuery.isLoading ? (
                  <div className="flex items-center gap-2 py-6 text-xs text-slate-400">
                    <Loader2 className="h-4 w-4 animate-spin text-emerald-400" />
                    Fetching official ACP Agent Registry…
                  </div>
                ) : registryQuery.data?.error ? (
                  <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
                    {registryQuery.data.error}
                  </div>
                ) : (
                  <div className="max-h-72 space-y-2 overflow-y-auto pr-1">
                    {filteredRegistryAgents.map((agent) => {
                      const isInstalling =
                        installRegistryMutation.isPending && installingId === agent.id
                      const alreadyAdded = Boolean(agent.installedRunnerId)
                      return (
                        <div
                          key={agent.id}
                          className="flex items-start justify-between gap-3 rounded-lg border border-white/8 bg-[#0b0e14] p-2.5"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="text-xs font-semibold text-white">
                                {agent.name}
                              </span>
                              <span className="rounded bg-white/8 px-1.5 py-0.5 font-mono text-[10px] text-slate-400">
                                v{agent.version}
                              </span>
                              {agent.via ? (
                                <span className="rounded bg-sky-500/15 px-1.5 py-0.5 font-mono text-[10px] text-sky-300">
                                  {agent.via}
                                </span>
                              ) : (
                                <span className="rounded bg-white/5 px-1.5 py-0.5 font-mono text-[10px] text-slate-500">
                                  unsupported on host
                                </span>
                              )}
                              {alreadyAdded && (
                                <span className="inline-flex items-center gap-0.5 rounded bg-emerald-500/20 px-1.5 py-0.5 text-[10px] text-emerald-300">
                                  <CheckCircle2 className="h-2.5 w-2.5" />
                                  Added
                                </span>
                              )}
                              {(agent.website || agent.repository) && (
                                <a
                                  href={agent.repository ?? agent.website}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="text-slate-500 hover:text-sky-300"
                                  title="Open project page"
                                >
                                  <ExternalLink className="h-3 w-3" />
                                </a>
                              )}
                            </div>
                            {agent.description && (
                              <p className="mt-1 line-clamp-2 text-[11px] text-slate-400">
                                {agent.description}
                              </p>
                            )}
                          </div>
                          <button
                            type="button"
                            disabled={!agent.via || installRegistryMutation.isPending}
                            onClick={() =>
                              installRegistryMutation.mutate({
                                agentId: agent.id,
                                via: agent.via ?? undefined,
                              })
                            }
                            className={cn(
                              'inline-flex shrink-0 items-center gap-1 rounded-md px-2.5 py-1 text-[11px] font-semibold transition disabled:opacity-40',
                              alreadyAdded
                                ? 'border border-white/10 bg-white/5 text-slate-200 hover:bg-white/10'
                                : 'bg-emerald-500/20 text-emerald-200 ring-1 ring-emerald-400/30 hover:bg-emerald-500/30',
                            )}
                          >
                            {isInstalling ? (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                              <Download className="h-3 w-3" />
                            )}
                            {alreadyAdded ? 'Update' : 'Add'}
                          </button>
                        </div>
                      )
                    })}
                    {filteredRegistryAgents.length === 0 && (
                      <div className="py-4 text-center text-xs text-slate-500">
                        No matching agents in the ACP registry.
                      </div>
                    )}
                  </div>
                )}
              </div>
            ) : addKind === 't3' ? (
              <form onSubmit={handlePairT3} className="space-y-3">
                <p className="text-[11px] text-slate-400">
                  Paired OAuth tokens last <strong className="text-slate-200">30 days</strong>.{' '}
                  {isServerMirror ? (
                    <>
                      Generate a pairing code on your T3 Code host with{' '}
                      <code className="rounded bg-white/6 px-1 py-0.5 text-violet-300">
                        t3 auth pairing create
                      </code>{' '}
                      and enter its tailnet URL below. Any remote machines linked to that hub are
                      discovered automatically.
                    </>
                  ) : (
                    <>
                      For a local T3 server, click{' '}
                      <strong className="text-violet-200">Auto-Pair Local</strong> — RepoDeck runs{' '}
                      <code className="rounded bg-white/6 px-1 py-0.5 text-violet-300">
                        t3 auth pairing create --json
                      </code>{' '}
                      and silently auto-renews before expiry. Any remote machines linked to that
                      local hub are discovered automatically.
                    </>
                  )}
                </p>

                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <div>
                    <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                      Label
                    </label>
                    <input
                      type="text"
                      value={t3Label}
                      onChange={(e) => setT3Label(e.target.value)}
                      placeholder="Local T3 Hub / phil65.cloud"
                      className="w-full rounded-lg border border-white/10 bg-[#0b0e14] px-2.5 py-1.5 text-xs text-slate-100 outline-none focus:border-violet-500/50"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                      T3 Server URL
                    </label>
                    <input
                      type="url"
                      value={t3Url}
                      onChange={(e) => setT3Url(e.target.value)}
                      placeholder="http://127.0.0.1:3773"
                      className="w-full rounded-lg border border-white/10 bg-[#0b0e14] px-2.5 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-violet-500/50"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <div>
                    <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                      {isServerMirror ? 'Pairing / Approval Code' : 'Pairing / Approval Code (remote hubs only)'}
                    </label>
                    <input
                      type="text"
                      value={t3Code}
                      onChange={(e) => setT3Code(e.target.value)}
                      placeholder={isServerMirror ? 'Paste pairing code' : 'Not needed for Auto-Pair Local'}
                      className="w-full rounded-lg border border-white/10 bg-[#0b0e14] px-2.5 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-violet-500/50"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                      Access Level
                    </label>
                    <select
                      value={t3Access}
                      onChange={(e) => setT3Access(e.target.value as T3AccessLevel)}
                      className="w-full rounded-lg border border-white/10 bg-[#0b0e14] px-2.5 py-1.5 text-xs text-slate-100 outline-none focus:border-violet-500/50"
                    >
                      {T3_ACCESS_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label} — {opt.desc}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                {formError && (
                  <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
                    {formError}
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-end gap-2">
                  {!isServerMirror && (
                    <button
                      type="button"
                      disabled={autoPairT3Mutation.isPending || pairT3Mutation.isPending}
                      onClick={() => {
                        setFormError(null)
                        autoPairT3Mutation.mutate({
                          data: {
                            label: t3Label.trim() || 'Local T3 Hub',
                            baseUrl: t3Url.trim(),
                            access: t3Access,
                          },
                        })
                      }}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500/20 px-3.5 py-1.5 text-xs font-semibold text-emerald-100 ring-1 ring-emerald-400/40 transition hover:bg-emerald-500/30 disabled:opacity-50"
                      title="Mint a local code with `t3 auth pairing create --json` and enable silent auto-renewal"
                    >
                      {autoPairT3Mutation.isPending ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Sparkles className="h-3.5 w-3.5" />
                      )}
                      Auto-Pair Local (no code needed)
                    </button>
                  )}
                  <button
                    type="submit"
                    disabled={pairT3Mutation.isPending || autoPairT3Mutation.isPending}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-violet-500/25 px-3.5 py-1.5 text-xs font-semibold text-violet-100 ring-1 ring-violet-400/40 transition hover:bg-violet-500/35 disabled:opacity-50"
                  >
                    {pairT3Mutation.isPending ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Cpu className="h-3.5 w-3.5" />
                    )}
                    Pair with Code
                  </button>
                </div>
              </form>
            ) : (
              <form onSubmit={handleAddAcp} className="space-y-3">
                <div className="flex flex-wrap gap-1.5">
                  {ACP_PRESETS.filter((p) => !isServerMirror || !p.localOnly).map((preset) => (
                    <button
                      key={preset.label}
                      type="button"
                      onClick={() => {
                        setAcpLabel(preset.label)
                        setAcpTransport(preset.transport)
                        setAcpUrl(preset.url ?? '')
                        setAcpCommand(preset.command ?? '')
                        setAcpArgsText((preset.args ?? []).join(' '))
                        setAcpUnsetEnvText((preset.unsetEnv ?? []).join(', '))
                        setAcpDefaultCwd(preset.defaultCwd ?? '')
                        setAcpTokenEnv(preset.tokenEnv ?? '')
                      }}
                      title={preset.hint}
                      className="rounded-md border border-white/10 bg-[#0b0e14] px-2 py-1 text-[10px] text-slate-300 hover:border-sky-500/40 hover:text-sky-200"
                    >
                      Preset: {preset.label}
                    </button>
                  ))}
                </div>

                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                  <div>
                    <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                      Label
                    </label>
                    <input
                      type="text"
                      value={acpLabel}
                      onChange={(e) => setAcpLabel(e.target.value)}
                      placeholder={acpTransport === 'stdio' ? 'Antigravity (agy)' : 'agentpool (phil65.cloud)'}
                      className="w-full rounded-lg border border-white/10 bg-[#0b0e14] px-2.5 py-1.5 text-xs text-slate-100 outline-none focus:border-sky-500/50"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                      Transport
                    </label>
                    <select
                      value={acpTransport}
                      onChange={(e) => setAcpTransport(e.target.value as AcpTransportKind)}
                      className="w-full rounded-lg border border-white/10 bg-[#0b0e14] px-2.5 py-1.5 text-xs text-slate-100 outline-none focus:border-sky-500/50"
                    >
                      {!isServerMirror && (
                        <option value="stdio">Stdio (local CLI command)</option>
                      )}
                      <option value="websocket">WebSocket (direct / acp-web bridge)</option>
                      <option value="http-sse">HTTP / SSE (server-proxied)</option>
                    </select>
                  </div>
                  <div>
                    <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                      Default CWD (optional)
                    </label>
                    <input
                      type="text"
                      value={acpDefaultCwd}
                      onChange={(e) => setAcpDefaultCwd(e.target.value)}
                      placeholder="/home/phil65/dev/oss"
                      className="w-full rounded-lg border border-white/10 bg-[#0b0e14] px-2.5 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-sky-500/50"
                    />
                  </div>
                </div>

                {acpTransport === 'stdio' ? (
                  <div className="space-y-2.5">
                    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                      <div>
                        <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                          Command
                        </label>
                        <input
                          type="text"
                          value={acpCommand}
                          onChange={(e) => setAcpCommand(e.target.value)}
                          placeholder="agy / claude-agent-acp / npx"
                          className="w-full rounded-lg border border-white/10 bg-[#0b0e14] px-2.5 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-sky-500/50"
                        />
                      </div>
                      <div className="sm:col-span-2">
                        <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                          Arguments (space-separated)
                        </label>
                        <input
                          type="text"
                          value={acpArgsText}
                          onChange={(e) => setAcpArgsText(e.target.value)}
                          placeholder="acp  (or: -y @zed-industries/claude-agent-acp)"
                          className="w-full rounded-lg border border-white/10 bg-[#0b0e14] px-2.5 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-sky-500/50"
                        />
                      </div>
                    </div>
                    <div>
                      <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                        Unset Env Vars (optional, comma-separated)
                      </label>
                      <input
                        type="text"
                        value={acpUnsetEnvText}
                        onChange={(e) => setAcpUnsetEnvText(e.target.value)}
                        placeholder="ANTHROPIC_API_KEY (forces Claude subscription OAuth login)"
                        className="w-full rounded-lg border border-white/10 bg-[#0b0e14] px-2.5 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-sky-500/50"
                      />
                    </div>
                  </div>
                ) : (
                  <div>
                    <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                      Endpoint URL
                    </label>
                    <input
                      type="url"
                      value={acpUrl}
                      onChange={(e) => setAcpUrl(e.target.value)}
                      placeholder={
                        acpTransport === 'websocket'
                          ? 'ws://127.0.0.1:4174'
                          : 'http://phil65-cloud:8765/acp'
                      }
                      className="w-full rounded-lg border border-white/10 bg-[#0b0e14] px-2.5 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-sky-500/50"
                    />
                  </div>
                )}

                {acpTransport === 'http-sse' && (
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                    <div>
                      <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                        Token Env Var (preferred)
                      </label>
                      <input
                        type="text"
                        value={acpTokenEnv}
                        onChange={(e) => setAcpTokenEnv(e.target.value)}
                        placeholder="AGENTPOOL_API_TOKEN"
                        className="w-full rounded-lg border border-white/10 bg-[#0b0e14] px-2.5 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-sky-500/50"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                        Or Static Bearer Token (stored server-side)
                      </label>
                      <input
                        type="password"
                        value={acpBearerToken}
                        onChange={(e) => setAcpBearerToken(e.target.value)}
                        placeholder="optional secret"
                        className="w-full rounded-lg border border-white/10 bg-[#0b0e14] px-2.5 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-sky-500/50"
                      />
                    </div>
                  </div>
                )}

                {formError && (
                  <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
                    {formError}
                  </div>
                )}

                <div className="flex items-center justify-between gap-2">
                  <span className="text-[10px] text-slate-500">
                    {acpTransport === 'stdio'
                      ? 'Spawned on demand via acp-web/stdio & bridged over /api/acp-proxy'
                      : 'Or switch to ACP Registry to add official agents in one click'}
                  </span>
                  <button
                    type="submit"
                    disabled={saveAcpMutation.isPending}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-sky-500/25 px-3.5 py-1.5 text-xs font-semibold text-sky-100 ring-1 ring-sky-400/40 transition hover:bg-sky-500/35 disabled:opacity-50"
                  >
                    {saveAcpMutation.isPending ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Plus className="h-3.5 w-3.5" />
                    )}
                    Save ACP Runner
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
