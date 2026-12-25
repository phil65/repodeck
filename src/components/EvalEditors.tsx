import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Loader2, Plus, RefreshCw, Scale, Trash2, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  getEvalEditorDataFn,
  getEvalServerTextsFn,
  listEvalReposFn,
  probeEvalAgentOptionsFn,
  saveEvalExperimentFn,
  saveEvalOverridesFn,
} from '../functions/evals'
import { joinCommandLine, splitCommandLine } from '../lib/command-line'
import { DEFAULT_WATCH, EVAL_METRICS } from '../lib/eval-metrics'
import { JUDGE_BATCH_MAX, JUDGE_BATCH_MIN } from '../lib/eval-judge'
import type { EvalAgentOptionsResult, EvalEditorData, EvalServerTexts } from '../lib/eval-results-types'
import { cn } from '../lib/utils'

// ---------------------------------------------------------------------------------------------
// Shared bits

const input =
  'w-full rounded-md border border-white/10 bg-[#0b0e14] px-2 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-sky-500/60'
const label = 'mb-1 block text-[10px] font-semibold uppercase tracking-wide text-slate-500'

function Modal({
  title,
  onClose,
  children,
  footer,
}: {
  title: string
  onClose: () => void
  children: React.ReactNode
  footer: React.ReactNode
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/60 p-4 sm:p-8">
      <div className="w-full max-w-4xl rounded-xl border border-white/10 bg-[#0d1119] shadow-2xl">
        <header className="flex items-center justify-between border-b border-white/8 px-5 py-3">
          <h2 className="text-sm font-semibold text-white">{title}</h2>
          <button
            type="button"
            onClick={onClose}
            className="rounded p-1 text-slate-400 hover:bg-white/5 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </header>
        <div className="space-y-5 px-5 py-4">{children}</div>
        <footer className="flex items-center justify-end gap-2 border-t border-white/8 px-5 py-3">{footer}</footer>
      </div>
    </div>
  )
}

function Button({
  children,
  onClick,
  primary,
  disabled,
  title,
}: {
  children: React.ReactNode
  onClick: () => void
  primary?: boolean
  disabled?: boolean
  title?: string
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      className={cn(
        'inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition disabled:opacity-40',
        primary ? 'bg-sky-600 text-white hover:bg-sky-500' : 'border border-white/10 text-slate-300 hover:bg-white/5',
      )}
    >
      {children}
    </button>
  )
}

// ---------------------------------------------------------------------------------------------
// Experiment editor

type AgentKind = 'claude-code' | 'runner' | 'agentpool' | 'acp'

interface ServerRow {
  id: string
  commandLine: string
  overrides: string
  /** Fields of the file the form doesn't show (env): saved as they were */
  extra: Record<string, unknown>
}

interface VariantRow {
  id: string
  kind: AgentKind
  model: string
  configOptions: Record<string, string | boolean>
  runner: string
  manifest: string
  agentName: string
  commandLine: string
  tools: string
  systemPrompt: string
  /** Agent fields of the file the form doesn't show (env): saved as they were */
  extra: Record<string, unknown>
}

interface Draft {
  experimentId: string
  description: string
  serverName: string
  repeats: number
  /** Adaptive repeats up to this many; 0: off */
  maxRepeats: number
  /** What adaptive repeats watch; null: the default (not written) */
  watch: string[] | null
  tasks: string[]
  servers: ServerRow[]
  variants: VariantRow[]
  /** The judge (`judge:`); null: none */
  judge: JudgeRow | null
}

interface JudgeRow {
  /** The agent: a variant row without its id */
  agent: VariantRow
  batchSize: number
  rounds: number
  /** Judge fields of the file the form doesn't show: saved as they were */
  extra: Record<string, unknown>
}

const CLAUDE_MODELS = ['haiku', 'sonnet', 'opus']

/** What adaptive repeats can watch. */
const WATCHABLE = [{ key: 'passes', label: 'Passes' }, ...EVAL_METRICS.map((m) => ({ key: m.key, label: m.label }))]

/** `overrides` of a column added with "+ texts": its file is named on save. */
const NEW_TEXTS = '\u0000new'

function without(o: unknown, keys: string[]): Record<string, unknown> {
  if (!o || typeof o !== 'object') return {}
  return Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)))
}

function emptyVariant(n: number): VariantRow {
  return {
    id: `agent-${n}`,
    kind: 'claude-code',
    model: 'haiku',
    configOptions: {},
    runner: '',
    manifest: '',
    agentName: '',
    commandLine: '',
    tools: '',
    systemPrompt: '',
    extra: {},
  }
}

/** A published package as a server entry: `npx` or `uvx` with a fixed version. */
function packageServer(p: EvalEditorData['packages'][number], version: string): ServerRow | null {
  if (p.registryType === 'npm') {
    return {
      id: version,
      commandLine: joinCommandLine(['npx', '-y', `${p.identifier}@${version}`, ...p.args]),
      overrides: '',
      extra: {},
    }
  }
  if (p.registryType === 'pypi') {
    return {
      id: version,
      commandLine: joinCommandLine(['uvx', `${p.identifier}==${version}`, ...p.args]),
      overrides: '',
      extra: {},
    }
  }
  return null
}

function readConfigOptions(raw: unknown): Record<string, string | boolean> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, string | boolean> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'string' || typeof v === 'boolean') out[k] = v
  }
  return out
}

