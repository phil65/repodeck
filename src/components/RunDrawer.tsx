import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AcpClient,
  createHttpSseTransport,
  createWebSocketTransport,
  type AcpUiMessage,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionUpdate,
} from 'acp-web'
import { useAcpSession } from 'acp-web/react'
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cpu,
  ExternalLink,
  Loader2,
  Network,
  RefreshCw,
  Send,
  Server,
  ShieldAlert,
  Square,
  Terminal,
  Trash2,
  Wrench,
  X,
  XCircle,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { recordLiveQuotaFn } from '../functions/quota'
import {
  deleteAgentRunFn,
  getAgentRunsFn,
  getRunners,
  interruptT3RunFn,
  pollT3RunFn,
  respondT3QuestionFn,
  sendT3FollowUpFn,
  updateAgentRunFn,
} from '../functions/runners'
import {
  getInitialFieldValue,
  getMultiSelectOptions,
  getSingleSelectOptions,
  isFormElicitation,
  isSafeHttpUrl,
  isUrlElicitation,
  observeElicitationComplete,
} from '../lib/acp-elicitation'
import { cn, formatRelativeTime } from '../lib/utils'
import type {
  AcpRunnerSummary,
  AgentRunRecord,
  AgentRunStatus,
  RunnerSummary,
  T3PendingQuestion,
} from '../lib/runner-types'

interface RunDrawerProps {
  open: boolean
  activeRunId: string | null
  onSelectRun: (runId: string) => void
  onClose: () => void
}

interface PendingPermission {
  id: string
  request: RequestPermissionRequest
  resolve: (res: RequestPermissionResponse) => void
}

interface PendingElicitation {
  id: string
  request: CreateElicitationRequest
  resolve: (res: CreateElicitationResponse) => void
}

function AcpElicitationCard({
  item,
  onResolve,
}: {
  item: PendingElicitation
  onResolve: (id: string, res: CreateElicitationResponse) => void
}) {
  const req = item.request
  const [values, setValues] = useState<Record<string, unknown>>(() => {
    if (!isFormElicitation(req)) return {}
    const init: Record<string, unknown> = {}
    for (const [k, prop] of Object.entries(req.requestedSchema?.properties ?? {})) {
      init[k] = getInitialFieldValue(prop)
    }
    return init
  })

  if (isUrlElicitation(req)) {
    const safe = isSafeHttpUrl(req.url)
    return (
      <div className="rounded-xl border border-sky-500/40 bg-sky-500/10 p-3.5 text-xs">
        <div className="flex items-center gap-2 font-semibold text-sky-200">
          <ExternalLink className="h-4 w-4 text-sky-400" />
          External Action Required
        </div>
        <p className="mt-1 text-slate-200">{req.message}</p>
        <div className="mt-2.5 flex flex-wrap items-center gap-2">
          {safe ? (
            <a
              href={req.url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 rounded-md bg-sky-500/25 px-3 py-1.5 text-[11px] font-semibold text-sky-100 hover:bg-sky-500/35"
            >
              <ExternalLink className="h-3 w-3" />
              Open Link
            </a>
          ) : (
            <span className="font-mono text-[11px] text-rose-300">
              Blocked non-HTTP URL: {req.url}
            </span>
          )}
          <button
            type="button"
            onClick={() => onResolve(item.id, { action: 'accept' })}
            className="rounded-md bg-emerald-500/25 px-2.5 py-1.5 text-[11px] font-semibold text-emerald-100 hover:bg-emerald-500/35"
          >
            Continue
          </button>
          <button
            type="button"
            onClick={() => onResolve(item.id, { action: 'decline' })}
            className="rounded-md bg-rose-500/20 px-2.5 py-1.5 text-[11px] text-rose-200 hover:bg-rose-500/30"
          >
            Decline
          </button>
          <button
            type="button"
            onClick={() => onResolve(item.id, { action: 'cancel' })}
            className="rounded-md bg-white/10 px-2.5 py-1.5 text-[11px] text-slate-300 hover:bg-white/15"
          >
            Cancel
          </button>
        </div>
      </div>
    )
  }

  if (!isFormElicitation(req)) {
    return (
      <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3.5 text-xs">
        <div className="flex items-center gap-2 font-semibold text-amber-200">
          <Bot className="h-4 w-4 text-amber-400" />
          Unsupported Elicitation Mode ({req.mode})
        </div>
        <p className="mt-1 text-slate-200">{req.message}</p>
        <div className="mt-2.5 flex gap-1.5">
          <button
            type="button"
            onClick={() => onResolve(item.id, { action: 'decline' })}
            className="rounded-md bg-rose-500/20 px-2.5 py-1 text-[11px] text-rose-200 hover:bg-rose-500/30"
          >
            Decline
          </button>
          <button
            type="button"
            onClick={() => onResolve(item.id, { action: 'cancel' })}
            className="rounded-md bg-white/10 px-2.5 py-1 text-[11px] text-slate-300 hover:bg-white/15"
          >
            Cancel
          </button>
        </div>
      </div>
    )
  }

  const entries = Object.entries(req.requestedSchema?.properties ?? {})
  const requiredSet = new Set(req.requestedSchema?.required ?? [])

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    const content: Record<string, unknown> = {}
    for (const [k, prop] of entries) {
      const raw = values[k]
      if (prop.type === 'integer' || prop.type === 'number') {
        if (raw !== '' && raw !== undefined && raw !== null) {
          const n = Number(raw)
          if (Number.isFinite(n)) content[k] = prop.type === 'integer' ? Math.trunc(n) : n
        }
      } else {
        content[k] = raw
      }
    }
    onResolve(item.id, { action: 'accept', content })
  }

  return (
    <form
      onSubmit={handleSubmit}
      className="space-y-3 rounded-xl border border-sky-500/40 bg-sky-500/10 p-3.5 text-xs"
    >
      <div>
        <div className="flex items-center gap-2 font-semibold text-sky-200">
          <Bot className="h-4 w-4 text-sky-400" />
          {req.requestedSchema?.title ?? 'Agent Input Requested'}
        </div>
        <p className="mt-1 text-slate-200">{req.message}</p>
      </div>

      <div className="space-y-2.5">
        {entries.map(([key, prop]) => {
          const label = prop.title ?? key
          const isReq = requiredSet.has(key)

          if (prop.type === 'boolean') {
            return (
              <label key={key} className="flex cursor-pointer items-center gap-2 text-slate-200">
                <input
                  type="checkbox"
                  checked={Boolean(values[key])}
                  onChange={(e) => setValues((p) => ({ ...p, [key]: e.target.checked }))}
                  className="accent-sky-500"
                />
                <span className="font-medium">{label}</span>
                {prop.description && (
                  <span className="text-[11px] text-slate-400">— {prop.description}</span>
                )}
              </label>
            )
          }

          const multiOpts = getMultiSelectOptions(prop)
          if (prop.type === 'array' && multiOpts.length > 0) {
            const selected = Array.isArray(values[key]) ? (values[key] as string[]) : []
            return (
              <div key={key} className="space-y-1">
                <div className="text-[11px] font-medium text-slate-200">
                  {label}
                  {isReq && <span className="ml-0.5 text-rose-400">*</span>}
                </div>
                {prop.description && (
                  <p className="text-[10px] text-slate-400">{prop.description}</p>
                )}
                <div className="flex flex-wrap gap-1.5">
                  {multiOpts.map((opt) => {
                    const active = selected.includes(opt.value)
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() =>
                          setValues((p) => ({
                            ...p,
                            [key]: active
                              ? selected.filter((v) => v !== opt.value)
                              : [...selected, opt.value],
                          }))
                        }
                        className={cn(
                          'rounded-md border px-2 py-1 text-[11px] transition',
                          active
                            ? 'border-sky-400/60 bg-sky-500/25 text-white'
                            : 'border-white/10 bg-[#0b0e14] text-slate-300 hover:border-white/20',
                        )}
                      >
                        {opt.label}
                      </button>
                    )
                  })}
                </div>
              </div>
            )
          }

          const singleOpts = getSingleSelectOptions(prop)
          if (singleOpts.length > 0) {
            return (
              <div key={key} className="space-y-1">
                <label className="block text-[11px] font-medium text-slate-200">
                  {label}
                  {isReq && <span className="ml-0.5 text-rose-400">*</span>}
                </label>
                {prop.description && (
                  <p className="text-[10px] text-slate-400">{prop.description}</p>
                )}
                <select
                  value={String(values[key] ?? '')}
                  onChange={(e) => setValues((p) => ({ ...p, [key]: e.target.value }))}
                  className="w-full rounded-lg border border-white/10 bg-[#0b0e14] px-2.5 py-1.5 text-xs text-slate-100 outline-none focus:border-sky-500/50"
                >
                  {singleOpts.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
            )
          }

          const propRec = prop as Record<string, unknown>
          const format = typeof propRec.format === 'string' ? propRec.format : undefined
          const minVal = typeof propRec.minimum === 'number' ? propRec.minimum : undefined
          const maxVal = typeof propRec.maximum === 'number' ? propRec.maximum : undefined
          const inputType =
            prop.type === 'number' || prop.type === 'integer'
              ? 'number'
              : format === 'email'
                ? 'email'
                : format === 'uri'
                  ? 'url'
                  : format === 'date'
                    ? 'date'
                    : 'text'

          return (
            <div key={key} className="space-y-1">
              <label className="block text-[11px] font-medium text-slate-200">
                {label}
                {isReq && <span className="ml-0.5 text-rose-400">*</span>}
              </label>
              {prop.description && <p className="text-[10px] text-slate-400">{prop.description}</p>}
              <input
                type={inputType}
                required={isReq}
                min={minVal}
                max={maxVal}
                step={prop.type === 'integer' ? 1 : undefined}
                value={String(values[key] ?? '')}
                onChange={(e) => setValues((p) => ({ ...p, [key]: e.target.value }))}
                className="w-full rounded-lg border border-white/10 bg-[#0b0e14] px-2.5 py-1.5 text-xs text-slate-100 outline-none focus:border-sky-500/50"
              />
            </div>
          )
        })}
      </div>

      <div className="flex flex-wrap gap-1.5 pt-1">
        <button
          type="submit"
          className="rounded-md bg-emerald-500/25 px-3 py-1 text-[11px] font-semibold text-emerald-100 hover:bg-emerald-500/35"
        >
          Submit
        </button>
        <button
          type="button"
          onClick={() => onResolve(item.id, { action: 'decline' })}
          className="rounded-md bg-rose-500/20 px-2.5 py-1 text-[11px] text-rose-200 hover:bg-rose-500/30"
        >
          Decline
        </button>
        <button
          type="button"
          onClick={() => onResolve(item.id, { action: 'cancel' })}
          className="rounded-md bg-white/10 px-2.5 py-1 text-[11px] text-slate-300 hover:bg-white/15"
        >
          Cancel
        </button>
      </div>
    </form>
  )
}

