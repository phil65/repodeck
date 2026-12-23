import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertTriangle,
  Check,
  ExternalLink,
  KeyRound,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
  Wallet,
} from 'lucide-react'
import { useState } from 'react'
import {
  getProviderBudgetsFn,
  refreshProviderBudgetsFn,
  removeBudgetEntryFn,
  saveBudgetEntryFn,
} from '../functions/budgets'
import {
  formatBudgetAmount,
  parseAmountInput,
  type BudgetStatus,
  type ProviderBudgetRow,
  type ProviderBudgetsResponse,
} from '../lib/budget-types'
import { cn, formatRelativeTime } from '../lib/utils'

const QUERY_KEY = ['provider-budgets']

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

const STATUS_META: Record<BudgetStatus, { label: string; className: string }> = {
  ok: { label: 'API', className: 'bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-500/25' },
  manual: { label: 'Manual', className: 'bg-sky-500/15 text-sky-300 ring-1 ring-sky-500/25' },
  no_key: { label: 'No key', className: 'bg-white/8 text-slate-400' },
  admin_key_needed: {
    label: 'Admin key needed',
    className: 'bg-amber-500/15 text-amber-300 ring-1 ring-amber-500/25',
  },
  error: { label: 'Error', className: 'bg-rose-500/20 text-rose-300 ring-1 ring-rose-500/30' },
}

interface EntryDraft {
  id: string | null
  label: string
  billingUrl: string
  amount: string
  currency: string
  lowThreshold: string
  note: string
  /** Registry providers keep their own name and link. */
  isRegistry: boolean
}

function draftFromRow(row: ProviderBudgetRow): EntryDraft {
  return {
    id: row.providerId,
    label: row.label,
    billingUrl: row.manual?.billingUrl ?? row.billingUrl ?? '',
    amount: row.manual?.amount != null ? String(row.manual.amount) : '',
    currency: row.manual?.currency ?? row.reading?.currency ?? 'USD',
    lowThreshold: row.manual?.lowThreshold != null ? String(row.manual.lowThreshold) : '',
    note: row.manual?.note ?? '',
    isRegistry: !row.custom,
  }
}

const EMPTY_DRAFT: EntryDraft = {
  id: null,
  label: '',
  billingUrl: '',
  amount: '',
  currency: 'USD',
  lowThreshold: '',
  note: '',
  isRegistry: false,
}

const inputClass =
  'w-full rounded-lg border border-white/10 bg-[#0b0e14] px-2.5 py-1.5 text-xs text-slate-100 outline-none focus:border-sky-500/50'

