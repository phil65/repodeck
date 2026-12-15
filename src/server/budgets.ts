/**
 * Provider budgets sensor: balances and spend of API providers (registry in `budget-providers.ts`)
 * plus the owner's manual entries for providers without an API.
 *
 * Keys come from this server's environment and never leave it: rows carry env var names,
 * never values; provider error texts are scrubbed of the key before they are stored.
 */
import path from 'node:path'
import { z } from 'zod'
import {
  budgetSlug,
  effectiveBalance,
  resolveLowThreshold,
  totalsByCurrency,
  type BudgetReading,
  type BudgetStatus,
  type ManualBudgetEntry,
  type ProviderBudgetRow,
  type ProviderBudgetsResponse,
} from '../lib/budget-types'
import {
  BUDGET_PROVIDERS,
  BudgetHttpError,
  errorMessageFromBody,
  findBudgetProvider,
  findBudgetProviderByName,
  scrubSecrets,
  type BudgetProvider,
  type JsonGet,
} from './budget-providers'
import { readCache, writeCache } from './cache'
import { getCacheDir } from './config'
import { readValidatedListStore, updateValidatedListStore } from './json-store'
import { isServerMirrorMode } from './workspaces'

const CACHE_KEY = 'provider_budgets_v1'
export const BUDGET_TTL_MS = 30 * 60 * 1000
const FETCH_TIMEOUT_MS = 10_000

type Env = Record<string, string | undefined>

// ---------------------------------------------------------------------------
// Manual entries (JSON store, shared by the web UI and the stdio MCP server)

const manualEntrySchema = z.object({
  id: z.string().min(1),
  label: z.string().nullable().optional(),
  billingUrl: z.string().nullable().optional(),
  amount: z.number().finite().nullable(),
  currency: z.string().min(1).max(12),
  note: z.string().nullable().optional(),
  lowThreshold: z.number().finite().nullable().optional(),
  enteredAt: z.string(),
})

function manualStorePath(): string {
  return path.join(getCacheDir(), 'provider-budgets.json')
}

export async function listManualBudgetEntries(): Promise<ManualBudgetEntry[]> {
  const loaded = await readValidatedListStore(manualStorePath(), 'entries', manualEntrySchema)
  return loaded.items
}

export interface ManualBudgetInput {
  /** Registry id or the slug of an owner-added provider; omitted: derived from `label`. */
  id?: string | null
  label?: string | null
  billingUrl?: string | null
  amount: number | null
  currency: string
  note?: string | null
  lowThreshold?: number | null
}

export function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || url.protocol === 'http:'
  } catch {
    return false
  }
}

export async function saveManualBudgetEntry(
  input: ManualBudgetInput,
  now: Date = new Date(),
): Promise<ManualBudgetEntry> {
  // A name typed in "Add provider" may be a registry provider ("Black Forest Labs" is `bfl`):
  // that edits its entry instead of adding a second row that would count twice.
  const byName = input.id?.trim() ? undefined : findBudgetProviderByName(input.label ?? '')
  const id = (input.id?.trim() || byName?.id || budgetSlug(input.label ?? '')).slice(0, 60)
  if (!id) throw new Error('A provider needs a name')
  const registry = findBudgetProvider(id)
  if (!registry && !input.label?.trim()) throw new Error('A new provider needs a name')
  const billingUrl = input.billingUrl?.trim() || null
  if (billingUrl && !isHttpUrl(billingUrl)) throw new Error('The billing link must be an http(s) URL')
  const currency = input.currency.trim().toUpperCase() || 'USD'
  if (currency.length > 12) throw new Error('Currency too long')

  return updateValidatedListStore(manualStorePath(), 'entries', manualEntrySchema, (current) => {
    const prev = current.find((e) => e.id === id)
    const amountChanged = !prev || prev.amount !== input.amount || prev.currency !== currency
    const entry: ManualBudgetEntry = {
      id,
      label: registry ? null : input.label!.trim(),
      billingUrl: registry ? null : billingUrl,
      amount: input.amount,
      currency,
      note: input.note?.trim() || null,
      lowThreshold: input.lowThreshold ?? null,
      // Editing the note or threshold keeps the age of the balance.
      enteredAt: amountChanged ? now.toISOString() : prev.enteredAt,
    }
    const next = prev ? current.map((e) => (e.id === id ? entry : e)) : [...current, entry]
    return { next, result: entry }
  })
}

