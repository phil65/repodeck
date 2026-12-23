/**
 * Registry of API providers whose budget RepoDeck shows: one small entry per provider.
 *
 * An entry with `api` has a balance / credits / cost endpoint that was checked against the
 * provider's docs and with one live read-only GET; the parsers below are pure (tested with
 * sample responses). Entries without `api` are manual: the owner types the balance.
 */
import { budgetSlug, type BudgetReading } from '../lib/budget-types'

export class BudgetHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

/** GET returning parsed JSON; throws BudgetHttpError on a non-2xx answer. */
export type JsonGet = (url: string, headers: Record<string, string>) => Promise<unknown>

export interface BudgetApi {
  /** Environment variables for the key the budget call needs; the first one set wins. */
  envVars: string[]
  /** The call needs an admin / service key, not the inference key in `BudgetProvider.envVars`. */
  adminKey?: boolean
  /** Shown when the provider answers 401/403 (a key without the billing scope). */
  forbiddenHint?: string
  run: (key: string, get: JsonGet, now: Date) => Promise<BudgetReading>
}

export interface BudgetProvider {
  id: string
  label: string
  billingUrl: string
  /** Inference key names: one of them set means the owner uses this provider. */
  envVars: string[]
  api?: BudgetApi
}

// ---------------------------------------------------------------------------
// Parsing helpers

type Obj = Record<string, unknown>

function obj(value: unknown): Obj {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Obj) : {}
}

/** Number or numeric string (several providers send decimals as strings). */
export function num(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value)
    return Number.isFinite(n) ? n : null
  }
  return null
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null
}

function round(value: number | null): number | null {
  return value == null ? null : Math.round(value * 10_000) / 10_000
}

function unexpected(provider: string): Error {
  return new Error(`${provider}: unexpected response shape`)
}

/** First day of the current month, UTC. */
export function monthStart(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
}

// ---------------------------------------------------------------------------
// Parsers (pure)

/** OpenRouter `GET /api/v1/credits`: `{ data: { total_credits, total_usage } }`, USD. */
export function parseOpenRouterCredits(json: unknown): BudgetReading {
  const data = obj(obj(json).data)
  const total = num(data.total_credits)
  const used = num(data.total_usage)
  if (total == null || used == null) throw unexpected('OpenRouter')
  return {
    currency: 'USD',
    balance: round(total - used),
    used: round(used),
    limit: round(total),
    meaning: 'Credits left (bought minus used)',
  }
}

/** DeepSeek `GET /user/balance`: `{ is_available, balance_infos: [{ currency, total_balance, ... }] }`. */
export function parseDeepSeekBalance(json: unknown): BudgetReading {
  const infos = obj(json).balance_infos
  if (!Array.isArray(infos) || infos.length === 0) throw unexpected('DeepSeek')
  const pick = infos.map(obj).find((i) => i.currency === 'USD') ?? obj(infos[0])
  const currency = str(pick.currency)?.toUpperCase()
  const balance = num(pick.total_balance)
  if (!currency || balance == null) throw unexpected('DeepSeek')
  const others = infos.length > 1 ? ` (+${infos.length - 1} other currency)` : ''
  return {
    currency,
    balance,
    used: null,
    limit: null,
    meaning: `Balance, topped up + granted${others}`,
  }
}

/** Vercel AI Gateway `GET /v1/credits`: `{ balance, total_used }` as decimal strings, USD. */
export function parseVercelCredits(json: unknown): BudgetReading {
  const o = obj(json)
  const balance = num(o.balance)
  if (balance == null) throw unexpected('Vercel AI Gateway')
  return {
    currency: 'USD',
    balance,
    used: num(o.total_used),
    limit: null,
    meaning: 'AI Gateway credits left',
  }
}