/** An agent of the file as a form row. */
function agentRow(a: any, base: VariantRow): VariantRow {
  const row = {
    ...base,
    model: String(a.model ?? ''),
    configOptions: readConfigOptions(a.config_options),
    systemPrompt: String(a.system_prompt ?? ''),
    extra: without(a, ['type', 'model', 'config_options', 'system_prompt', 'tools', 'command', 'args']),
  }
  if (a.type === 'claude-code') return { ...row, kind: 'claude-code' as const, tools: (a.tools ?? []).join(' ') }
  const args: string[] = Array.isArray(a.args) ? a.args.map(String) : []
  // `agentpool serve-acp <manifest> --agent <name>` is shown as an agentpool agent
  if (a.command === 'agentpool' && args[0] === 'serve-acp' && args[2] === '--agent' && args.length === 4) {
    return { ...row, kind: 'agentpool' as const, manifest: args[1]!, agentName: args[3]! }
  }
  return { ...row, kind: 'acp' as const, commandLine: joinCommandLine([String(a.command ?? ''), ...args]) }
}

/** A form row as the file's agent; runners are resolved by the server. */
function agentOf(v: VariantRow): Record<string, unknown> {
  const hasConfig = Object.keys(v.configOptions).length > 0
  const common = {
    ...v.extra,
    ...(v.model.trim() ? { model: v.model.trim() } : {}),
    ...(hasConfig ? { config_options: v.configOptions } : {}),
    ...(v.systemPrompt.trim() ? { system_prompt: v.systemPrompt } : {}),
  }
  if (v.kind === 'claude-code') {
    return { type: 'claude-code', ...common, ...(v.tools.trim() ? { tools: v.tools.trim().split(/[\s,]+/) } : {}) }
  }
  if (v.kind === 'runner') return { type: 'runner', runner: v.runner, ...common }
  if (v.kind === 'agentpool') {
    return {
      type: 'acp',
      command: 'agentpool',
      args: ['serve-acp', v.manifest.trim(), '--agent', v.agentName.trim()],
      ...common,
    }
  }
  const [command = '', ...args] = splitCommandLine(v.commandLine)
  return { type: 'acp', command, args, ...common }
}

function draftFrom(data: EvalEditorData): Draft {
  if (data.experimentJson) {
    const e = JSON.parse(data.experimentJson) as Record<string, any>
    const j = e.judge && typeof e.judge === 'object' ? e.judge : null
    return {
      experimentId: String(e.experiment_id ?? ''),
      description: String(e.description ?? ''),
      serverName: String(e.server_name ?? data.defaultServerName),
      repeats: Number(e.repeats ?? 1),
      maxRepeats: Number(e.max_repeats ?? 0),
      watch: Array.isArray(e.watch) ? e.watch.map(String) : null,
      tasks: Array.isArray(e.tasks) ? e.tasks.map(String) : [],
      servers: (Array.isArray(e.servers) ? e.servers : []).map((s: any) => ({
        id: String(s.id ?? ''),
        commandLine: joinCommandLine([String(s.command ?? ''), ...(Array.isArray(s.args) ? s.args.map(String) : [])]),
        overrides: String(s.overrides ?? ''),
        extra: without(s, ['id', 'command', 'args', 'overrides']),
      })),
      variants: (Array.isArray(e.variants) ? e.variants : []).map((v: any, i: number) =>
        agentRow(v.agent ?? {}, { ...emptyVariant(i + 1), id: String(v.variant_id ?? '') }),
      ),
      judge: j
        ? {
            agent: agentRow(j.agent ?? {}, { ...emptyVariant(0), id: 'judge' }),
            batchSize: Number(j.batch_size ?? 2),
            rounds: Number(j.rounds ?? 2),
            extra: without(j, ['agent', 'batch_size', 'rounds']),
          }
        : null,
    }
  }
  const pkg = data.packages[0]
  const first = pkg?.version ? packageServer(pkg, pkg.version) : null
  return {
    experimentId: '',
    description: '',
    serverName: data.defaultServerName,
    repeats: 2,
    maxRepeats: 0,
    watch: null,
    tasks: data.tasks.filter((t) => !t.problem).map((t) => t.dir),
    servers: first ? [first] : [{ id: 'local', commandLine: '', overrides: '', extra: {} }],
    variants: [{ ...emptyVariant(1), id: 'haiku' }],
    judge: null,
  }
}

/** The experiment file's content; agents from RepoDeck runners are resolved by the server. */
function experimentOf(d: Draft): Record<string, unknown> {
  return {
    experiment_id: trimSlug(d.experimentId),
    ...(d.description.trim() ? { description: d.description.trim() } : {}),
    server_name: trimSlug(d.serverName),
    tasks: d.tasks,
    repeats: d.repeats,
    ...(d.maxRepeats > 0 ? { max_repeats: d.maxRepeats, ...(d.watch ? { watch: d.watch } : {}) } : {}),
    servers: d.servers.map((s) => {
      const [command = '', ...args] = splitCommandLine(s.commandLine)
      const overrides =
        s.overrides === NEW_TEXTS ? `texts/${trimSlug(d.experimentId)}-${trimSlug(s.id)}.yaml` : s.overrides.trim()
      return { ...s.extra, id: trimSlug(s.id), command, args, ...(overrides ? { overrides } : {}) }
    }),
    variants: d.variants.map((v) => ({ variant_id: trimSlug(v.id), agent: agentOf(v) })),
    ...(d.judge
      ? {
          judge: {
            ...d.judge.extra,
            agent: agentOf(d.judge.agent),
            batch_size: d.judge.batchSize,
            rounds: d.judge.rounds,
          },
        }
      : {}),
  }
}