function EntryForm({
  draft,
  onChange,
  onSave,
  onCancel,
  saving,
  error,
  knownProviders,
}: {
  draft: EntryDraft
  onChange: (draft: EntryDraft) => void
  onSave: () => void
  onCancel: () => void
  saving: boolean
  error: string | null
  knownProviders: ProviderBudgetsResponse['knownProviders']
}) {
  const isNew = draft.id === null
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        onSave()
      }}
      className="space-y-3 rounded-lg border border-sky-500/25 bg-[#0b0e14]/60 p-3"
    >
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-6">
        {!draft.isRegistry && (
          <>
            <label className="space-y-1 text-[11px] lg:col-span-2">
              <span className="text-slate-300">Provider</span>
              <input
                required
                list={isNew ? 'budget-known-providers' : undefined}
                value={draft.label}
                disabled={!isNew}
                onChange={(e) => {
                  const known = knownProviders.find((p) => p.label.toLowerCase() === e.target.value.toLowerCase())
                  onChange({
                    ...draft,
                    label: e.target.value,
                    billingUrl: known?.billingUrl ?? draft.billingUrl,
                  })
                }}
                placeholder="e.g. Mistral"
                className={inputClass}
              />
              <datalist id="budget-known-providers">
                {knownProviders.map((p) => (
                  <option key={p.id} value={p.label} />
                ))}
              </datalist>
            </label>
            <label className="space-y-1 text-[11px] lg:col-span-4">
              <span className="text-slate-300">Billing page</span>
              <input
                type="url"
                value={draft.billingUrl}
                onChange={(e) => onChange({ ...draft, billingUrl: e.target.value })}
                placeholder="https://…"
                className={inputClass}
              />
            </label>
          </>
        )}
        <label className="space-y-1 text-[11px]">
          <span className="text-slate-300">Balance</span>
          <input
            inputMode="decimal"
            value={draft.amount}
            onChange={(e) => onChange({ ...draft, amount: e.target.value })}
            placeholder="empty: none"
            className={cn(inputClass, 'font-mono')}
          />
        </label>
        <label className="space-y-1 text-[11px]">
          <span className="text-slate-300">Currency</span>
          <input
            value={draft.currency}
            onChange={(e) => onChange({ ...draft, currency: e.target.value })}
            placeholder="USD"
            className={cn(inputClass, 'font-mono uppercase')}
          />
        </label>
        <label className="space-y-1 text-[11px]">
          <span className="text-slate-300">Warn below</span>
          <input
            inputMode="decimal"
            value={draft.lowThreshold}
            onChange={(e) => onChange({ ...draft, lowThreshold: e.target.value })}
            placeholder="2"
            className={cn(inputClass, 'font-mono')}
          />
        </label>
        <label className="space-y-1 text-[11px] sm:col-span-2 lg:col-span-3">
          <span className="text-slate-300">Note</span>
          <input
            value={draft.note}
            onChange={(e) => onChange({ ...draft, note: e.target.value })}
            placeholder="e.g. prepaid, expires March"
            className={inputClass}
          />
        </label>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="submit"
          disabled={saving}
          className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500/25 px-3 py-1.5 text-xs font-semibold text-emerald-100 hover:bg-emerald-500/35 disabled:opacity-50"
        >
          {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
          Save
        </button>
        <button
          type="button"
          onClick={onCancel}
          className="rounded-lg px-3 py-1.5 text-xs text-slate-400 hover:bg-white/8 hover:text-white"
        >
          Cancel
        </button>
        {draft.isRegistry && (
          <span className="text-[11px] text-slate-500">
            A balance typed here counts when the API gives none (or fails).
          </span>
        )}
        {error && <span className="text-[11px] text-rose-300">{error}</span>}
      </div>
    </form>
  )
}

function BalanceCell({ row }: { row: ProviderBudgetRow }) {
  const { reading, effective } = row
  return (
    <div className="space-y-0.5">
      <div
        className={cn(
          'font-mono text-sm font-semibold',
          row.low ? 'text-rose-300' : effective ? 'text-white' : 'text-slate-500',
        )}
      >
        {effective ? formatBudgetAmount(effective.amount, effective.currency) : '—'}
        {effective?.source === 'manual' && row.hasApi && (
          <span className="ml-1.5 font-sans text-[10px] font-normal text-sky-300">manual</span>
        )}
      </div>
      {reading && (reading.used != null || reading.limit != null) && (
        <div className="font-mono text-[11px] text-slate-400">
          {reading.used != null && (
            <>
              used {reading.partial ? 'at least ' : ''}
              {formatBudgetAmount(reading.used, reading.currency)}
            </>
          )}
          {reading.limit != null && (reading.used != null ? ' of ' : 'of ')}
          {reading.limit != null && formatBudgetAmount(reading.limit, reading.currency)}
        </div>
      )}
      {reading && <div className="text-[11px] text-slate-500">{reading.meaning}</div>}
    </div>
  )
}

function StatusCell({ row }: { row: ProviderBudgetRow }) {
  const meta = STATUS_META[row.status]
  return (
    <div className="space-y-1">
      <span
        className={cn(
          'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium',
          meta.className,
        )}
        title={row.error ?? row.hint ?? undefined}
      >
        {row.status === 'admin_key_needed' && <KeyRound className="h-3 w-3" />}
        {row.status === 'error' && <AlertTriangle className="h-3 w-3" />}
        {meta.label}
      </span>
      {row.error && <div className="max-w-xs text-[11px] leading-snug text-rose-300/90">{row.error}</div>}
      {!row.error && row.hint && <div className="text-[11px] text-slate-500">{row.hint}</div>}
    </div>
  )
}

function CheckedCell({ row }: { row: ProviderBudgetRow }) {
  return (
    <div className="space-y-0.5 text-[11px] text-slate-400">
      {row.checkedAt && (
        <div title={new Date(row.checkedAt).toLocaleString()}>checked {formatRelativeTime(row.checkedAt)}</div>
      )}
      {row.manual?.amount != null && (
        <div title={new Date(row.manual.enteredAt).toLocaleString()}>
          entered {formatRelativeTime(row.manual.enteredAt)}
        </div>
      )}
      {!row.checkedAt && row.manual?.amount == null && <div className="text-slate-600">—</div>}
    </div>
  )
}