/** Tavily `GET /usage`: account plan credits for the current month. */
export function parseTavilyUsage(json: unknown): BudgetReading {
  const account = obj(obj(json).account)
  const used = num(account.plan_usage)
  const limit = num(account.plan_limit)
  if (used == null || limit == null) throw unexpected('Tavily')
  const plan = str(account.current_plan)
  return {
    currency: 'credits',
    balance: limit - used,
    used,
    limit,
    meaning: `Plan credits left this month${plan ? ` (${plan})` : ''}`,
  }
}

/** Firecrawl `GET /v2/team/credit-usage`: `{ data: { remainingCredits, planCredits, billingPeriodEnd } }`. */
export function parseFirecrawlCredits(json: unknown): BudgetReading {
  const data = obj(obj(json).data)
  const remaining = num(data.remainingCredits)
  if (remaining == null) throw unexpected('Firecrawl')
  return {
    currency: 'credits',
    balance: remaining,
    used: null,
    limit: num(data.planCredits),
    meaning: 'Credits left this billing period',
    periodEnd: str(data.billingPeriodEnd),
  }
}

/** Black Forest Labs `GET /v1/credits`: `{ credits }`, 1 credit = $0.01. */
export function parseBflCredits(json: unknown): BudgetReading {
  const credits = num(obj(json).credits)
  if (credits == null) throw unexpected('Black Forest Labs')
  return {
    currency: 'USD',
    balance: round(credits / 100),
    used: null,
    limit: null,
    meaning: 'Prepaid credits (1 credit = $0.01)',
  }
}

/** Deepgram `GET /v1/projects/{id}/balances`: `{ balances: [{ balance_id, amount, units }] }`. */
export function parseDeepgramBalances(jsons: unknown[]): BudgetReading {
  if (jsons.length === 0) throw new Error('Deepgram: the key sees no project')
  const byUnit = new Map<string, number>()
  for (const json of jsons) {
    const balances = obj(json).balances
    if (!Array.isArray(balances)) throw unexpected('Deepgram')
    for (const b of balances.map(obj)) {
      const amount = num(b.amount)
      // A balance without an amount is a changed shape, not $0.
      if (amount == null) throw unexpected('Deepgram')
      const unit = (str(b.units) ?? 'usd').toLowerCase()
      byUnit.set(unit, (byUnit.get(unit) ?? 0) + amount)
    }
  }
  const usd = byUnit.get('usd')
  const [firstUnit, firstAmount] = byUnit.entries().next().value ?? ['usd', 0]
  const currency = usd != null || firstUnit === 'usd' ? 'USD' : firstUnit
  return {
    currency,
    balance: round(usd ?? firstAmount),
    used: null,
    limit: null,
    meaning: `Outstanding project balance${jsons.length > 1 ? ` (${jsons.length} projects)` : ''}`,
  }
}

/** fal `GET /v1/account/billing?expand=credits`: `{ credits: { current_balance, currency } }`. */
export function parseFalBilling(json: unknown): BudgetReading {
  const credits = obj(obj(json).credits)
  const balance = num(credits.current_balance)
  if (balance == null) throw new Error('fal: no credits in the billing answer')
  return {
    currency: (str(credits.currency) ?? 'USD').toUpperCase(),
    balance,
    used: null,
    limit: null,
    meaning: 'Credit balance',
  }
}

/** Requesty `GET /v1/manage/apikey/self`: this key's `monthly_spend` / `monthly_limit` (0 = none). */
export function parseRequestyKey(json: unknown): BudgetReading {
  const o = obj(json)
  const spend = num(o.monthly_spend)
  if (spend == null) throw unexpected('Requesty')
  const limit = num(o.monthly_limit)
  return {
    currency: 'USD',
    // A key cap is no account balance: don't count it as money left.
    balance: null,
    used: spend,
    limit: limit && limit > 0 ? limit : null,
    meaning: 'This key, spent this month (org balance: no API)',
  }
}