function T3PendingQuestionCard({
  pending,
  isSubmitting,
  onSubmit,
}: {
  pending: T3PendingQuestion
  isSubmitting: boolean
  onSubmit: (requestId: string, answers: Record<string, string | string[]>) => void
}) {
  const [answers, setAnswers] = useState<Record<string, string | string[]>>(() => {
    const init: Record<string, string | string[]> = {}
    for (const q of pending.questions) {
      if (q.multiSelect) {
        init[q.id] = []
      } else if (q.initialAnswer != null) {
        init[q.id] = q.initialAnswer
      } else if (q.options.length > 0) {
        init[q.id] = q.options[0].value ?? q.options[0].label
      } else {
        init[q.id] = ''
      }
    }
    return init
  })

  if (pending.questions.length === 0) {
    return (
      <div className="mt-1.5 text-[11px] text-amber-100/80">
        • {pending.prompt ?? pending.id}
      </div>
    )
  }

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    onSubmit(pending.id, answers)
  }

  return (
    <form
      onSubmit={handleSubmit}
      className="mt-2.5 space-y-2.5 rounded-lg border border-amber-400/25 bg-[#0b0e14]/80 p-3"
    >
      {pending.questions.map((q) => {
        const cur = answers[q.id]
        const selectedArr = Array.isArray(cur) ? cur : []
        const selectedStr = typeof cur === 'string' ? cur : ''

        return (
          <div key={q.id} className="space-y-1.5">
            {q.header && (
              <div className="text-[10px] font-semibold uppercase tracking-wider text-amber-300">
                {q.header}
              </div>
            )}
            <p className="text-xs font-medium text-slate-100">{q.question}</p>

            {q.options.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {q.options.map((opt) => {
                  const ansVal = opt.value ?? opt.label
                  const active = q.multiSelect
                    ? selectedArr.includes(ansVal)
                    : selectedStr === ansVal
                  return (
                    <button
                      key={ansVal}
                      type="button"
                      onClick={() => {
                        setAnswers((prev) => ({
                          ...prev,
                          [q.id]: q.multiSelect
                            ? active
                              ? selectedArr.filter((v) => v !== ansVal)
                              : [...selectedArr, ansVal]
                            : ansVal,
                        }))
                      }}
                      title={opt.description ?? undefined}
                      className={cn(
                        'rounded-md border px-2.5 py-1 text-left text-[11px] transition',
                        active
                          ? 'border-violet-400/60 bg-violet-500/25 text-white'
                          : 'border-white/10 bg-[#111622] text-slate-300 hover:border-white/20',
                      )}
                    >
                      <div className="font-medium">{opt.label}</div>
                      {opt.description && (
                        <div className="text-[10px] text-slate-400">{opt.description}</div>
                      )}
                    </button>
                  )
                })}
              </div>
            )}

            {(q.allowCustomAnswer || q.options.length === 0) && !q.multiSelect && (
              <input
                type="text"
                value={selectedStr}
                onChange={(e) => setAnswers((prev) => ({ ...prev, [q.id]: e.target.value }))}
                placeholder={
                  q.options.length > 0 ? 'Or type a custom answer…' : 'Type your answer…'
                }
                className="w-full rounded-md border border-white/10 bg-[#111622] px-2.5 py-1.5 text-xs text-slate-100 outline-none focus:border-violet-500/50"
              />
            )}
          </div>
        )
      })}

      <div className="flex justify-end">
        <button
          type="submit"
          disabled={isSubmitting}
          className="inline-flex items-center gap-1.5 rounded-md bg-violet-500/25 px-3 py-1 text-[11px] font-semibold text-violet-100 ring-1 ring-violet-400/40 hover:bg-violet-500/35 disabled:opacity-50"
        >
          {isSubmitting ? (
            <Loader2 className="h-3 w-3 animate-spin" />
          ) : (
            <Send className="h-3 w-3" />
          )}
          Send Answer to T3
        </button>
      </div>
    </form>
  )
}