export function ProviderBudgetsSection() {
  const queryClient = useQueryClient()
  const budgetsQuery = useQuery({
    queryKey: QUERY_KEY,
    queryFn: () => getProviderBudgetsFn(),
    staleTime: 5 * 60_000,
  })
  const data = budgetsQuery.data
  const [draft, setDraft] = useState<EntryDraft | null>(null)
  const [formError, setFormError] = useState<string | null>(null)

  // Refresh refills the server cache, then the list is fetched again (GET reads the manual
  // entries as they are now): a slow refresh can't put back an entry edited meanwhile.
  const refreshMutation = useMutation({
    mutationFn: () => refreshProviderBudgetsFn(),
    onSettled: () => queryClient.invalidateQueries({ queryKey: QUERY_KEY }),
  })

  const saveMutation = useMutation({
    mutationFn: ({ d, amount, lowThreshold }: { d: EntryDraft; amount: number | null; lowThreshold: number | null }) =>
      saveBudgetEntryFn({
        data: {
          id: d.id,
          label: d.isRegistry ? null : d.label.trim(),
          billingUrl: d.isRegistry ? null : d.billingUrl.trim() || null,
          amount,
          currency: d.currency.trim() || 'USD',
          note: d.note.trim() || null,
          lowThreshold,
        },
      }),
    onSuccess: () => {
      setDraft(null)
      setFormError(null)
      queryClient.invalidateQueries({ queryKey: QUERY_KEY })
    },
    onError: (err) => setFormError(err instanceof Error ? err.message : String(err)),
  })

  const removeMutation = useMutation({
    mutationFn: (id: string) => removeBudgetEntryFn({ data: { id } }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: QUERY_KEY }),
  })

  const startNew = () => {
    setFormError(null)
    setDraft({ ...EMPTY_DRAFT })
  }

  const saveDraft = () => {
    if (!draft) return
    const amount = parseAmountInput(draft.amount)
    if (!amount.ok) {
      setFormError('The balance must be a number, e.g. 1500, 1,500.50 or 12,50')
      return
    }
    const threshold = parseAmountInput(draft.lowThreshold)
    if (!threshold.ok || (threshold.value != null && threshold.value < 0)) {
      setFormError('"Warn below" must be a number of 0 or more (empty: default)')
      return
    }
    // A registry provider's name typed in the add form edits that provider (resolved on the server).
    saveMutation.mutate({ d: draft, amount: amount.value, lowThreshold: threshold.value })
  }

  // Providers with nothing to show yet (manual, no entry) go into one compact strip.
  const isEmptyManual = (r: ProviderBudgetRow) => r.status === 'manual' && !r.manual
  const tableRows = data?.rows.filter((r) => !isEmptyManual(r) || draft?.id === r.providerId) ?? []
  const emptyRows = data?.rows.filter((r) => isEmptyManual(r) && draft?.id !== r.providerId) ?? []

  const isRefreshing = refreshMutation.isPending
  const lowCount = data?.rows.filter((r) => r.low).length ?? 0
  const errorCount = data?.rows.filter((r) => r.status === 'error').length ?? 0

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Wallet className="h-4 w-4 text-emerald-400" />
          <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-300">API Provider Budgets</h3>
          {data && !data.localOnly && (
            <span className="text-[11px] text-slate-500">
              {data.checkedAt
                ? `API readings from ${formatRelativeTime(data.checkedAt)}, kept ${data.ttlMinutes} min`
                : 'API readings kept 30 min'}
            </span>
          )}
        </div>
        {data && !data.localOnly && (
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={startNew}
              className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-[#0b0e14] px-2.5 py-1.5 text-xs font-medium text-slate-200 transition hover:border-sky-500/40 hover:bg-sky-500/15 hover:text-sky-200"
            >
              <Plus className="h-3.5 w-3.5" />
              Add provider
            </button>
            <button
              type="button"
              disabled={isRefreshing}
              onClick={() => refreshMutation.mutate()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-sky-500/20 px-3 py-1.5 text-xs font-medium text-sky-200 transition hover:bg-sky-500/30 disabled:opacity-50"
            >
              <RefreshCw className={cn('h-3.5 w-3.5', isRefreshing && 'animate-spin')} />
              {isRefreshing ? 'Reading providers...' : 'Refresh Budgets'}
            </button>
          </div>
        )}
      </div>

      {(refreshMutation.isError || removeMutation.isError) && (
        <div className="flex items-center justify-between gap-2 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
          <span>
            {refreshMutation.isError
              ? `Refresh failed: ${errorText(refreshMutation.error)}`
              : `Remove failed: ${errorText(removeMutation.error)}`}
          </span>
          <button
            type="button"
            onClick={() => {
              refreshMutation.reset()
              removeMutation.reset()
            }}
            className="text-rose-300 hover:text-white"
          >
            Dismiss
          </button>
        </div>
      )}

      {budgetsQuery.isLoading ? (
        <div className="flex items-center gap-2 rounded-xl border border-white/8 bg-[#111622] p-6 text-xs text-slate-400">
          <Loader2 className="h-4 w-4 animate-spin text-sky-400" />
          Reading provider budgets...
        </div>
      ) : budgetsQuery.isError ? (
        <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-4 text-xs text-rose-200">
          Could not load budgets: {budgetsQuery.error instanceof Error ? budgetsQuery.error.message : 'unknown error'}
        </div>
      ) : data?.localOnly ? (
        <div className="rounded-xl border border-dashed border-white/15 bg-[#111622]/60 p-5 text-xs text-slate-400">
          Provider budgets are local only: this server mirror has none of the API keys. Open the local RepoDeck to see
          them.
        </div>
      ) : data ? (
        <div className="space-y-3 rounded-xl border border-white/8 bg-[#111622] p-4">
          <div className="flex flex-wrap items-center gap-2">
            {data.totals.length === 0 ? (
              <span className="text-xs text-slate-500">No balances known yet.</span>
            ) : (
              data.totals.map((t) => (
                <span
                  key={t.currency}
                  className="inline-flex items-baseline gap-1.5 rounded-lg border border-white/10 bg-[#0b0e14] px-3 py-1.5"
                  title={`Sum of ${t.providers} provider balance(s) in ${t.currency}; other currencies are not converted`}
                >
                  <span className="font-mono text-sm font-semibold text-white">
                    {formatBudgetAmount(t.amount, t.currency)}
                  </span>
                  <span className="text-[11px] text-slate-400">
                    across {t.providers} provider{t.providers === 1 ? '' : 's'}
                  </span>
                </span>
              ))
            )}
            {lowCount > 0 && (
              <span className="rounded-full bg-rose-500/20 px-2 py-0.5 text-[11px] font-medium text-rose-300">
                {lowCount} low
              </span>
            )}
            {errorCount > 0 && (
              <span className="rounded-full bg-rose-500/15 px-2 py-0.5 text-[11px] font-medium text-rose-300">
                {errorCount} check{errorCount === 1 ? '' : 's'} failed
              </span>
            )}
          </div>

          {draft && draft.id === null && (
            <EntryForm
              draft={draft}
              onChange={setDraft}
              onSave={saveDraft}
              onCancel={() => setDraft(null)}
              saving={saveMutation.isPending}
              error={formError}
              knownProviders={data.knownProviders}
            />
          )}

          {tableRows.length === 0 ? (
            data.rows.length > 0 ? null : (
              <div className="text-xs text-slate-400">
                No provider keys found in this server's environment and no manual entries. Add a provider to track its
                balance by hand.
              </div>
            )
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-white/8 text-[10px] uppercase tracking-wider text-slate-500">
                    <th className="py-2 pr-3 font-medium">Provider</th>
                    <th className="py-2 pr-3 font-medium">Balance</th>
                    <th className="py-2 pr-3 font-medium">Source</th>
                    <th className="py-2 pr-3 font-medium">Last checked</th>
                    <th className="py-2 pr-3 font-medium">Note</th>
                    <th className="py-2 font-medium" />
                  </tr>
                </thead>
                <tbody>
                  {tableRows.map((row) => (
                    <BudgetRow
                      key={row.providerId}
                      row={row}
                      editing={draft?.id === row.providerId ? draft : null}
                      onEdit={() => {
                        setFormError(null)
                        setDraft(draftFromRow(row))
                      }}
                      onDraftChange={setDraft}
                      onSave={saveDraft}
                      onCancel={() => setDraft(null)}
                      onRemove={() => removeMutation.mutate(row.providerId)}
                      saving={saveMutation.isPending}
                      removing={removeMutation.isPending && removeMutation.variables === row.providerId}
                      formError={formError}
                      knownProviders={data.knownProviders}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {emptyRows.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 border-t border-white/5 pt-3">
              <span
                className="mr-1 text-[11px] text-slate-500"
                title="A key is set, but the provider has no balance API"
              >
                Key set, no balance API, nothing entered:
              </span>
              {emptyRows.map((row) => (
                <span
                  key={row.providerId}
                  className="inline-flex items-center gap-1 rounded-md border border-white/10 bg-[#0b0e14] px-2 py-0.5 text-[11px] text-slate-300"
                >
                  <button
                    type="button"
                    className="hover:text-sky-200"
                    title="Enter a balance"
                    onClick={() => {
                      setFormError(null)
                      setDraft(draftFromRow(row))
                    }}
                  >
                    {row.label}
                  </button>
                  {row.billingUrl && (
                    <a
                      href={row.billingUrl}
                      target="_blank"
                      rel="noreferrer noopener"
                      className="text-slate-500 hover:text-sky-300"
                      title="Open the billing page"
                    >
                      <ExternalLink className="h-3 w-3" />
                    </a>
                  )}
                </span>
              ))}
            </div>
          )}
        </div>
      ) : null}
    </section>
  )
}

function BudgetRow({
  row,
  editing,
  onEdit,
  onDraftChange,
  onSave,
  onCancel,
  onRemove,
  saving,
  removing,
  formError,
  knownProviders,
}: {
  row: ProviderBudgetRow
  editing: EntryDraft | null
  onEdit: () => void
  onDraftChange: (draft: EntryDraft) => void
  onSave: () => void
  onCancel: () => void
  onRemove: () => void
  saving: boolean
  removing: boolean
  formError: string | null
  knownProviders: ProviderBudgetsResponse['knownProviders']
}) {
  return (
    <>
      <tr
        className={cn(
          'border-b border-white/5 align-top',
          row.low && 'bg-rose-500/8',
          row.status === 'error' && !row.low && 'bg-rose-500/4',
        )}
      >
        <td className="py-2.5 pr-3">
          <div className="flex items-center gap-1.5">
            <span className="font-medium text-slate-100">{row.label}</span>
            {row.billingUrl && (
              <a
                href={row.billingUrl}
                target="_blank"
                rel="noreferrer noopener"
                className="text-slate-500 hover:text-sky-300"
                title="Open the billing page"
              >
                <ExternalLink className="h-3 w-3" />
              </a>
            )}
          </div>
          {row.low && row.lowThreshold != null && row.effective && (
            <div className="text-[11px] text-rose-300">
              below {formatBudgetAmount(row.lowThreshold, row.effective.currency)}
            </div>
          )}
        </td>
        <td className="py-2.5 pr-3">
          <BalanceCell row={row} />
        </td>
        <td className="py-2.5 pr-3">
          <StatusCell row={row} />
        </td>
        <td className="py-2.5 pr-3">
          <CheckedCell row={row} />
        </td>
        <td className="max-w-[16rem] py-2.5 pr-3 text-[11px] text-slate-400">{row.manual?.note ?? ''}</td>
        <td className="py-2.5 text-right whitespace-nowrap">
          <button
            type="button"
            onClick={onEdit}
            className="rounded-md p-1 text-slate-400 hover:bg-white/10 hover:text-white"
            title={row.hasApi ? 'Manual balance, threshold, note' : 'Edit balance'}
          >
            <Pencil className="h-3.5 w-3.5" />
          </button>
          {row.manual && (
            <button
              type="button"
              onClick={onRemove}
              disabled={removing}
              className="rounded-md p-1 text-slate-400 hover:bg-rose-500/15 hover:text-rose-300 disabled:opacity-50"
              title={row.custom ? 'Remove this provider' : 'Remove the manual entry'}
            >
              {removing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
            </button>
          )}
        </td>
      </tr>
      {editing && (
        <tr>
          <td colSpan={6} className="py-2">
            <EntryForm
              draft={editing}
              onChange={onDraftChange}
              onSave={onSave}
              onCancel={onCancel}
              saving={saving}
              error={formError}
              knownProviders={knownProviders}
            />
          </td>
        </tr>
      )}
    </>
  )
}