/** OpenAI `GET /v1/organization/costs`: buckets of `{ results: [{ amount: { value, currency } }] }`. */
export function parseOpenAICosts(pages: unknown[]): BudgetReading {
  let total = 0
  let currency = 'USD'
  for (const page of pages) {
    const data = obj(page).data
    if (!Array.isArray(data)) throw unexpected('OpenAI')
    for (const bucket of data.map(obj)) {
      const results = Array.isArray(bucket.results) ? bucket.results : []
      for (const r of results.map(obj)) {
        const amount = obj(r.amount)
        total += num(amount.value) ?? 0
        currency = str(amount.currency)?.toUpperCase() ?? currency
      }
    }
  }
  return {
    currency,
    balance: null,
    used: round(total),
    limit: null,
    meaning: 'Spent this month (organization)',
  }
}

/** Anthropic `GET /v1/organizations/cost_report`: amounts are cents as decimal strings. */
export function parseAnthropicCostReport(pages: unknown[]): BudgetReading {
  let cents = 0
  let currency = 'USD'
  for (const page of pages) {
    const data = obj(page).data
    if (!Array.isArray(data)) throw unexpected('Anthropic')
    for (const bucket of data.map(obj)) {
      const results = Array.isArray(bucket.results) ? bucket.results : []
      for (const r of results.map(obj)) {
        cents += num(r.amount) ?? 0
        currency = str(r.currency)?.toUpperCase() ?? currency
      }
    }
  }
  return {
    currency,
    balance: null,
    used: round(cents / 100),
    limit: null,
    meaning: 'Spent this month (organization)',
  }
}

/** Exa `GET /team-management/credits` (service key): `{ credits_usd }`. */
export function parseExaCredits(json: unknown): BudgetReading {
  const credits = num(obj(json).credits_usd)
  if (credits == null) throw unexpected('Exa')
  return { currency: 'USD', balance: credits, used: null, limit: null, meaning: 'Prepaid credits left' }
}

// ---------------------------------------------------------------------------
// Paging for the cost reports (a month has at most 31 daily buckets: one page, rarely two)

const MAX_COST_PAGES = 6

export interface CostPages {
  pages: unknown[]
  /** More pages were left unread: the sum is a lower bound. */
  truncated: boolean
}

export async function getPages(
  get: JsonGet,
  firstUrl: string,
  headers: Record<string, string>,
  nextUrl: (page: string) => string,
  maxPages = MAX_COST_PAGES,
): Promise<CostPages> {
  const pages: unknown[] = []
  let url: string | null = firstUrl
  while (url) {
    if (pages.length >= maxPages) return { pages, truncated: true }
    const page = await get(url, headers)
    pages.push(page)
    const next = obj(page)
    url = next.has_more === true && str(next.next_page) ? nextUrl(next.next_page as string) : null
  }
  return { pages, truncated: false }
}

function markPartial(reading: BudgetReading, truncated: boolean): BudgetReading {
  return truncated
    ? { ...reading, partial: true, meaning: `${reading.meaning}; at least: more pages than read` }
    : reading
}

// ---------------------------------------------------------------------------
// Registry

const bearer = (key: string) => ({ Authorization: `Bearer ${key}` })