export function RunStatusBadge({ status }: { status: AgentRunStatus }) {
  switch (status) {
    case 'starting':
    case 'running':
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-sky-500/20 px-2 py-0.5 text-[10px] font-semibold uppercase text-sky-300">
          <Loader2 className="h-2.5 w-2.5 animate-spin" />
          {status}
        </span>
      )
    case 'waiting':
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/20 px-2 py-0.5 text-[10px] font-semibold uppercase text-amber-300">
          <AlertTriangle className="h-2.5 w-2.5" />
          Waiting
        </span>
      )
    case 'completed':
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/20 px-2 py-0.5 text-[10px] font-semibold uppercase text-emerald-300">
          <CheckCircle2 className="h-2.5 w-2.5" />
          Done
        </span>
      )
    case 'failed':
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-rose-500/20 px-2 py-0.5 text-[10px] font-semibold uppercase text-rose-300">
          <XCircle className="h-2.5 w-2.5" />
          Failed
        </span>
      )
    case 'cancelled':
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-slate-500/20 px-2 py-0.5 text-[10px] font-semibold uppercase text-slate-300">
          Stopped
        </span>
      )
  }
}

// ---------------------------------------------------------------------------
// Live ACP Run View (powered by `acp-web` + `acp-web/react`)
// ---------------------------------------------------------------------------

function foldSessionUpdate(prev: AcpUiMessage[], update: SessionUpdate): AcpUiMessage[] {
  const next = prev.slice()
  const ensureAssistant = (): AcpUiMessage => {
    const last = next[next.length - 1]
    if (last && last.role === 'assistant') {
      const clone = { ...last, toolCalls: last.toolCalls.slice() }
      next[next.length - 1] = clone
      return clone
    }
    const created: AcpUiMessage = {
      id: `resumed-asst-${next.length}`,
      role: 'assistant',
      text: '',
      thoughts: '',
      toolCalls: [],
      images: [],
      createdAt: Date.now(),
    }
    next.push(created)
    return created
  }

  if (update.sessionUpdate === 'user_message_chunk') {
    const chunk = update.content.type === 'text' ? update.content.text : ''
    if (!chunk) return prev
    const last = next[next.length - 1]
    if (last && last.role === 'user') {
      next[next.length - 1] = { ...last, text: last.text + chunk }
    } else {
      next.push({
        id: `resumed-user-${next.length}`,
        role: 'user',
        text: chunk,
        thoughts: '',
        toolCalls: [],
        images: [],
        createdAt: Date.now(),
      })
    }
    return next
  }

  if (update.sessionUpdate === 'agent_message_chunk') {
    const chunk = update.content.type === 'text' ? update.content.text : ''
    if (!chunk) return prev
    const target = ensureAssistant()
    target.text += chunk
    return next
  }

  if (update.sessionUpdate === 'agent_thought_chunk') {
    const chunk = update.content.type === 'text' ? update.content.text : ''
    if (!chunk) return prev
    const target = ensureAssistant()
    target.thoughts += chunk
    return next
  }

  if (update.sessionUpdate === 'tool_call_update') {
    const target = ensureAssistant()
    const idx = target.toolCalls.findIndex((t) => t.toolCallId === update.toolCallId)
    if (idx >= 0) {
      target.toolCalls[idx] = {
        ...target.toolCalls[idx],
        title: update.title ?? target.toolCalls[idx].title,
        status: update.status ?? target.toolCalls[idx].status,
      }
    } else {
      target.toolCalls.push({
        toolCallId: update.toolCallId,
        name: update.name ?? null,
        title: update.title ?? update.name ?? update.toolCallId,
        kind: update.kind ?? null,
        status: update.status ?? 'in_progress',
        content: [],
      })
    }
    return next
  }

  return prev
}

function deriveAcpTurnStatus(
  stopReason: string | undefined,
  error: string | null | undefined,
  cancelledByUser: boolean,
): 'completed' | 'cancelled' | 'failed' {
  if (error || stopReason === 'error') return 'failed'
  if (cancelledByUser || stopReason === 'cancelled') return 'cancelled'
  return 'completed'
}