/** The fields of an agent: by kind its model, live ACP config options, tools, manifest, runner or command, and a system prompt. */
function AgentFields({
  v,
  data,
  onChange,
}: {
  v: VariantRow
  data: EvalEditorData
  onChange: (patch: Partial<VariantRow>) => void
}) {
  const probeKey = useMemo(() => {
    if (v.kind === 'claude-code') return 'claude-code'
    if (v.kind === 'runner') return v.runner ? `runner:${v.runner}` : ''
    if (v.kind === 'agentpool')
      return v.manifest.trim() && v.agentName.trim() ? `agentpool:${v.manifest.trim()}:${v.agentName.trim()}` : ''
    return v.commandLine.trim() ? `acp:${v.commandLine.trim()}` : ''
  }, [v.kind, v.runner, v.manifest, v.agentName, v.commandLine])

  const [probedState, setProbedState] = useState<{ key: string; result: EvalAgentOptionsResult } | null>(null)
  const [probeError, setProbeError] = useState<{ key: string; message: string } | null>(null)
  const latestKeyRef = useRef(probeKey)
  latestKeyRef.current = probeKey

  const probe = useMutation({
    mutationFn: async ({ refresh }: { refresh: boolean }) => {
      const key = probeKey
      if (!key) throw new Error('Select a runner or enter an ACP command first')
      const payload =
        v.kind === 'claude-code'
          ? { kind: 'claude-code' as const, refresh }
          : v.kind === 'runner'
            ? { kind: 'runner' as const, runnerId: v.runner, refresh }
            : v.kind === 'agentpool'
              ? {
                  kind: 'agentpool' as const,
                  repoKey: data.repoKey,
                  manifest: v.manifest.trim(),
                  agentName: v.agentName.trim(),
                  refresh,
                }
              : { kind: 'acp' as const, repoKey: data.repoKey, commandLine: v.commandLine.trim(), refresh }
      const result = await probeEvalAgentOptionsFn({ data: payload })
      return { key, result }
    },
    onSuccess: ({ key, result }) => {
      if (latestKeyRef.current !== key) return
      setProbeError(null)
      setProbedState({ key, result })
    },
    onError: (err) => {
      setProbeError({ key: latestKeyRef.current, message: err instanceof Error ? err.message : String(err) })
    },
  })

  // Auto-probe when a RepoDeck ACP runner is picked so its models & options load immediately
  const { mutate: runProbe } = probe
  const autoProbedRef = useRef<string>('')
  useEffect(() => {
    if (v.kind === 'runner' && v.runner && probeKey && autoProbedRef.current !== probeKey) {
      autoProbedRef.current = probeKey
      runProbe({ refresh: false })
    }
  }, [v.kind, v.runner, probeKey, runProbe])

  const probed = probedState?.key === probeKey ? probedState.result : null
  const activeError = probeError?.key === probeKey ? probeError.message : null
  const modelOpt = probed?.options.find(
    (o): o is Extract<EvalAgentOptionsResult['options'][number], { type: 'select' }> =>
      o.type === 'select' && (o.category === 'model' || o.configId === 'model'),
  )
  const extraOpts = probed ? probed.options.filter((o) => o !== modelOpt) : []
  const knownExtraIds = new Set(extraOpts.map((o) => o.configId))
  const unmappedSaved = Object.entries(v.configOptions).filter(([k]) => !knownExtraIds.has(k))

  const setConfigOption = (configId: string, nextValue: string | boolean | undefined) => {
    const next = { ...v.configOptions }
    if (nextValue === undefined) delete next[configId]
    else next[configId] = nextValue
    onChange({ configOptions: next })
  }

  return (
    <>
      <select
        className={input}
        value={v.kind}
        onChange={(e) => {
          const nextKind = e.target.value as AgentKind
          onChange({ kind: nextKind, ...(nextKind !== v.kind ? { configOptions: {} } : {}) })
        }}
      >
        <option value="claude-code">Claude Code</option>
        <option value="agentpool">agentpool agent</option>
        <option value="runner" disabled={data.runners.length === 0}>
          RepoDeck ACP runner
        </option>
        <option value="acp">ACP command</option>
      </select>
      <div className="grid gap-2 sm:grid-cols-2">
        {v.kind === 'claude-code' && (
          <>
            {modelOpt ? (
              <select
                className={input}
                value={v.model}
                onChange={(e) => onChange({ model: e.target.value })}
                title="Model"
              >
                <option value="">(default: {modelOpt.currentValue})</option>
                {v.model && !modelOpt.choices.some((c) => c.value === v.model) && (
                  <option value={v.model}>{v.model}</option>
                )}
                {modelOpt.choices.map((c) => (
                  <option key={c.value} value={c.value} title={c.description ?? undefined}>
                    {c.name === c.value ? c.value : `${c.name} (${c.value})`}
                  </option>
                ))}
              </select>
            ) : (
              <input
                className={input}
                list="eval-claude-models"
                value={v.model}
                onChange={(e) => onChange({ model: e.target.value })}
                placeholder="model"
              />
            )}
            <div className="flex gap-1">
              <input
                className={input}
                value={v.tools}
                onChange={(e) => onChange({ tools: e.target.value })}
                placeholder="built-in tools (default: none)"
                title="e.g. Read Write Bash"
              />
              <Button
                onClick={() => probe.mutate({ refresh: Boolean(probed) })}
                disabled={probe.isPending || !probeKey}
                title={probed ? 'Refresh live ACP models & options' : 'Load live ACP models & options'}
              >
                {probe.isPending ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />}
              </Button>
            </div>
          </>
        )}
        {v.kind === 'agentpool' && (
          <>
            <input
              className={input}
              value={v.manifest}
              onChange={(e) => onChange({ manifest: e.target.value })}
              placeholder="manifest, e.g. ./agents.yaml"
              title="Relative to evals/"
            />
            <input
              className={input}
              value={v.agentName}
              onChange={(e) => onChange({ agentName: e.target.value })}
              placeholder="agent name"
            />
          </>
        )}
        {v.kind === 'runner' && (
          <select
            className={input}
            value={v.runner}
            onChange={(e) => onChange({ runner: e.target.value, model: '', configOptions: {} })}
          >
            <option value="">choose a runner</option>
            {data.runners.map((r) => (
              <option key={r.id} value={r.id}>
                {r.label}
              </option>
            ))}
          </select>
        )}
        {v.kind === 'acp' && (
          <input
            className={cn(input, 'sm:col-span-2')}
            value={v.commandLine}
            onChange={(e) => onChange({ commandLine: e.target.value })}
            placeholder="e.g. codex-acp or agy acp"
          />
        )}
        {v.kind !== 'claude-code' && (
          <div className={cn('flex gap-1', v.kind === 'acp' || v.kind === 'agentpool' ? 'sm:col-span-2' : '')}>
            {modelOpt ? (
              <select
                className={input}
                value={v.model}
                onChange={(e) => onChange({ model: e.target.value })}
                title="ACP model option"
              >
                <option value="">(default: {modelOpt.currentValue})</option>
                {v.model && !modelOpt.choices.some((c) => c.value === v.model) && (
                  <option value={v.model}>{v.model}</option>
                )}
                {modelOpt.choices.map((c) => (
                  <option key={c.value} value={c.value} title={c.description ?? undefined}>
                    {c.name === c.value ? c.value : `${c.name} (${c.value})`}
                  </option>
                ))}
              </select>
            ) : (
              <input
                className={input}
                value={v.model}
                onChange={(e) => onChange({ model: e.target.value })}
                placeholder="model (optional)"
              />
            )}
            <Button
              onClick={() => probe.mutate({ refresh: Boolean(probed) })}
              disabled={probe.isPending || !probeKey}
              title={
                probed ? 'Refresh live ACP models & options' : 'Query ACP agent for available models & config options'
              }
            >
              {probe.isPending ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />}
              {!probed && <span>Models</span>}
            </Button>
          </div>
        )}
        {extraOpts.length > 0 && (
          <div className="grid gap-2 rounded-md border border-white/5 bg-black/20 p-2 sm:col-span-2 sm:grid-cols-2">
            {extraOpts.map((opt) => {
              const current = v.configOptions[opt.configId]
              return (
                <div key={opt.configId} title={opt.description ?? opt.configId}>
                  <span className="mb-0.5 block text-[10px] text-slate-400">
                    {opt.name} <span className="font-mono text-slate-500">({opt.configId})</span>
                  </span>
                  {opt.type === 'select' ? (
                    <select
                      className={input}
                      value={typeof current === 'string' ? current : ''}
                      onChange={(e) => setConfigOption(opt.configId, e.target.value || undefined)}
                    >
                      <option value="">(default: {opt.currentValue})</option>
                      {typeof current === 'string' && !opt.choices.some((c) => c.value === current) && (
                        <option value={current}>{current}</option>
                      )}
                      {opt.choices.map((c) => (
                        <option key={c.value} value={c.value} title={c.description ?? undefined}>
                          {c.name === c.value ? c.value : `${c.name} (${c.value})`}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <select
                      className={input}
                      value={typeof current === 'boolean' ? String(current) : ''}
                      onChange={(e) =>
                        setConfigOption(opt.configId, e.target.value === '' ? undefined : e.target.value === 'true')
                      }
                    >
                      <option value="">(default: {opt.currentValue ? 'on' : 'off'})</option>
                      <option value="true">on (true)</option>
                      <option value="false">off (false)</option>
                    </select>
                  )}
                </div>
              )
            })}
          </div>
        )}
        {unmappedSaved.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 sm:col-span-2">
            {unmappedSaved.map(([k, val]) => (
              <span
                key={k}
                className="inline-flex items-center gap-1 rounded border border-sky-500/30 bg-sky-500/10 px-1.5 py-0.5 font-mono text-[10px] text-sky-200"
              >
                {k}={String(val)}
                <button
                  type="button"
                  onClick={() => setConfigOption(k, undefined)}
                  className="text-sky-300/70 hover:text-white"
                  title={`Remove ${k}`}
                >
                  <X className="h-2.5 w-2.5" />
                </button>
              </span>
            ))}
          </div>
        )}
        {probed && (
          <p className="font-mono text-[10px] text-slate-500 sm:col-span-2">
            {probed.agentName}
            {probed.agentVersion ? ` ${probed.agentVersion}` : ''} · via {probed.source} · {probed.options.length}{' '}
            option{probed.options.length === 1 ? '' : 's'}
          </p>
        )}
        {activeError && <p className="text-[11px] text-rose-300 sm:col-span-2">Options probe failed: {activeError}</p>}
        <textarea
          className={cn(input, 'min-h-[30px] font-sans sm:col-span-2')}
          rows={1}
          value={v.systemPrompt}
          onChange={(e) => onChange({ systemPrompt: e.target.value })}
          placeholder="system prompt (optional: replaces the agent's own)"
        />
        {v.kind === 'runner' && (
          <p className="text-[10px] text-slate-500 sm:col-span-2">
            Saved with the runner's command and arguments; its environment variables are not copied (they can hold
            secrets).
          </p>
        )}
      </div>
    </>
  )
}

/** While typing: other characters become dashes; leading and trailing ones go on save. */
function slug(text: string): string {
  return text.replace(/[^A-Za-z0-9._-]+/g, '-')
}

function trimSlug(text: string): string {
  return text.replace(/^[-.]+|-+$/g, '')
}

function ExperimentForm({
  data,
  previousFile,
  onSaved,
  onClose,
}: {
  data: EvalEditorData
  previousFile: string | null
  onSaved: (file: string) => void
  onClose: () => void
}) {
  const [d, setD] = useState<Draft>(() => draftFrom(data))
  const [initialSnapshot] = useState(() => JSON.stringify(draftFrom(data)))
  const [version, setVersion] = useState('')
  const isDirty = JSON.stringify(d) !== initialSnapshot
  const requestClose = () => {
    if (isDirty && !window.confirm('Discard unsaved changes?')) return
    onClose()
  }
  const set = (patch: Partial<Draft>) => setD((prev) => ({ ...prev, ...patch }))
  const setServer = (i: number, patch: Partial<ServerRow>) =>
    set({ servers: d.servers.map((s, j) => (j === i ? { ...s, ...patch } : s)) })
  const setVariant = (i: number, patch: Partial<VariantRow>) =>
    set({ variants: d.variants.map((v, j) => (j === i ? { ...v, ...patch } : v)) })
  const setJudge = (patch: Partial<JudgeRow>) =>
    setD((prev) => (prev.judge ? { ...prev, judge: { ...prev.judge, ...patch } } : prev))
  const save = useMutation({
    mutationFn: async () =>
      saveEvalExperimentFn({ data: { repoKey: data.repoKey, previousFile, experiment: experimentOf(d) } }),
    onSuccess: (r) => onSaved(r.file),
  })
  const cells = d.tasks.length * d.servers.length * d.variants.length
  const runs = cells * d.repeats
  // Per task: every run in `rounds` batches of `batchSize`
  const perTask = d.servers.length * d.variants.length * d.repeats
  const judgeCalls =
    d.judge && perTask > 1
      ? d.tasks.length * Math.ceil((perTask * d.judge.rounds) / Math.min(d.judge.batchSize, perTask))
      : 0
  const watch: string[] = d.watch ?? DEFAULT_WATCH
  const pkg = data.packages.find((p) => p.registryType === 'npm' || p.registryType === 'pypi')

  return (
    <Modal
      title={previousFile ? `Edit ${previousFile}` : `New experiment in ${data.repoKey}`}
      onClose={requestClose}
      footer={
        <>
          {save.error && (
            <span className="mr-auto max-w-xl whitespace-pre-wrap text-xs text-rose-300">{save.error.message}</span>
          )}
          <span className="text-[11px] text-slate-500">
            {d.maxRepeats > d.repeats ? `${runs}–${cells * d.maxRepeats}` : runs} runs: {d.tasks.length} tasks ×{' '}
            {d.servers.length} servers × {d.variants.length} agents ×{' '}
            {d.maxRepeats > d.repeats ? `${d.repeats}–${d.maxRepeats}` : d.repeats}
          </span>
          <Button onClick={requestClose}>Cancel</Button>
          <Button primary onClick={() => save.mutate()} disabled={save.isPending}>
            {save.isPending && <Loader2 className="h-3 w-3 animate-spin" />} Save
          </Button>
        </>
      }
    >
      <div className="grid gap-3 sm:grid-cols-[1fr_2fr_1fr_80px_90px]">
        <div>
          <span className={label}>Id (file name)</span>
          <input
            className={input}
            value={d.experimentId}
            onChange={(e) => set({ experimentId: slug(e.target.value) })}
            placeholder="versions"
          />
        </div>
        <div>
          <span className={label}>Description</span>
          <input
            className={cn(input, 'font-sans')}
            value={d.description}
            onChange={(e) => set({ description: e.target.value })}
            placeholder="What it compares"
          />
        </div>
        <div>
          <span className={label}>Server name (agents see it)</span>
          <input className={input} value={d.serverName} onChange={(e) => set({ serverName: slug(e.target.value) })} />
        </div>
        <div>
          <span className={label}>Repeats</span>
          <input
            className={input}
            type="number"
            min={1}
            max={20}
            value={d.repeats}
            onChange={(e) => set({ repeats: Math.max(1, Number(e.target.value) || 1) })}
          />
        </div>
        <div title="Adaptive repeats: a task and agent whose verdicts are still unclear gets one more repeat on all servers, round by round, up to this many. Empty: off">
          <span className={label}>Max repeats</span>
          <input
            className={input}
            type="number"
            min={0}
            max={50}
            value={d.maxRepeats || ''}
            placeholder="off"
            onChange={(e) => set({ maxRepeats: Math.max(0, Number(e.target.value) || 0) })}
          />
        </div>
      </div>
      {d.maxRepeats > 0 && (
        <section>
          <span className={label}>Adaptive repeats wait for these verdicts (against the first server)</span>
          <div className="flex flex-wrap gap-2">
            {WATCHABLE.map((w) => {
              const on = watch.includes(w.key)
              return (
                <button
                  key={w.key}
                  type="button"
                  onClick={() => {
                    const next = on ? watch.filter((k) => k !== w.key) : [...watch, w.key]
                    if (next.length > 0) set({ watch: next })
                  }}
                  className={cn(
                    'rounded-md border px-2 py-1 text-xs transition',
                    on
                      ? 'border-sky-500/50 bg-sky-500/15 text-sky-200'
                      : 'border-white/10 text-slate-400 hover:bg-white/5',
                  )}
                >
                  {w.label}
                </button>
              )
            })}
          </div>
        </section>
      )}

      <section>
        <span className={label}>Tasks (folders in evals/)</span>
        {data.tasks.length === 0 ? (
          <p className="text-xs text-slate-500">
            This repo has no tasks yet: a task is a folder in evals/ with a task.yaml (docs/evals.md).
          </p>
        ) : (
          <div className="flex flex-wrap gap-2">
            {data.tasks.map((t) => {
              const on = d.tasks.includes(t.dir)
              return (
                <button
                  key={t.dir}
                  type="button"
                  disabled={Boolean(t.problem)}
                  title={t.problem ?? t.description ?? ''}
                  onClick={() => set({ tasks: on ? d.tasks.filter((x) => x !== t.dir) : [...d.tasks, t.dir] })}
                  className={cn(
                    'rounded-md border px-2 py-1 font-mono text-xs transition disabled:opacity-40',
                    on
                      ? 'border-sky-500/50 bg-sky-500/15 text-sky-200'
                      : 'border-white/10 text-slate-400 hover:bg-white/5',
                  )}
                >
                  {t.id}
                </button>
              )
            })}
          </div>
        )}
      </section>

      <section className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className={cn(label, 'mb-0 mr-auto')}>Servers (columns)</span>
          {pkg && (
            <>
              <input
                className={cn(input, 'w-28')}
                value={version}
                onChange={(e) => setVersion(e.target.value.trim())}
                placeholder={pkg.version ?? 'version'}
              />
              <Button
                onClick={() => {
                  const row = packageServer(pkg, version || pkg.version || 'latest')
                  if (row) set({ servers: [...d.servers, row] })
                  setVersion('')
                }}
              >
                <Plus className="h-3 w-3" /> {pkg.registryType} {pkg.identifier}
              </Button>
            </>
          )}
          <Button
            onClick={() =>
              set({
                servers: [
                  ...d.servers,
                  { id: 'local', commandLine: 'bun ../dist/cli.js mcp', overrides: '', extra: {} },
                ],
              })
            }
          >
            <Plus className="h-3 w-3" /> local build
          </Button>
        </div>
        {d.servers.map((s, i) => (
          <div key={i} className="grid items-start gap-2 sm:grid-cols-[120px_1fr_auto]">
            <input
              className={input}
              value={s.id}
              onChange={(e) => setServer(i, { id: slug(e.target.value) })}
              placeholder="id"
              title="Names the column"
            />
            <div className="space-y-1">
              <input
                className={input}
                value={s.commandLine}
                onChange={(e) => setServer(i, { commandLine: e.target.value })}
                placeholder="command and arguments; ./ and ../ start in evals/"
              />
              {s.overrides && (
                <div className="font-mono text-[10px] text-sky-300">
                  texts from{' '}
                  {s.overrides === NEW_TEXTS
                    ? `texts/${trimSlug(d.experimentId) || '<id>'}-${trimSlug(s.id)}.yaml`
                    : s.overrides}{' '}
                  <span className="text-slate-500">(edit them on the results page, after saving)</span>
                </div>
              )}
            </div>
            <div className="flex gap-1">
              {!s.overrides && (
                <Button
                  title="Another column with the same server, whose tool texts you change"
                  onClick={() => {
                    const taken = new Set(d.servers.map((x) => x.id))
                    let id = `${s.id}-texts`
                    for (let n = 2; taken.has(id); n++) id = `${s.id}-texts${n}`
                    // The file is named on save, after the experiment's id
                    set({ servers: [...d.servers, { ...s, id, overrides: NEW_TEXTS }] })
                  }}
                >
                  + texts
                </Button>
              )}
              <Button onClick={() => set({ servers: d.servers.filter((_, j) => j !== i) })} title="Remove">
                <Trash2 className="h-3 w-3" />
              </Button>
            </div>
          </div>
        ))}
      </section>

      <section className="space-y-2">
        <div className="flex items-center">
          <span className={cn(label, 'mb-0 mr-auto')}>Agents (rows)</span>
          <Button onClick={() => set({ variants: [...d.variants, emptyVariant(d.variants.length + 1)] })}>
            <Plus className="h-3 w-3" /> agent
          </Button>
        </div>
        {d.variants.map((v, i) => (
          <div
            key={i}
            className="grid items-start gap-2 rounded-lg border border-white/5 p-2 sm:grid-cols-[120px_150px_1fr_auto]"
          >
            <input
              className={input}
              value={v.id}
              onChange={(e) => setVariant(i, { id: slug(e.target.value) })}
              placeholder="id"
              title="Names the row"
            />
            <AgentFields v={v} data={data} onChange={(patch) => setVariant(i, patch)} />
            <Button onClick={() => set({ variants: d.variants.filter((_, j) => j !== i) })} title="Remove">
              <Trash2 className="h-3 w-3" />
            </Button>
          </div>
        ))}
      </section>

      <section className="space-y-2">
        <div className="flex items-center">
          <span
            className={cn(label, 'mb-0 mr-auto')}
            title="An LLM judge ranks graded runs of a task by the task's judge.rubric (task.yaml), blind and a few at a time: docs/evals.md, Judge"
          >
            Judge (ranks runs by each task's rubric)
          </span>
          {d.judge ? (
            <Button onClick={() => set({ judge: null })} title="No judge">
              <Trash2 className="h-3 w-3" />
            </Button>
          ) : (
            <Button
              onClick={() =>
                set({ judge: { agent: { ...emptyVariant(0), id: 'judge' }, batchSize: 2, rounds: 2, extra: {} } })
              }
            >
              <Scale className="h-3 w-3" /> judge
            </Button>
          )}
        </div>
        {d.judge && (
          <div className="grid items-start gap-2 rounded-lg border border-white/5 p-2 sm:grid-cols-[120px_150px_1fr]">
            <div className="grid gap-2">
              <div title="Runs per judge call: 2 compares pairs, more are ranked at once">
                <span className={label}>Batch size</span>
                <input
                  className={input}
                  type="number"
                  min={JUDGE_BATCH_MIN}
                  max={JUDGE_BATCH_MAX}
                  value={d.judge.batchSize}
                  onChange={(e) =>
                    setJudge({
                      batchSize: Math.min(JUDGE_BATCH_MAX, Math.max(JUDGE_BATCH_MIN, Number(e.target.value) || 2)),
                    })
                  }
                />
              </div>
              <div title="In how many batches each run is judged, with other runs each time">
                <span className={label}>Rounds</span>
                <input
                  className={input}
                  type="number"
                  min={1}
                  max={10}
                  value={d.judge.rounds}
                  onChange={(e) => setJudge({ rounds: Math.min(10, Math.max(1, Number(e.target.value) || 1)) })}
                />
              </div>
            </div>
            <AgentFields
              v={d.judge.agent}
              data={data}
              onChange={(patch) => setJudge({ agent: { ...d.judge!.agent, ...patch } })}
            />
            <p className="text-[10px] leading-relaxed text-slate-500 sm:col-span-3">
              About {judgeCalls} judge calls for {d.repeats} repeats ({d.servers.length * d.variants.length * d.repeats}{' '}
              runs a task, each in {d.judge.rounds} batches of {d.judge.batchSize}), on your model quota. Tasks without
              a <span className="font-mono">judge:</span> rubric in their task.yaml are not judged. Claude Code gets
              Read and Write for it.
            </p>
          </div>
        )}
        <datalist id="eval-claude-models">
          {CLAUDE_MODELS.map((m) => (
            <option key={m} value={m} />
          ))}
        </datalist>
      </section>
      <p className="text-[11px] text-slate-500">
        Saved as <span className="font-mono">evals/{d.experimentId || '<id>'}.yaml</span> in {data.repoKey}. Runs use
        the model quota of your logins.
      </p>
    </Modal>
  )
}

/** Opens the experiment form for a repo (new) or an existing experiment. */
export function ExperimentEditor({
  repoKey,
  file,
  onSaved,
  onClose,
}: {
  repoKey: string | null
  file: string | null
  onSaved: (repoKey: string, file: string) => void
  onClose: () => void
}) {
  const [repo, setRepo] = useState(repoKey)
  const repos = useQuery({ queryKey: ['eval-repos'], queryFn: () => listEvalReposFn(), enabled: !repo })
  const data = useQuery({
    queryKey: ['eval-editor', repo, file],
    queryFn: () => getEvalEditorDataFn({ data: { repoKey: repo!, file } }),
    enabled: Boolean(repo),
    staleTime: Infinity,
    gcTime: 0,
    refetchOnWindowFocus: false,
  })
  if (!repo) {
    return (
      <Modal title="New experiment: which repo?" onClose={onClose} footer={<Button onClick={onClose}>Cancel</Button>}>
        {repos.isLoading && <Loader2 className="h-4 w-4 animate-spin text-slate-500" />}
        <div className="flex flex-wrap gap-2">
          {(repos.data ?? []).map((r) => (
            <Button key={r} onClick={() => setRepo(r)}>
              {r}
            </Button>
          ))}
        </div>
        <p className="text-[11px] text-slate-500">Repos with an evals/ folder or an MCP server.json.</p>
      </Modal>
    )
  }
  if (!data.data && data.error) {
    return (
      <Modal title="Experiment" onClose={onClose} footer={<Button onClick={onClose}>Close</Button>}>
        <p className="text-xs text-rose-300">{data.error.message}</p>
      </Modal>
    )
  }
  if (!data.data) {
    return (
      <Modal title="Experiment" onClose={onClose} footer={null}>
        <Loader2 className="h-4 w-4 animate-spin text-slate-500" />
      </Modal>
    )
  }
  return (
    <ExperimentForm data={data.data} previousFile={file} onClose={onClose} onSaved={(file) => onSaved(repo, file)} />
  )
}

// ---------------------------------------------------------------------------------------------
// Tool texts editor

interface Overrides {
  instructions?: string
  tools: Record<string, { description?: string; params?: Record<string, string> }>
}

function TextField({
  original,
  value,
  onChange,
  rows = 3,
}: {
  original: string | null
  value: string | undefined
  onChange: (v: string | undefined) => void
  rows?: number
}) {
  const changed = value !== undefined && value !== (original ?? '')
  return (
    <div className="space-y-1">
      <textarea
        className={cn(input, 'font-sans leading-relaxed', changed && 'border-sky-500/50 bg-sky-500/5')}
        rows={rows}
        value={value ?? original ?? ''}
        onChange={(e) => onChange(e.target.value === (original ?? '') ? undefined : e.target.value)}
      />
      {changed && (
        <button type="button" className="text-[10px] text-sky-300 hover:underline" onClick={() => onChange(undefined)}>
          back to the server's text
        </button>
      )}
    </div>
  )
}

function TextsForm({
  texts,
  repoKey,
  file,
  onClose,
}: {
  texts: EvalServerTexts
  repoKey: string
  file: string
  onClose: () => void
}) {
  const queryClient = useQueryClient()
  const [o, setO] = useState<Overrides>(() => {
    const parsed = JSON.parse(texts.overridesJson) as Overrides
    return { ...parsed, tools: parsed.tools ?? {} }
  })
  const [initialSnapshot] = useState(() => {
    const parsed = JSON.parse(texts.overridesJson) as Overrides
    return JSON.stringify({ ...parsed, tools: parsed.tools ?? {} })
  })
  const isDirty = JSON.stringify(o) !== initialSnapshot
  const requestClose = () => {
    if (isDirty && !window.confirm('Discard unsaved changes?')) return
    onClose()
  }
  const [filter, setFilter] = useState('')
  const setTool = (name: string, patch: { description?: string | undefined; param?: [string, string | undefined] }) => {
    setO((prev) => {
      const tool = { ...prev.tools[name] }
      if ('description' in patch) {
        if (patch.description === undefined) delete tool.description
        else tool.description = patch.description
      }
      if (patch.param) {
        const params = { ...tool.params }
        if (patch.param[1] === undefined) delete params[patch.param[0]]
        else params[patch.param[0]] = patch.param[1]
        tool.params = params
        if (Object.keys(params).length === 0) delete tool.params
      }
      const tools = { ...prev.tools, [name]: tool }
      if (Object.keys(tool).length === 0) delete tools[name]
      return { ...prev, tools }
    })
  }
  const changes = useMemo(
    () =>
      (o.instructions !== undefined ? 1 : 0) +
      Object.values(o.tools).reduce(
        (n, t) => n + (t.description !== undefined ? 1 : 0) + Object.keys(t.params ?? {}).length,
        0,
      ),
    [o],
  )
  const save = useMutation({
    mutationFn: () => saveEvalOverridesFn({ data: { repoKey, file, serverId: texts.serverId, overrides: { ...o } } }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['eval-results'] })
      onClose()
    },
  })
  const shown = texts.tools.filter(
    (t) => !filter || t.name.includes(filter) || (o.tools[t.name] !== undefined && filter === '*'),
  )
  return (
    <Modal
      title={`Tool texts of ${texts.serverId}`}
      onClose={requestClose}
      footer={
        <>
          {save.error && <span className="mr-auto text-xs text-rose-300">{save.error.message}</span>}
          <span className="text-[11px] text-slate-500">{changes} texts changed</span>
          <Button onClick={requestClose}>Cancel</Button>
          <Button primary onClick={() => save.mutate()} disabled={save.isPending}>
            Save to {texts.overridesFile}
          </Button>
        </>
      }
    >
      <p className="text-[11px] leading-relaxed text-slate-500">
        {texts.name} {texts.version}: what agents read before they call a tool. Changed texts are saved in{' '}
        <span className="font-mono">evals/{texts.overridesFile}</span>; agents get them through a proxy, the server
        stays as it is. Results of tools (like a manual a tool returns) can't be changed here. Changing texts makes the
        column a new experiment: its old runs don't count any more.
      </p>
      <div>
        <span className={label}>Server instructions</span>
        <TextField
          original={texts.instructions}
          value={o.instructions}
          rows={4}
          onChange={(v) => setO((p) => ({ ...p, instructions: v }))}
        />
      </div>
      <input
        className={input}
        value={filter}
        onChange={(e) => setFilter(e.target.value.trim())}
        placeholder={`filter ${texts.tools.length} tools (* for the changed ones)`}
      />
      {shown.map((t) => (
        <div key={t.name} className="space-y-2 rounded-lg border border-white/8 p-3">
          <div className="font-mono text-xs font-semibold text-slate-200">{t.name}</div>
          <TextField
            original={t.description}
            value={o.tools[t.name]?.description}
            onChange={(v) => setTool(t.name, { description: v })}
            rows={4}
          />
          {t.params.length > 0 && (
            <details>
              <summary className="cursor-pointer text-[11px] text-slate-400">
                {t.params.length} parameters
                {Object.keys(o.tools[t.name]?.params ?? {}).length > 0 && (
                  <span className="text-sky-300"> ({Object.keys(o.tools[t.name]!.params!).length} changed)</span>
                )}
              </summary>
              <div className="mt-2 space-y-2">
                {t.params.map((p) => (
                  <div key={p.name}>
                    <span className="font-mono text-[10px] text-slate-400">{p.name}</span>
                    <TextField
                      original={p.description}
                      value={o.tools[t.name]?.params?.[p.name]}
                      onChange={(v) => setTool(t.name, { param: [p.name, v] })}
                      rows={2}
                    />
                  </div>
                ))}
              </div>
            </details>
          )}
        </div>
      ))}
    </Modal>
  )
}

export function TextsEditor({
  repoKey,
  file,
  serverId,
  onClose,
}: {
  repoKey: string
  file: string
  serverId: string
  onClose: () => void
}) {
  const texts = useQuery({
    queryKey: ['eval-texts', repoKey, file, serverId],
    queryFn: () => getEvalServerTextsFn({ data: { repoKey, file, serverId } }),
    // Each fetch starts the server: only when the editor opens
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  })
  if (!texts.data) {
    return (
      <Modal title={`Tool texts of ${serverId}`} onClose={onClose} footer={<Button onClick={onClose}>Close</Button>}>
        {texts.error ? (
          <pre className="whitespace-pre-wrap text-xs text-rose-300">{texts.error.message}</pre>
        ) : (
          <div className="flex items-center gap-2 text-xs text-slate-500">
            <Loader2 className="h-3 w-3 animate-spin" /> Starting the server to read its tools…
          </div>
        )}
      </Modal>
    )
  }
  return <TextsForm texts={texts.data} repoKey={repoKey} file={file} onClose={onClose} />
}