export const BUDGET_PROVIDERS: BudgetProvider[] = [
  {
    id: 'openrouter',
    label: 'OpenRouter',
    billingUrl: 'https://openrouter.ai/settings/credits',
    envVars: ['OPENROUTER_API_KEY'],
    api: {
      envVars: ['OPENROUTER_API_KEY'],
      run: async (key, get) => parseOpenRouterCredits(await get('https://openrouter.ai/api/v1/credits', bearer(key))),
    },
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    billingUrl: 'https://platform.deepseek.com/top_up',
    envVars: ['DEEPSEEK_API_KEY'],
    api: {
      envVars: ['DEEPSEEK_API_KEY'],
      run: async (key, get) => parseDeepSeekBalance(await get('https://api.deepseek.com/user/balance', bearer(key))),
    },
  },
  {
    id: 'vercel-ai-gateway',
    label: 'Vercel AI Gateway',
    billingUrl: 'https://vercel.com/d?to=%2F%5Bteam%5D%2F%7E%2Fai-gateway',
    envVars: ['AI_GATEWAY_API_KEY'],
    api: {
      envVars: ['AI_GATEWAY_API_KEY'],
      run: async (key, get) => parseVercelCredits(await get('https://ai-gateway.vercel.sh/v1/credits', bearer(key))),
    },
  },
  {
    id: 'tavily',
    label: 'Tavily',
    billingUrl: 'https://app.tavily.com/home',
    envVars: ['TAVILY_API_KEY'],
    api: {
      envVars: ['TAVILY_API_KEY'],
      run: async (key, get) => parseTavilyUsage(await get('https://api.tavily.com/usage', bearer(key))),
    },
  },
  {
    id: 'firecrawl',
    label: 'Firecrawl',
    billingUrl: 'https://www.firecrawl.dev/app/usage',
    envVars: ['FIRECRAWL_API_KEY'],
    api: {
      envVars: ['FIRECRAWL_API_KEY'],
      run: async (key, get) =>
        parseFirecrawlCredits(await get('https://api.firecrawl.dev/v2/team/credit-usage', bearer(key))),
    },
  },
  {
    id: 'bfl',
    label: 'Black Forest Labs',
    billingUrl: 'https://dashboard.bfl.ai/',
    envVars: ['BFL_API_KEY'],
    api: {
      envVars: ['BFL_API_KEY'],
      run: async (key, get) => parseBflCredits(await get('https://api.bfl.ai/v1/credits', { 'x-key': key })),
    },
  },
  {
    id: 'deepgram',
    label: 'Deepgram',
    billingUrl: 'https://console.deepgram.com/',
    envVars: ['DEEPGRAM_API_KEY'],
    api: {
      envVars: ['DEEPGRAM_ADMIN_KEY', 'DEEPGRAM_API_KEY'],
      forbiddenHint: 'the key needs the billing:read scope (an Admin/Owner key): set DEEPGRAM_ADMIN_KEY',
      run: async (key, get) => {
        const headers = { Authorization: `Token ${key}` }
        const projects = obj(await get('https://api.deepgram.com/v1/projects', headers)).projects
        if (!Array.isArray(projects)) throw unexpected('Deepgram')
        const ids = projects.map((p) => str(obj(p).project_id)).filter((id): id is string => !!id)
        if (ids.length === 0) throw new Error('Deepgram: the key sees no project')
        const pages = await Promise.all(
          ids.map((id) => get(`https://api.deepgram.com/v1/projects/${encodeURIComponent(id)}/balances`, headers)),
        )
        return parseDeepgramBalances(pages)
      },
    },
  },
  {
    id: 'fal',
    label: 'fal',
    billingUrl: 'https://fal.ai/dashboard/billing',
    envVars: ['FAL_API_KEY', 'FAL_KEY'],
    api: {
      envVars: ['FAL_ADMIN_KEY', 'FAL_API_KEY', 'FAL_KEY'],
      forbiddenHint: 'the key needs the billing:usage:read scope (BILLING or READONLY preset): set FAL_ADMIN_KEY',
      run: async (key, get) =>
        parseFalBilling(
          await get('https://api.fal.ai/v1/account/billing?expand=credits', {
            Authorization: `Key ${key}`,
          }),
        ),
    },
  },
  {
    id: 'requesty',
    label: 'Requesty',
    billingUrl: 'https://app.requesty.ai/',
    envVars: ['REQUESTY_API_KEY'],
    api: {
      envVars: ['REQUESTY_API_KEY'],
      run: async (key, get) =>
        parseRequestyKey(await get('https://api-v2.requesty.ai/v1/manage/apikey/self', bearer(key))),
    },
  },
  {
    id: 'openai',
    label: 'OpenAI',
    billingUrl: 'https://platform.openai.com/settings/organization/billing/overview',
    envVars: ['OPENAI_API_KEY'],
    api: {
      envVars: ['OPENAI_ADMIN_KEY'],
      adminKey: true,
      run: async (key, get, now) => {
        const start = Math.floor(monthStart(now).getTime() / 1000)
        const base = `https://api.openai.com/v1/organization/costs?start_time=${start}&bucket_width=1d&limit=31`
        const { pages, truncated } = await getPages(
          get,
          base,
          bearer(key),
          (p) => `${base}&page=${encodeURIComponent(p)}`,
        )
        return markPartial(parseOpenAICosts(pages), truncated)
      },
    },
  },
  {
    id: 'anthropic',
    label: 'Anthropic',
    billingUrl: 'https://platform.claude.com/settings/billing',
    envVars: ['ANTHROPIC_API_KEY'],
    api: {
      envVars: ['ANTHROPIC_ADMIN_KEY'],
      adminKey: true,
      run: async (key, get, now) => {
        const start = encodeURIComponent(monthStart(now).toISOString())
        const base = `https://api.anthropic.com/v1/organizations/cost_report?starting_at=${start}&bucket_width=1d&limit=31`
        const headers = { 'x-api-key': key, 'anthropic-version': '2023-06-01' }
        const { pages, truncated } = await getPages(get, base, headers, (p) => `${base}&page=${encodeURIComponent(p)}`)
        return markPartial(parseAnthropicCostReport(pages), truncated)
      },
    },
  },
  {
    id: 'exa',
    label: 'Exa',
    billingUrl: 'https://dashboard.exa.ai/billing',
    envVars: ['EXA_API_KEY'],
    api: {
      envVars: ['EXA_SERVICE_KEY'],
      adminKey: true,
      run: async (key, get) =>
        parseExaCredits(await get('https://admin-api.exa.ai/team-management/credits', { 'x-api-key': key })),
    },
  },
  // Manual: no documented balance endpoint usable with an API key (December 2026).
  {
    id: 'mistral',
    label: 'Mistral',
    billingUrl: 'https://admin.mistral.ai/organization/billing',
    envVars: ['MISTRAL_API_KEY', 'CODESTRAL_API_KEY'],
  },
  { id: 'upstage', label: 'Upstage', billingUrl: 'https://console.upstage.ai/billing', envVars: ['UPSTAGE_API_KEY'] },
  { id: 'xai', label: 'xAI', billingUrl: 'https://console.x.ai/', envVars: ['XAI_API_KEY', 'X_AI_API_KEY'] },
  { id: 'groq', label: 'Groq', billingUrl: 'https://console.groq.com/settings/billing', envVars: ['GROQ_API_KEY'] },
  { id: 'cerebras', label: 'Cerebras', billingUrl: 'https://cloud.cerebras.ai/', envVars: ['CEREBRAS_API_KEY'] },
  {
    id: 'together',
    label: 'Together AI',
    billingUrl: 'https://api.together.ai/settings/billing',
    envVars: ['TOGETHER_API_KEY'],
  },
  { id: 'sambanova', label: 'SambaNova', billingUrl: 'https://cloud.sambanova.ai/', envVars: ['SAMBANOVA_API_KEY'] },
  { id: 'cohere', label: 'Cohere', billingUrl: 'https://dashboard.cohere.com/billing', envVars: ['COHERE_API_KEY'] },
  {
    id: 'gemini',
    label: 'Google AI Studio',
    billingUrl: 'https://aistudio.google.com/',
    envVars: ['GEMINI_API_KEY', 'GOOGLE_AI_API_KEY'],
  },
  {
    id: 'replicate',
    label: 'Replicate',
    billingUrl: 'https://replicate.com/account/billing',
    envVars: ['REPLICATE_API_TOKEN'],
  },
  {
    id: 'huggingface',
    label: 'Hugging Face',
    billingUrl: 'https://huggingface.co/settings/billing',
    envVars: ['HF_TOKEN'],
  },
  { id: 'jina', label: 'Jina AI', billingUrl: 'https://jina.ai/api-dashboard', envVars: ['JINA_API_KEY'] },
  {
    id: 'baseten',
    label: 'Baseten',
    billingUrl: 'https://app.baseten.co/settings/billing',
    envVars: ['BASETEN_API_KEY'],
  },
  { id: 'nscale', label: 'Nscale', billingUrl: 'https://console.nscale.com/', envVars: ['NSCALE_API_KEY'] },
  { id: 'portkey', label: 'Portkey', billingUrl: 'https://app.portkey.ai/', envVars: ['PORTKEY_API_KEY'] },
  { id: 'modal', label: 'Modal', billingUrl: 'https://modal.com/settings/usage', envVars: ['MODAL_API_KEY'] },
  { id: 'e2b', label: 'E2B', billingUrl: 'https://e2b.dev/dashboard', envVars: ['E2B_API_KEY'] },
]