function AcpRunSessionView({
  run,
  runner,
}: {
  run: AgentRunRecord
  runner: AcpRunnerSummary | null
}) {
  const queryClient = useQueryClient()
  const [followUp, setFollowUp] = useState('')
  const [pendingPerms, setPendingPerms] = useState<PendingPermission[]>([])
  const [pendingElicits, setPendingElicits] = useState<PendingElicitation[]>([])
  const [openThoughts, setOpenThoughts] = useState<Record<string, boolean>>({})
  const [resumedState, setResumedState] = useState<{
    status: 'idle' | 'connecting' | 'ready' | 'streaming' | 'error'
    messages: AcpUiMessage[]
    error: string | null
  }>({ status: 'idle', messages: [], error: null })
  const resumedClientRef = useRef<AcpClient | null>(null)
  const resumedMessagesRef = useRef<AcpUiMessage[]>([])
  const autoResumedForRef = useRef<Set<string>>(new Set())
  const sentInitialForRunRef = useRef<Set<string>>(new Set())
  const cancelledByUserRef = useRef(false)
  const mountedRunIdRef = useRef(run.id)
  const bottomRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    mountedRunIdRef.current = run.id
    cancelledByUserRef.current = false
    return () => {
      mountedRunIdRef.current = ''
    }
  }, [run.id])

  const handlePermissionRequest = useCallback(
    (request: RequestPermissionRequest): Promise<RequestPermissionResponse> => {
      return new Promise<RequestPermissionResponse>((resolve) => {
        const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
        setPendingPerms((prev) => [...prev, { id, request, resolve }])
      })
    },
    [],
  )

  const resolvePermission = (permId: string, optionId: string | null) => {
    setPendingPerms((prev) => {
      const target = prev.find((p) => p.id === permId)
      if (target) {
        target.resolve({
          outcome: optionId
            ? { outcome: 'selected', optionId }
            : { outcome: 'cancelled' },
        })
      }
      return prev.filter((p) => p.id !== permId)
    })
  }

  const handleElicitationRequest = useCallback(
    (request: CreateElicitationRequest): Promise<CreateElicitationResponse> => {
      return new Promise<CreateElicitationResponse>((resolve) => {
        const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
        setPendingElicits((prev) => [...prev, { id, request, resolve }])
      })
    },
    [],
  )

  const handleElicitationComplete = useCallback((elicitationId: string) => {
    setPendingElicits((prev) =>
      prev.filter((item) => {
        if (isUrlElicitation(item.request) && item.request.elicitationId === elicitationId) {
          item.resolve({ action: 'accept' })
          return false
        }
        return true
      }),
    )
  }, [])

  const resolveElicitation = (elicitId: string, response: CreateElicitationResponse) => {
    setPendingElicits((prev) => {
      const target = prev.find((e) => e.id === elicitId)
      if (target) target.resolve(response)
      return prev.filter((e) => e.id !== elicitId)
    })
  }

  const createRawTransport = useCallback(() => {
    if (!runner) {
      throw new Error('Associated ACP runner was deleted')
    }
    return runner.transport === 'websocket'
      ? createWebSocketTransport(runner.url)
      : createHttpSseTransport(`/api/acp-proxy?runnerId=${encodeURIComponent(runner.id)}`)
  }, [runner])

  const createTransport = useCallback(() => {
    return observeElicitationComplete(createRawTransport(), handleElicitationComplete)
  }, [createRawTransport, handleElicitationComplete])

  const acp = useAcpSession({
    createTransport,
    autoConnect: Boolean(runner && run.status === 'starting'),
    resetKey: run.id,
    clientOptions: {
      clientInfo: { name: 'repodeck', version: '0.1.0' },
      onPermissionRequest: handlePermissionRequest,
      onElicitationRequest: handleElicitationRequest,
    },
    sessionParams: run.acpCwd ? { cwd: run.acpCwd } : undefined,
  })

  // Passively capture live ACP v2 quota snapshots into RepoDeck's quota tracker
  const lastRecordedQuotaRef = useRef<string>('')
  useEffect(() => {
    if (!runner || !acp.quota) return
    const key = JSON.stringify(acp.quota.pools)
    if (key === lastRecordedQuotaRef.current) return
    lastRecordedQuotaRef.current = key
    void recordLiveQuotaFn({
      data: {
        runnerId: runner.id,
        pools: acp.quota.pools,
        agentName: acp.agentInfo?.name ?? null,
        agentVersion: acp.agentInfo?.version ?? null,
      },
    })
      .then(() => queryClient.invalidateQueries({ queryKey: ['quota-overview'] }))
      .catch(() => {})
  }, [runner, acp.quota, acp.agentInfo, queryClient])

  // Auto-send initial prompt once for freshly created runs
  useEffect(() => {
    if (!runner) return
    if (run.status !== 'starting') return
    if (sentInitialForRunRef.current.has(run.id)) return
    sentInitialForRunRef.current.add(run.id)

    void (async () => {
      try {
        cancelledByUserRef.current = false
        const sid = await acp.connect()
        if (acp.store.isDisposed || mountedRunIdRef.current !== run.id) return
        await updateAgentRunFn({
          data: { id: run.id, status: 'running', acpSessionId: sid, error: null },
        })
        queryClient.invalidateQueries({ queryKey: ['agent-runs'] })
        await acp.send(run.prompt)
        // If drawer closed or switched runs while streaming, the session store was disposed:
        // do not falsely mark a still-running remote session as completed.
        if (acp.store.isDisposed || mountedRunIdRef.current !== run.id) return
        const snap = acp.store.getSnapshot()
        const lastAssistant = [...snap.messages]
          .reverse()
          .find((m) => m.role === 'assistant')
        const finalStatus = deriveAcpTurnStatus(
          lastAssistant?.stopReason,
          snap.error,
          cancelledByUserRef.current,
        )
        cancelledByUserRef.current = false
        await updateAgentRunFn({
          data: {
            id: run.id,
            status: finalStatus,
            lastMessagePreview: lastAssistant?.text.slice(0, 220) ?? null,
            error: snap.error ?? null,
          },
        })
        queryClient.invalidateQueries({ queryKey: ['agent-runs'] })
      } catch (err) {
        if (acp.store.isDisposed || mountedRunIdRef.current !== run.id) return
        await updateAgentRunFn({
          data: {
            id: run.id,
            status: 'failed',
            error: err instanceof Error ? err.message : String(err),
          },
        })
        queryClient.invalidateQueries({ queryKey: ['agent-runs'] })
      }
    })()
  }, [run.id, run.status, run.prompt, runner, acp, queryClient])

  const handleResumeDetached = useCallback(async () => {
    if (!runner || !run.acpSessionId) return
    resumedClientRef.current?.dispose()
    resumedMessagesRef.current = []
    setResumedState({ status: 'connecting', messages: [], error: null })
    try {
      const client = new AcpClient(createRawTransport(), {
        clientInfo: { name: 'repodeck', version: '0.1.0' },
        onPermissionRequest: handlePermissionRequest,
        onElicitationRequest: handleElicitationRequest,
      })
      client.onElicitationComplete((n) => handleElicitationComplete(n.elicitationId))
      client.onQuotaStatus((snap) => {
        const key = JSON.stringify(snap.pools)
        if (key === lastRecordedQuotaRef.current) return
        lastRecordedQuotaRef.current = key
        void recordLiveQuotaFn({
          data: {
            runnerId: runner.id,
            pools: snap.pools,
            agentName: client.agentInfo?.name ?? null,
            agentVersion: client.agentInfo?.version ?? null,
          },
        })
          .then(() => queryClient.invalidateQueries({ queryKey: ['quota-overview'] }))
          .catch(() => {})
      })
      resumedClientRef.current = client
      let sawRunningState = false
      const persistResumedIdle = (msgs: AcpUiMessage[]) => {
        if (mountedRunIdRef.current !== run.id) return
        const lastAssistant = [...msgs].reverse().find((m) => m.role === 'assistant')
        const finalStatus = deriveAcpTurnStatus(
          lastAssistant?.stopReason,
          null,
          cancelledByUserRef.current,
        )
        cancelledByUserRef.current = false
        void updateAgentRunFn({
          data: {
            id: run.id,
            status: finalStatus,
            lastMessagePreview: lastAssistant?.text.slice(0, 220) ?? null,
            error: null,
          },
        }).then(() => queryClient.invalidateQueries({ queryKey: ['agent-runs'] }))
      }
      client.onUpdate((notif) => {
        if (notif.sessionId !== run.acpSessionId) return
        const nextMsgs = foldSessionUpdate(resumedMessagesRef.current, notif.update)
        resumedMessagesRef.current = nextMsgs
        const isIdleUpdate =
          notif.update.sessionUpdate === 'state_update' && notif.update.state === 'idle'
        const isRunningUpdate =
          notif.update.sessionUpdate === 'state_update' && notif.update.state === 'running'
        if (isRunningUpdate) sawRunningState = true
        setResumedState((prev) => ({
          ...prev,
          status: isIdleUpdate ? 'ready' : isRunningUpdate ? 'streaming' : prev.status,
          messages: nextMsgs,
        }))
        if (isIdleUpdate) {
          persistResumedIdle(nextMsgs)
        }
      })
      await client.initialize()
      await client.resumeSession({
        sessionId: run.acpSessionId,
        cwd: run.acpCwd ?? '/',
        replayFrom: { type: 'start' },
      })
      setResumedState((prev) => ({
        ...prev,
        status: prev.status === 'connecting' ? 'ready' : prev.status,
      }))
      // If the replayed session is already idle after reload, sync the stored run status too
      if (!sawRunningState && (run.status === 'running' || run.status === 'waiting')) {
        persistResumedIdle(resumedMessagesRef.current)
      }
    } catch (err) {
      setResumedState((prev) => ({
        ...prev,
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
      }))
    }
  }, [
    runner,
    run.id,
    run.status,
    run.acpSessionId,
    run.acpCwd,
    createRawTransport,
    handlePermissionRequest,
    handleElicitationRequest,
    handleElicitationComplete,
    queryClient,
  ])

  // Dispose resumed ACP client when switching runs or unmounting
  useEffect(() => {
    return () => {
      resumedClientRef.current?.dispose()
      resumedClientRef.current = null
    }
  }, [run.id])

  // Auto-resume detached ACP sessions that were running/waiting across a page reload
  useEffect(() => {
    if (!runner || !run.acpSessionId) return
    if (run.status !== 'running' && run.status !== 'waiting') return
    if (acp.messages.length > 0 || acp.sessionId === run.acpSessionId) return
    if (autoResumedForRef.current.has(run.id)) return
    autoResumedForRef.current.add(run.id)
    void handleResumeDetached()
  }, [run.id, run.status, run.acpSessionId, runner, acp.messages.length, acp.sessionId, handleResumeDetached])

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
  }, [acp.messages, resumedState.messages, pendingPerms.length, pendingElicits.length])

  const modelOption = useMemo(
    () => acp.configOptions.find((o) => o.configId === 'model' || o.category === 'model'),
    [acp.configOptions],
  )

  const usingResumed = Boolean(resumedClientRef.current && resumedState.status !== 'idle')
  const displayMessages = usingResumed ? resumedState.messages : acp.messages
  const effectiveStatus = usingResumed ? resumedState.status : acp.status
  const effectiveError = usingResumed ? resumedState.error : acp.error

  const handleSendFollowUp = async (delivery?: 'steer' | 'queue') => {
    const text = followUp.trim()
    if (!text) return
    setFollowUp('')
    try {
      cancelledByUserRef.current = false
      await updateAgentRunFn({ data: { id: run.id, status: 'running', error: null } })
      queryClient.invalidateQueries({ queryKey: ['agent-runs'] })
      if (usingResumed && resumedClientRef.current && run.acpSessionId) {
        const userMsg: AcpUiMessage = {
          id: `resumed-user-${Date.now()}`,
          role: 'user',
          text,
          thoughts: '',
          toolCalls: [],
          images: [],
          createdAt: Date.now(),
        }
        resumedMessagesRef.current = [...resumedMessagesRef.current, userMsg]
        setResumedState((prev) => ({
          ...prev,
          status: 'streaming',
          error: null,
          messages: [...prev.messages, userMsg],
        }))
        const turn = await resumedClientRef.current.prompt(run.acpSessionId, text, {
          delivery,
        })
        if (mountedRunIdRef.current !== run.id) return
        const finalStatus = deriveAcpTurnStatus(
          turn.stopReason,
          null,
          cancelledByUserRef.current,
        )
        cancelledByUserRef.current = false
        setResumedState((prev) => ({ ...prev, status: 'ready' }))
        await updateAgentRunFn({
          data: {
            id: run.id,
            status: finalStatus,
            lastMessagePreview: turn.text.slice(0, 220) || null,
            error: null,
          },
        })
        queryClient.invalidateQueries({ queryKey: ['agent-runs'] })
        return
      }
      await acp.store.send(text, delivery ? { delivery } : undefined)
      if (acp.store.isDisposed || mountedRunIdRef.current !== run.id) return
      const snap = acp.store.getSnapshot()
      const lastAssistant = [...snap.messages].reverse().find((m) => m.role === 'assistant')
      const finalStatus = deriveAcpTurnStatus(
        lastAssistant?.stopReason,
        snap.error,
        cancelledByUserRef.current,
      )
      cancelledByUserRef.current = false
      await updateAgentRunFn({
        data: {
          id: run.id,
          status: finalStatus,
          lastMessagePreview: lastAssistant?.text.slice(0, 220) ?? null,
          error: snap.error ?? null,
        },
      })
      queryClient.invalidateQueries({ queryKey: ['agent-runs'] })
    } catch (err) {
      if (acp.store.isDisposed || mountedRunIdRef.current !== run.id) return
      const msg = err instanceof Error ? err.message : String(err)
      if (usingResumed) {
        setResumedState((prev) => ({ ...prev, status: 'error', error: msg }))
      }
      await updateAgentRunFn({
        data: {
          id: run.id,
          status: 'failed',
          error: msg,
        },
      })
      queryClient.invalidateQueries({ queryKey: ['agent-runs'] })
    }
  }

  if (!runner) {
    return (
      <div className="p-5 text-xs text-rose-300">
        The ACP runner for this run (<code className="font-mono">{run.runnerLabel}</code>) has been
        removed.
      </div>
    )
  }

  const isBusy = effectiveStatus === 'streaming' || effectiveStatus === 'connecting'

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* ACP session toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/8 bg-[#111622] px-4 py-2 text-[11px]">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1 rounded bg-sky-500/20 px-1.5 py-0.5 font-mono text-[10px] text-sky-300">
            <Server className="h-3 w-3" />
            {runner.label}
          </span>
          <span
            className={cn(
              'rounded px-1.5 py-0.5 font-mono text-[10px]',
              effectiveStatus === 'streaming'
                ? 'bg-sky-500/20 text-sky-200'
                : effectiveStatus === 'ready'
                  ? 'bg-emerald-500/15 text-emerald-300'
                  : effectiveStatus === 'error'
                    ? 'bg-rose-500/20 text-rose-300'
                    : 'bg-white/6 text-slate-400',
            )}
          >
            {usingResumed ? `resumed · ${effectiveStatus}` : effectiveStatus}
          </span>
          {acp.agentInfo && (
            <span className="font-mono text-[10px] text-slate-400">
              {acp.agentInfo.name}
              {acp.agentInfo.version ? ` v${acp.agentInfo.version}` : ''}
            </span>
          )}
          {(acp.sessionId ?? run.acpSessionId) && (
            <span
              className="font-mono text-[10px] text-slate-500"
              title={acp.sessionId ?? run.acpSessionId ?? ''}
            >
              sid:{(acp.sessionId ?? run.acpSessionId ?? '').slice(0, 8)}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          {modelOption && modelOption.type === 'select' && (
            <select
              value={String(modelOption.currentValue)}
              onChange={(e) => void acp.setConfigOption(modelOption.configId, e.target.value)}
              className="max-w-[180px] rounded border border-white/10 bg-[#0b0e14] px-1.5 py-0.5 text-[10px] text-slate-200 outline-none"
            >
              {modelOption.options.flatMap((opt) =>
                'options' in opt
                  ? opt.options.map((child) => (
                      <option key={child.value} value={child.value}>
                        {child.name}
                      </option>
                    ))
                  : [
                      <option key={opt.value} value={opt.value}>
                        {opt.name}
                      </option>,
                    ],
              )}
            </select>
          )}

          {effectiveStatus === 'idle' && run.acpSessionId && (
            <button
              type="button"
              onClick={() => void handleResumeDetached()}
              className="rounded border border-emerald-500/35 bg-emerald-500/15 px-2 py-0.5 text-[10px] font-medium text-emerald-200 hover:bg-emerald-500/25"
            >
              Resume Session
            </button>
          )}
          {effectiveStatus === 'idle' && !run.acpSessionId && (
            <button
              type="button"
              onClick={() => void acp.connect()}
              className="rounded border border-sky-500/30 bg-sky-500/15 px-2 py-0.5 text-[10px] font-medium text-sky-200 hover:bg-sky-500/25"
            >
              Connect
            </button>
          )}
          {isBusy && (
            <button
              type="button"
              onClick={() => {
                cancelledByUserRef.current = true
                if (usingResumed && resumedClientRef.current && run.acpSessionId) {
                  void resumedClientRef.current.cancel(run.acpSessionId)
                } else {
                  void acp.cancel()
                }
              }}
              className="inline-flex items-center gap-1 rounded border border-rose-500/30 bg-rose-500/15 px-2 py-0.5 text-[10px] font-medium text-rose-200 hover:bg-rose-500/25"
            >
              <Square className="h-2.5 w-2.5" />
              Cancel
            </button>
          )}
        </div>
      </div>

      {/* Transcript stream */}
      <div className="flex-1 space-y-3 overflow-y-auto px-4 py-4">
        {displayMessages.length === 0 && !effectiveError && (
          <div className="rounded-xl border border-white/8 bg-[#111622] p-3.5 text-xs text-slate-400">
            <div className="font-semibold text-slate-200">Initial Task Prompt</div>
            <pre className="mt-2 whitespace-pre-wrap font-mono text-[11px] text-slate-400">
              {run.prompt}
            </pre>
            {effectiveStatus === 'idle' && (
              <div className="mt-3 flex flex-wrap gap-2">
                {run.acpSessionId && (
                  <button
                    type="button"
                    onClick={() => void handleResumeDetached()}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500/20 px-3 py-1.5 text-xs font-semibold text-emerald-200 hover:bg-emerald-500/30"
                  >
                    <RefreshCw className="h-3 w-3" />
                    Resume Detached Session ({run.acpSessionId.slice(0, 8)})
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void acp.send(run.prompt)}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-sky-500/20 px-3 py-1.5 text-xs font-semibold text-sky-200 hover:bg-sky-500/30"
                >
                  <Send className="h-3 w-3" />
                  Start Fresh on {runner.label}
                </button>
              </div>
            )}
          </div>
        )}

        {displayMessages.map((msg) => (
          <div
            key={msg.id}
            className={cn(
              'rounded-xl border p-3 text-xs',
              msg.role === 'user'
                ? 'border-sky-500/25 bg-sky-500/[0.08] text-slate-100'
                : 'border-white/8 bg-[#111622] text-slate-200',
            )}
          >
            <div className="mb-1.5 flex items-center justify-between text-[10px] text-slate-500">
              <span className="font-semibold uppercase tracking-wider text-slate-400">
                {msg.role === 'user' ? 'You' : acp.agentInfo?.name ?? 'Agent'}
              </span>
              {msg.usage && (
                <span className="font-mono">
                  {msg.usage.inputTokens != null && msg.usage.outputTokens != null
                    ? `${msg.usage.inputTokens} in · ${msg.usage.outputTokens} out`
                    : `${msg.usage.totalTokens} tokens`}
                </span>
              )}
            </div>

            {msg.thoughts && (
              <div className="mb-2 rounded-lg border border-white/6 bg-[#0b0e14] px-2.5 py-1.5">
                <button
                  type="button"
                  onClick={() =>
                    setOpenThoughts((prev) => ({ ...prev, [msg.id]: !prev[msg.id] }))
                  }
                  className="flex items-center gap-1 text-[10px] font-medium text-slate-400 hover:text-slate-200"
                >
                  {openThoughts[msg.id] ? (
                    <ChevronDown className="h-3 w-3" />
                  ) : (
                    <ChevronRight className="h-3 w-3" />
                  )}
                  Thinking ({msg.thoughts.length} chars)
                </button>
                {openThoughts[msg.id] && (
                  <pre className="mt-1.5 whitespace-pre-wrap font-mono text-[10px] text-slate-400">
                    {msg.thoughts}
                  </pre>
                )}
              </div>
            )}

            {msg.toolCalls.length > 0 && (
              <div className="mb-2 space-y-1.5">
                {msg.toolCalls.map((tc) => (
                  <div
                    key={tc.toolCallId}
                    className="rounded-lg border border-white/8 bg-[#0b0e14] px-2.5 py-1.5 text-[11px]"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex items-center gap-1.5 font-mono text-slate-200">
                        <Wrench className="h-3 w-3 text-sky-400" />
                        {tc.title || tc.name || tc.toolCallId}
                      </span>
                      <span
                        className={cn(
                          'rounded px-1.5 py-0.5 text-[9px] uppercase',
                          tc.status === 'completed'
                            ? 'bg-emerald-500/15 text-emerald-300'
                            : tc.status === 'failed'
                              ? 'bg-rose-500/20 text-rose-300'
                              : 'bg-sky-500/15 text-sky-300',
                        )}
                      >
                        {tc.status}
                      </span>
                    </div>
                    {tc.diffs && tc.diffs.length > 0 && (
                      <div className="mt-1.5 space-y-1">
                        {tc.diffs.map((d, i) => {
                          const paths = d.changes
                            .map((c) => c.toPath ?? c.fromPath)
                            .filter((p): p is string => Boolean(p))
                          return (
                            <div
                              key={`${tc.toolCallId}-diff-${i}`}
                              className="rounded bg-white/5 px-2 py-1 font-mono text-[10px] text-amber-200"
                            >
                              <div>diff: {paths.length > 0 ? paths.join(', ') : 'patch'}</div>
                              {d.patch?.content && (
                                <pre className="mt-1 max-h-36 overflow-auto whitespace-pre-wrap text-[10px] text-slate-300">
                                  {d.patch.content.slice(0, 1200)}
                                </pre>
                              )}
                            </div>
                          )
                        })}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}

            {msg.text && (
              <pre className="whitespace-pre-wrap break-words font-sans text-xs leading-relaxed text-slate-200">
                {msg.text}
              </pre>
            )}
          </div>
        ))}

        {/* Interactive ACP v2 elicitation cards (form & URL) */}
        {pendingElicits.map((item) => (
          <AcpElicitationCard key={item.id} item={item} onResolve={resolveElicitation} />
        ))}

        {/* Interactive ACP permission approval cards */}
        {pendingPerms.map((perm) => (
          <div
            key={perm.id}
            className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3.5 text-xs"
          >
            <div className="flex items-center gap-2 font-semibold text-amber-200">
              <ShieldAlert className="h-4 w-4 text-amber-400" />
              Permission Required: {perm.request.title}
            </div>
            {perm.request.description && (
              <p className="mt-1 text-[11px] text-amber-100/80">{perm.request.description}</p>
            )}
            {perm.request.subject?.type === 'command' && (
              <pre className="mt-2 rounded bg-black/40 px-2.5 py-1.5 font-mono text-[11px] text-amber-100">
                $ {perm.request.subject.command}
              </pre>
            )}
            <div className="mt-2.5 flex flex-wrap gap-1.5">
              {perm.request.options.map((opt) => (
                <button
                  key={opt.optionId}
                  type="button"
                  onClick={() => resolvePermission(perm.id, opt.optionId)}
                  className={cn(
                    'rounded-md px-2.5 py-1 text-[11px] font-semibold transition',
                    opt.kind.startsWith('allow')
                      ? 'bg-emerald-500/25 text-emerald-100 hover:bg-emerald-500/35'
                      : 'bg-rose-500/25 text-rose-100 hover:bg-rose-500/35',
                  )}
                >
                  {opt.name}
                </button>
              ))}
              <button
                type="button"
                onClick={() => resolvePermission(perm.id, null)}
                className="rounded-md bg-white/10 px-2.5 py-1 text-[11px] text-slate-300 hover:bg-white/15"
              >
                Cancel
              </button>
            </div>
          </div>
        ))}

        {/* Pending steered/queued messages */}
        {acp.pending.length > 0 && (
          <div className="space-y-1">
            {acp.pending.map((p) => (
              <div
                key={p.id}
                className="flex items-center justify-between gap-2 rounded-lg border border-sky-500/25 bg-sky-500/10 px-3 py-1.5 text-[11px] text-sky-200"
              >
                <span className="truncate">
                  [{p.delivery ?? 'queued'}] {p.text}
                </span>
                <button
                  type="button"
                  onClick={() => acp.store.withdraw(p.id)}
                  className="text-[10px] text-slate-400 hover:text-white"
                >
                  Withdraw
                </button>
              </div>
            ))}
          </div>
        )}

        {(effectiveError || run.error) && (
          <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-300">
            {effectiveError ?? run.error}
          </div>
        )}

        <div ref={bottomRef} />
      </div>

      {/* Follow-up / Steer composer */}
      <div className="border-t border-white/8 bg-[#111622] px-4 py-3">
        <div className="flex gap-2">
          <input
            type="text"
            value={followUp}
            onChange={(e) => setFollowUp(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                void handleSendFollowUp()
              }
            }}
            placeholder={
              isBusy && acp.promptDelivery.includes('steer')
                ? 'Steer running agent…'
                : 'Send follow-up message…'
            }
            className="flex-1 rounded-lg border border-white/10 bg-[#0b0e14] px-3 py-1.5 text-xs text-slate-100 outline-none focus:border-sky-500/50"
          />
          {isBusy && acp.promptDelivery.includes('steer') ? (
            <button
              type="button"
              onClick={() => void handleSendFollowUp('steer')}
              disabled={!followUp.trim()}
              className="rounded-lg bg-amber-500/25 px-3 py-1.5 text-xs font-semibold text-amber-100 hover:bg-amber-500/35 disabled:opacity-40"
            >
              Steer
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => void handleSendFollowUp(isBusy ? 'queue' : undefined)}
            disabled={!followUp.trim() || (isBusy && acp.promptDelivery.length === 0)}
            className="inline-flex items-center gap-1 rounded-lg bg-sky-500/25 px-3 py-1.5 text-xs font-semibold text-sky-100 hover:bg-sky-500/35 disabled:opacity-40"
          >
            <Send className="h-3.5 w-3.5" />
            {isBusy ? 'Queue' : 'Send'}
          </button>
        </div>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// T3 Network Run View (polls `/mcp` + deep-link into T3 Code UI)
// ---------------------------------------------------------------------------

function T3RunMonitorView({ run }: { run: AgentRunRecord }) {
  const queryClient = useQueryClient()
  const [followUp, setFollowUp] = useState('')

  const shouldPoll =
    run.status === 'starting' || run.status === 'running' || run.status === 'waiting'

  const pollQuery = useQuery({
    queryKey: ['t3-run-poll', run.id],
    queryFn: () => pollT3RunFn({ data: { runId: run.id } }),
    refetchInterval: shouldPoll ? 3500 : false,
  })

  const sendMutation = useMutation({
    mutationFn: (message: string) =>
      sendT3FollowUpFn({ data: { runId: run.id, message } }),
    onSuccess: () => {
      setFollowUp('')
      queryClient.invalidateQueries({ queryKey: ['agent-runs'] })
      queryClient.invalidateQueries({ queryKey: ['t3-run-poll', run.id] })
    },
  })

  const stopMutation = useMutation({
    mutationFn: (force: boolean) =>
      interruptT3RunFn({ data: { runId: run.id, force } }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['agent-runs'] })
      queryClient.invalidateQueries({ queryKey: ['t3-run-poll', run.id] })
    },
  })

  const respondQuestionMutation = useMutation({
    mutationFn: (vars: { requestId: string; answers: Record<string, string | string[]> }) =>
      respondT3QuestionFn({
        data: { runId: run.id, requestId: vars.requestId, answers: vars.answers },
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['agent-runs'] })
      queryClient.invalidateQueries({ queryKey: ['t3-run-poll', run.id] })
    },
  })

  const data = pollQuery.data
  const displayRun = data?.run ?? run

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* T3 toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/8 bg-[#111622] px-4 py-2.5 text-[11px]">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1 rounded bg-violet-500/20 px-1.5 py-0.5 font-mono text-[10px] text-violet-300">
            <Cpu className="h-3 w-3" />
            {displayRun.t3EnvironmentLabel ?? displayRun.runnerLabel}
          </span>
          <RunStatusBadge status={displayRun.status} />
          {displayRun.t3WorkspaceStrategy && (
            <span className="rounded bg-white/6 px-1.5 py-0.5 font-mono text-[10px] text-slate-400">
              {displayRun.t3WorkspaceStrategy}
            </span>
          )}
          {displayRun.t3ModelLabel && (
            <span className="truncate font-mono text-[10px] text-slate-400">
              {displayRun.t3ModelLabel}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          {displayRun.t3Link && (
            <a
              href={displayRun.t3Link}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 rounded-md bg-violet-500/25 px-2.5 py-1 text-[11px] font-semibold text-violet-100 ring-1 ring-violet-400/40 hover:bg-violet-500/35"
            >
              <ExternalLink className="h-3 w-3" />
              Open in T3
            </a>
          )}
          <button
            type="button"
            onClick={() => pollQuery.refetch()}
            className="rounded-md border border-white/10 bg-white/5 p-1 text-slate-300 hover:bg-white/10"
            title="Poll now"
          >
            <RefreshCw className={cn('h-3.5 w-3.5', pollQuery.isFetching && 'animate-spin')} />
          </button>
          {(displayRun.status === 'running' || displayRun.status === 'waiting') && (
            <button
              type="button"
              onClick={() => stopMutation.mutate(false)}
              disabled={stopMutation.isPending}
              className="inline-flex items-center gap-1 rounded-md border border-rose-500/30 bg-rose-500/15 px-2 py-1 text-[10px] font-medium text-rose-200 hover:bg-rose-500/25"
              title="Interrupt running T3 turn"
            >
              <Square className="h-2.5 w-2.5" />
              Stop
            </button>
          )}
        </div>
      </div>

      {/* Waiting for approval / questions callout */}
      {data && (data.waitingApproval || data.pendingQuestions.length > 0) && (
        <div className="mx-4 mt-3 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-200">
          <div className="flex items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 font-semibold">
              <ShieldAlert className="h-4 w-4 text-amber-400" />
              {data.waitingApproval
                ? 'This T3 thread is waiting for an approval in T3 Code.'
                : `${data.pendingQuestions.length} pending question(s) in T3 Code.`}
            </span>
            {displayRun.t3Link && (
              <a
                href={displayRun.t3Link}
                target="_blank"
                rel="noreferrer"
                className="shrink-0 rounded bg-amber-500/25 px-2 py-0.5 text-[11px] font-semibold text-amber-100 hover:bg-amber-500/35"
              >
                Review in T3 →
              </a>
            )}
          </div>
          {data.pendingQuestions.map((q) => (
            <T3PendingQuestionCard
              key={q.id}
              pending={q}
              isSubmitting={respondQuestionMutation.isPending}
              onSubmit={(requestId, answers) =>
                respondQuestionMutation.mutate({ requestId, answers })
              }
            />
          ))}
        </div>
      )}

      {/* Activity items */}
      <div className="flex-1 space-y-2.5 overflow-y-auto px-4 py-4">
        {data?.error && (
          <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
            {data.error}
          </div>
        )}

        {pollQuery.isLoading ? (
          <div className="flex items-center gap-2 text-xs text-slate-400">
            <Loader2 className="h-4 w-4 animate-spin text-violet-400" />
            Reading T3 thread activity…
          </div>
        ) : (data?.items.length ?? 0) === 0 ? (
          <div className="rounded-xl border border-white/8 bg-[#111622] p-3.5 text-xs text-slate-400">
            Thread <code className="text-violet-300">{displayRun.t3ThreadId}</code> launched.
            Completed messages &amp; activity items appear here as T3 finishes each step (open in
            T3 Code for live token streaming).
          </div>
        ) : (
          [...(data?.items ?? [])].reverse().map((item) => (
            <div
              key={item.id}
              className={cn(
                'rounded-xl border p-3 text-xs',
                item.role === 'user'
                  ? 'border-violet-500/25 bg-violet-500/[0.08] text-slate-100'
                  : 'border-white/8 bg-[#111622] text-slate-200',
              )}
            >
              <div className="mb-1 flex items-center justify-between gap-2 text-[10px] text-slate-500">
                <span className="flex items-center gap-1.5 font-semibold uppercase tracking-wider text-slate-400">
                  {item.kind !== 'message' && <Terminal className="h-3 w-3 text-violet-400" />}
                  {item.title ?? item.role ?? item.kind}
                </span>
                <div className="flex items-center gap-1.5">
                  {item.status && (
                    <span className="rounded bg-white/6 px-1.5 py-0.5 font-mono text-[9px] text-slate-400">
                      {item.status}
                    </span>
                  )}
                  {item.createdAt && <span>{formatRelativeTime(item.createdAt)}</span>}
                </div>
              </div>
              {item.text && (
                <pre className="whitespace-pre-wrap break-words font-sans text-xs leading-relaxed text-slate-200">
                  {item.text}
                </pre>
              )}
            </div>
          ))
        )}
      </div>

      {/* Follow-up box */}
      <div className="border-t border-white/8 bg-[#111622] px-4 py-3">
        <div className="flex gap-2">
          <input
            type="text"
            value={followUp}
            onChange={(e) => setFollowUp(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && followUp.trim()) {
                e.preventDefault()
                sendMutation.mutate(followUp.trim())
              }
            }}
            placeholder="Send follow-up message to T3 thread…"
            className="flex-1 rounded-lg border border-white/10 bg-[#0b0e14] px-3 py-1.5 text-xs text-slate-100 outline-none focus:border-violet-500/50"
          />
          <button
            type="button"
            onClick={() => followUp.trim() && sendMutation.mutate(followUp.trim())}
            disabled={!followUp.trim() || sendMutation.isPending}
            className="inline-flex items-center gap-1 rounded-lg bg-violet-500/25 px-3 py-1.5 text-xs font-semibold text-violet-100 hover:bg-violet-500/35 disabled:opacity-40"
          >
            {sendMutation.isPending ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Send className="h-3.5 w-3.5" />
            )}
            Send
          </button>
        </div>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Main RunDrawer Shell
// ---------------------------------------------------------------------------

export function RunDrawer({ open, activeRunId, onSelectRun, onClose }: RunDrawerProps) {
  const queryClient = useQueryClient()

  const runsQuery = useQuery({
    queryKey: ['agent-runs'],
    queryFn: () => getAgentRunsFn(),
    enabled: open,
    refetchInterval: open ? 8000 : false,
  })

  const runnersQuery = useQuery({
    queryKey: ['runners-list'],
    queryFn: () => getRunners(),
    enabled: open,
  })

  const deleteRunMutation = useMutation({
    mutationFn: (id: string) => deleteAgentRunFn({ data: { id } }),
    onSuccess: (remaining) => {
      queryClient.setQueryData(['agent-runs'], remaining)
      if (remaining.length > 0 && remaining.every((r) => r.id !== activeRunId)) {
        onSelectRun(remaining[0].id)
      }
    },
  })

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  if (!open) return null

  const runs = runsQuery.data ?? []
  const runners: RunnerSummary[] = runnersQuery.data ?? []
  const activeRun =
    runs.find((r) => r.id === activeRunId) ?? (runs.length > 0 ? runs[0] : null)
  const acpRunner =
    activeRun?.runnerKind === 'acp'
      ? ((runners.find((r) => r.id === activeRun.runnerId && r.kind === 'acp') as
          | AcpRunnerSummary
          | undefined) ?? null)
      : null

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/50 backdrop-blur-[2px]">
      <div className="flex-1" onClick={onClose} />

      <aside className="flex h-full w-full max-w-[660px] flex-col border-l border-white/10 bg-[#0e131e] shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-white/8 px-5 py-3.5">
          <div className="flex min-w-0 items-center gap-2.5">
            <Bot className="h-4 w-4 shrink-0 text-sky-400" />
            <div className="min-w-0">
              <h2 className="truncate text-sm font-bold text-white">
                {activeRun ? activeRun.title : 'Agent Runs'}
              </h2>
              {activeRun && (
                <p className="truncate font-mono text-[10px] text-slate-400">
                  {activeRun.repoKey} · started {formatRelativeTime(activeRun.createdAt)}
                </p>
              )}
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

        {/* Recent runs strip */}
        {runs.length > 0 && (
          <div className="flex items-center gap-1.5 overflow-x-auto border-b border-white/8 bg-[#0b0e14] px-4 py-2">
            {runs.slice(0, 12).map((r) => (
              <div
                key={r.id}
                className={cn(
                  'group flex shrink-0 items-center gap-1.5 rounded-lg border px-2 py-1 text-[11px] transition',
                  activeRun?.id === r.id
                    ? r.runnerKind === 't3'
                      ? 'border-violet-500/50 bg-violet-500/20 text-white'
                      : 'border-sky-500/50 bg-sky-500/20 text-white'
                    : 'border-white/8 bg-[#111622] text-slate-400 hover:text-slate-200',
                )}
              >
                <button
                  type="button"
                  onClick={() => onSelectRun(r.id)}
                  className="flex items-center gap-1.5"
                >
                  {r.runnerKind === 't3' ? (
                    <Network className="h-3 w-3 text-violet-400" />
                  ) : (
                    <Server className="h-3 w-3 text-sky-400" />
                  )}
                  <span className="max-w-[140px] truncate font-medium">{r.repoKey}</span>
                  <span
                    className={cn(
                      'h-1.5 w-1.5 rounded-full',
                      r.status === 'running' || r.status === 'starting'
                        ? 'animate-pulse bg-sky-400'
                        : r.status === 'waiting'
                          ? 'bg-amber-400'
                          : r.status === 'completed'
                            ? 'bg-emerald-400'
                            : r.status === 'failed'
                              ? 'bg-rose-400'
                              : 'bg-slate-500',
                    )}
                  />
                </button>
                <button
                  type="button"
                  onClick={() => deleteRunMutation.mutate(r.id)}
                  className="opacity-0 transition hover:text-rose-300 group-hover:opacity-100"
                  title="Remove from history"
                >
                  <Trash2 className="h-2.5 w-2.5" />
                </button>
              </div>
            ))}
          </div>
        )}

        {/* Active run body */}
        {!activeRun ? (
          <div className="flex flex-1 flex-col items-center justify-center p-8 text-center text-xs text-slate-400">
            <Bot className="mb-2 h-8 w-8 text-slate-600" />
            <p className="font-medium text-slate-300">No agent runs yet</p>
            <p className="mt-1 max-w-xs text-slate-500">
              Click <strong>Dispatch</strong> on any drifted watcher, declared task, or repo
              inspector to fire off an ACP or T3 Network task.
            </p>
          </div>
        ) : activeRun.runnerKind === 't3' ? (
          <T3RunMonitorView key={activeRun.id} run={activeRun} />
        ) : (
          <AcpRunSessionView key={activeRun.id} run={activeRun} runner={acpRunner} />
        )}
      </aside>
    </div>
  )
}