export async function removeManualBudgetEntry(id: string): Promise<boolean> {
  return updateValidatedListStore(manualStorePath(), 'entries', manualEntrySchema, (current) => {
    const next = current.filter((e) => e.id !== id)
    return { next, result: next.length !== current.length, skipWrite: next.length === current.length }
  })
}

// ---------------------------------------------------------------------------
// API readings

interface CachedReading {
  providerId: string
  /** Name (not value) of the env var whose key was used: a new key means a new reading. */
  keyEnv: string
  status: 'ok' | 'error'
  reading: BudgetReading | null
  error: string | null
  checkedAt: string
}

interface BudgetCache {
  readings: CachedReading[]
}

function firstSetEnv(names: string[], env: Env): string | null {
  return names.find((n) => (env[n] ?? '').trim() !== '') ?? null
}

/** All key values in the environment the registry knows, for scrubbing. */
function knownSecrets(env: Env): string[] {
  const names = new Set<string>()
  for (const p of BUDGET_PROVIDERS) {
    for (const n of [...p.envVars, ...(p.api?.envVars ?? [])]) names.add(n)
  }
  return [...names].map((n) => env[n]).filter((v): v is string => !!v)
}

export const fetchJson: JsonGet = async (url, headers) => {
  const res = await fetch(url, {
    headers: { Accept: 'application/json', 'User-Agent': 'repodeck', ...headers },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  })
  const text = await res.text()
  if (!res.ok) throw new BudgetHttpError(res.status, `HTTP ${res.status}: ${errorMessageFromBody(text)}`)
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new Error(`HTTP ${res.status}: answer is not JSON`)
  }
}

/** Runs one provider's budget call; never throws, never lets the key into the result. */
export async function checkProvider(
  provider: BudgetProvider,
  keyEnv: string,
  env: Env,
  get: JsonGet = fetchJson,
  now: Date = new Date(),
): Promise<CachedReading> {
  const key = env[keyEnv]!.trim()
  const checkedAt = now.toISOString()
  try {
    const reading = await provider.api!.run(key, get, now)
    return { providerId: provider.id, keyEnv, status: 'ok', reading, error: null, checkedAt }
  } catch (err) {
    const raw =
      err instanceof Error
        ? err.name === 'TimeoutError' || err.name === 'AbortError'
          ? `timed out after ${FETCH_TIMEOUT_MS / 1000}s`
          : err.message
        : String(err)
    let error = scrubSecrets(raw, [key, ...knownSecrets(env)])
    if (err instanceof BudgetHttpError && (err.status === 401 || err.status === 403)) {
      const hint = provider.api!.forbiddenHint
      if (hint) error = `${error} (${hint})`
    }
    return { providerId: provider.id, keyEnv, status: 'error', reading: null, error, checkedAt }
  }
}

// ---------------------------------------------------------------------------
// Overview

export interface BudgetOverviewOptions {
  refresh?: boolean
  env?: Env
  get?: JsonGet
  now?: Date
}