export function findBudgetProvider(id: string): BudgetProvider | undefined {
  return BUDGET_PROVIDERS.find((p) => p.id === id)
}

/** A registry provider by id or display name ("bfl", "Black Forest Labs", "black-forest-labs"). */
export function findBudgetProviderByName(name: string): BudgetProvider | undefined {
  const slug = budgetSlug(name)
  if (!slug) return undefined
  return BUDGET_PROVIDERS.find((p) => p.id === slug || budgetSlug(p.label) === slug)
}

// ---------------------------------------------------------------------------
// Secret scrubbing: provider errors can echo the key

/** Token-looking text, replaced even when the exact key is unknown. */
const TOKEN_PATTERNS: Array<[RegExp, string]> = [
  // "Bearer x", "token: x", "key=x" (case-insensitive; the value must contain a digit)
  [/\b(bearer|token|key)(\s*[:=]\s*|\s+)(?=[A-Za-z._~+/=-]*\d)[A-Za-z0-9._~+/=-]{8,}/gi, '$1$2***'],
  // Prefixed keys: sk-..., tvly-..., fal_...
  [/\b(sk|rk|pk|sess|xai|gsk|fc|tvly|jina|csk|key|hf|r8|fal)[-_][A-Za-z0-9_-]{12,}/gi, '***'],
  // Query parameters
  [/([?&](?:api_?key|key|token)=)[^&\s"']+/gi, '$1***'],
  // UUIDs (BFL, Exa keys) and long hex (Deepgram keys)
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '***'],
  [/\b[0-9a-f]{32,}\b/gi, '***'],
  // Any long run of letters and digits mixed
  [/\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{32,}\b/g, '***'],
]

/** Shortest key fragment that counts as a leak when a provider cut its own echo of the key. */
const MIN_FRAGMENT = 10

/**
 * Removes every known secret value (also a leading or trailing fragment of one, for a body the
 * provider cut short) and anything that looks like a token, then caps the length. Scrubbing runs
 * on the whole text before the cut, so the cut can't split a key.
 */
export function scrubSecrets(text: string, secrets: Iterable<string | undefined>, maxLength = 240): string {
  let out = text
  for (const secret of secrets) {
    if (!secret || secret.length < 6) continue
    out = out.split(secret).join('***')
    for (let len = secret.length - 1; len >= MIN_FRAGMENT; len--) {
      const head = secret.slice(0, len)
      const tail = secret.slice(secret.length - len)
      if (out.includes(head)) out = out.split(head).join('***')
      if (out.includes(tail)) out = out.split(tail).join('***')
    }
  }
  for (const [pattern, replacement] of TOKEN_PATTERNS) out = out.replace(pattern, replacement)
  return out.length > maxLength ? `${out.slice(0, maxLength - 1)}…` : out
}

/** The provider's own message from an error body (`{ error: { message } }`, `{ message }`, `{ detail }`). */
export function errorMessageFromBody(body: string): string {
  try {
    const o = obj(JSON.parse(body))
    const err = o.error
    const fromError = typeof err === 'string' ? err : str(obj(err).message)
    const msg = fromError ?? str(o.message) ?? str(o.detail) ?? str(o.details)
    if (msg) return msg
  } catch {
    // not JSON
  }
  // Not cut here: scrubSecrets cuts after scrubbing.
  return body.replace(/\s+/g, ' ').trim()
}
