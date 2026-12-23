/**
 * Provider budgets: prepaid balances and spend of API providers (OpenRouter, DeepSeek, ...),
 * read from their APIs where one exists and typed in by hand where not.
 * Pure types and logic, shared with the browser.
 */

/** One reading from a provider's API. Money in `currency` (ISO code) or a provider unit ("credits"). */
export interface BudgetReading {
  /** ISO 4217 code ("USD", "CNY") for money; anything else ("credits") is a provider-specific unit. */
  currency: string
  /** What is left (prepaid balance, plan credits left). */
  balance: number | null
  /** What was spent (in the period, or in total). */
  used: number | null
  /** A cap or the total bought. */
  limit: number | null
  /** Plain words for what the numbers mean, e.g. "Prepaid balance" or "Spent this month". */
  meaning: string
  /** End of the billing period the numbers belong to, when the API says. */
  periodEnd?: string | null
  /** Not every page of a cost report was read: `used` is a lower bound. */
  partial?: boolean
}

/**
 * - `ok`: the API answered and was parsed
 * - `manual`: no API; the number shown is the owner's own entry (or nothing yet)
 * - `no_key`: an API exists but no key is set in the server environment
 * - `admin_key_needed`: the provider's balance needs an admin/billing key that isn't set
 * - `error`: the check failed (never shown as ok)
 */
export type BudgetStatus = 'ok' | 'manual' | 'no_key' | 'admin_key_needed' | 'error'

export interface ManualBudgetEntry {
  /** Registry provider id, or a slug for a provider the owner added. */
  id: string
  /** Display name for providers the owner added (registry providers keep their own label). */
  label?: string | null
  billingUrl?: string | null
  /** Balance typed in by the owner; null keeps only label / threshold / note. */
  amount: number | null
  currency: string
  note?: string | null
  /** Highlight the row when the balance falls below this (in the balance's currency). */
  lowThreshold?: number | null
  /** When `amount` was entered (ISO). */
  enteredAt: string
}

export interface ProviderBudgetRow {
  providerId: string
  label: string
  billingUrl: string | null
  /** True when RepoDeck can read this provider's API (with the right key). */
  hasApi: boolean
  /** A provider the owner added by hand (not in the registry). */
  custom: boolean
  status: BudgetStatus
  /** Names (never values) of the environment variables that would provide the key. */
  keyEnvVars: string[]
  reading: BudgetReading | null
  checkedAt: string | null
  /** Scrubbed error text (no key values). */
  error: string | null
  /** Short hint for the owner, e.g. "set OPENAI_ADMIN_KEY". */
  hint: string | null
  manual: ManualBudgetEntry | null
  /** The balance used for totals and the low-balance highlight: API balance when known, else manual. */
  effective: { amount: number; currency: string; source: 'api' | 'manual' } | null
  lowThreshold: number | null
  low: boolean
}

export interface BudgetTotal {
  currency: string
  amount: number
  providers: number
}

export interface ProviderBudgetsResponse {
  /** Server mirror: no keys there, budgets are local-only. */
  localOnly: boolean
  rows: ProviderBudgetRow[]
  totals: BudgetTotal[]
  /** When the API readings were taken (oldest cached reading). */
  checkedAt: string | null
  /** Cache lifetime of API readings in minutes. */
  ttlMinutes: number
  /** Registry providers not shown (no key, no entry), so the owner can add one by hand. */
  knownProviders: Array<{ id: string; label: string; billingUrl: string | null }>
}

export const DEFAULT_LOW_THRESHOLD = 2

/** ISO 4217 codes are summable; provider units ("credits") are not. */
export function isMoneyCurrency(currency: string): boolean {
  return /^[A-Z]{3}$/.test(currency)
}

export function effectiveBalance(
  reading: BudgetReading | null,
  status: BudgetStatus,
  manual: ManualBudgetEntry | null,
): ProviderBudgetRow['effective'] {
  if (status === 'ok' && reading && reading.balance != null && Number.isFinite(reading.balance)) {
    return { amount: reading.balance, currency: reading.currency, source: 'api' }
  }
  if (manual && manual.amount != null && Number.isFinite(manual.amount)) {
    return { amount: manual.amount, currency: manual.currency, source: 'manual' }
  }
  return null
}

/** Default threshold: $2 (owner, 2026-12-15) for money, none for provider units. */
export function resolveLowThreshold(
  manual: ManualBudgetEntry | null,
  effective: ProviderBudgetRow['effective'],
): number | null {
  if (manual?.lowThreshold != null) return manual.lowThreshold
  if (effective && isMoneyCurrency(effective.currency)) return DEFAULT_LOW_THRESHOLD
  return null
}

/** Sums effective balances per currency; provider units are left out (no invented rates). */
export function totalsByCurrency(rows: Array<Pick<ProviderBudgetRow, 'effective'>>): BudgetTotal[] {
  const map = new Map<string, BudgetTotal>()
  for (const row of rows) {
    const eff = row.effective
    if (!eff || !isMoneyCurrency(eff.currency)) continue
    const total = map.get(eff.currency) ?? { currency: eff.currency, amount: 0, providers: 0 }
    total.amount += eff.amount
    total.providers += 1
    map.set(eff.currency, total)
  }
  return [...map.values()]
    .map((t) => ({ ...t, amount: Math.round(t.amount * 100) / 100 }))
    .sort((a, b) => b.providers - a.providers || a.currency.localeCompare(b.currency))
}

export function formatBudgetAmount(amount: number | null | undefined, currency: string): string {
  if (amount == null || !Number.isFinite(amount)) return '—'
  if (isMoneyCurrency(currency)) {
    try {
      return new Intl.NumberFormat('en-US', {
        style: 'currency',
        currency,
        maximumFractionDigits: 2,
      }).format(amount)
    } catch {
      return `${amount.toFixed(2)} ${currency}`
    }
  }
  return `${new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }).format(amount)} ${currency}`
}

/** Slug for a provider the owner adds by name. */
export function budgetSlug(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
}

/**
 * Reads an amount typed by the owner: "1500", "1,500", "1,250.50", "12,5" (decimal comma),
 * "1.250,50", optional currency sign or code around it. Empty is `null`. Anything else,
 * or an ambiguous mix, is an error rather than a silent guess.
 */
export function parseAmountInput(text: string): { ok: true; value: number | null } | { ok: false } {
  let t = text
    .trim()
    .replace(/^[$€£¥]|[$€£¥]$/g, '')
    .replace(/^[A-Za-z]{3}\s+|\s+[A-Za-z]{3}$/g, '')
  t = t.replace(/[\s\u00a0']/g, '')
  if (t === '') return { ok: true, value: null }
  let normalized: string
  if (/^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(t)) normalized = t.replace(/,/g, '') // 1,500 / 1,250.50
  else if (/^-?\d{1,3}(\.\d{3})+,\d+$/.test(t)) normalized = t.replace(/\./g, '').replace(',', '.') // 1.250,50
  else if (/^-?\d+,\d{1,2}$/.test(t)) normalized = t.replace(',', '.') // 12,5 / 12,50
  else if (/^-?\d+(\.\d+)?$/.test(t)) normalized = t
  else return { ok: false }
  const value = Number(normalized)
  return Number.isFinite(value) ? { ok: true, value } : { ok: false }
}