export async function getProviderBudgets(opts: BudgetOverviewOptions = {}): Promise<ProviderBudgetsResponse> {
  const ttlMinutes = BUDGET_TTL_MS / 60_000
  if (isServerMirrorMode()) {
    return { localOnly: true, rows: [], totals: [], checkedAt: null, ttlMinutes, knownProviders: [] }
  }
  const env = opts.env ?? process.env
  const now = opts.now ?? new Date()
  // Which API providers to read, and with which key
  const wanted = new Map<string, string>()
  for (const p of BUDGET_PROVIDERS) {
    if (!p.api) continue
    const keyEnv = firstSetEnv(p.api.envVars, env)
    if (keyEnv) wanted.set(p.id, keyEnv)
  }

  // Freshness per reading (not per cache file): rewriting the file for one new key must not
  // extend the life of the others.
  const cached = await readCache<BudgetCache>(CACHE_KEY)
  const fresh = new Map<string, CachedReading>()
  if (cached && !opts.refresh) {
    for (const r of cached.data.readings ?? []) {
      const age = now.getTime() - Date.parse(r.checkedAt)
      if (wanted.get(r.providerId) === r.keyEnv && age >= 0 && age <= BUDGET_TTL_MS) fresh.set(r.providerId, r)
    }
  }
  const toCheck = [...wanted].filter(([id]) => !fresh.has(id))
  if (toCheck.length > 0) {
    const results = await Promise.all(
      toCheck.map(([id, keyEnv]) => checkProvider(findBudgetProvider(id)!, keyEnv, env, opts.get, now)),
    )
    for (const r of results) fresh.set(r.providerId, r)
    await writeCache<BudgetCache>(CACHE_KEY, { readings: [...fresh.values()] })
  }

  // Read after the provider calls: an entry saved while they ran must not come back stale.
  const manual = await listManualBudgetEntries()
  const manualById = new Map(manual.map((e) => [e.id, e]))

  const rows: ProviderBudgetRow[] = []
  const knownProviders: ProviderBudgetsResponse['knownProviders'] = []
  for (const p of BUDGET_PROVIDERS) {
    const entry = manualById.get(p.id) ?? null
    const usesProvider = firstSetEnv(p.envVars, env) != null
    const reading = fresh.get(p.id) ?? null
    if (!usesProvider && !entry && !reading) {
      knownProviders.push({ id: p.id, label: p.label, billingUrl: p.billingUrl })
      continue
    }
    let status: BudgetStatus
    let hint: string | null = null
    if (reading) status = reading.status
    else if (!p.api) status = 'manual'
    else if (p.api.adminKey) {
      status = 'admin_key_needed'
      hint = `set ${p.api.envVars.join(' or ')} to read it`
    } else {
      status = 'no_key'
      hint = `set ${p.api.envVars.join(' or ')}`
    }
    rows.push(
      buildRow({
        providerId: p.id,
        label: p.label,
        billingUrl: p.billingUrl,
        hasApi: !!p.api,
        custom: false,
        status,
        keyEnvVars: p.api?.envVars ?? p.envVars,
        reading: reading?.reading ?? null,
        checkedAt: reading?.checkedAt ?? null,
        error: reading?.error ?? null,
        hint,
        manual: entry,
      }),
    )
  }
  for (const entry of manual) {
    if (findBudgetProvider(entry.id)) continue
    rows.push(
      buildRow({
        providerId: entry.id,
        label: entry.label?.trim() || entry.id,
        billingUrl: entry.billingUrl ?? null,
        hasApi: false,
        custom: true,
        status: 'manual',
        keyEnvVars: [],
        reading: null,
        checkedAt: null,
        error: null,
        hint: null,
        manual: entry,
      }),
    )
  }
  rows.sort((a, b) => a.label.localeCompare(b.label))

  const checkedTimes = [...fresh.values()].map((r) => r.checkedAt).sort()
  return {
    localOnly: false,
    rows,
    totals: totalsByCurrency(rows),
    checkedAt: checkedTimes[0] ?? null,
    ttlMinutes,
    knownProviders,
  }
}

function buildRow(
  base: Omit<ProviderBudgetRow, 'effective' | 'lowThreshold' | 'low'>,
): ProviderBudgetRow {
  const effective = effectiveBalance(base.reading, base.status, base.manual)
  const lowThreshold = resolveLowThreshold(base.manual, effective)
  const low = effective != null && lowThreshold != null && effective.amount < lowThreshold
  return { ...base, effective, lowThreshold, low }
}
