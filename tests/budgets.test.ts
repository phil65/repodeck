import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import {
  effectiveBalance,
  formatBudgetAmount,
  parseAmountInput,
  resolveLowThreshold,
  totalsByCurrency,
} from '../src/lib/budget-types'
import {
  BudgetHttpError,
  errorMessageFromBody,
  findBudgetProvider,
  findBudgetProviderByName,
  getPages,
  monthStart,
  parseAnthropicCostReport,
  parseBflCredits,
  parseDeepgramBalances,
  parseDeepSeekBalance,
  parseExaCredits,
  parseFalBilling,
  parseFirecrawlCredits,
  parseOpenAICosts,
  parseOpenRouterCredits,
  parseRequestyKey,
  parseTavilyUsage,
  parseVercelCredits,
  scrubSecrets,
  type JsonGet,
} from '../src/server/budget-providers'
import {
  checkProvider,
  getProviderBudgets,
  listManualBudgetEntries,
  removeManualBudgetEntry,
  saveManualBudgetEntry,
} from '../src/server/budgets'

const SECRET = 'sk-or-v1-0123456789abcdef0123456789abcdef'
const NOW = new Date('2026-12-15T10:00:00Z')

let tmp: string
const saved: Record<string, string | undefined> = {}

beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'repodeck-budgets-'))
  for (const k of ['REPODECK_CACHE_DIR', 'REPODECK_ROOT', 'REPODECK_MIRROR']) saved[k] = process.env[k]
  process.env.REPODECK_ROOT = tmp
  delete process.env.REPODECK_MIRROR
})

beforeEach(async () => {
  // A fresh cache dir per test: manual store and API cache start empty.
  process.env.REPODECK_CACHE_DIR = await fs.mkdtemp(path.join(tmp, 'cache-'))
})

afterAll(async () => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  await fs.rm(tmp, { recursive: true, force: true })
})

describe('parsers', () => {
  test('OpenRouter credits: bought minus used', () => {
    const r = parseOpenRouterCredits({ data: { total_credits: 150, total_usage: 53.28 } })
    expect(r).toMatchObject({ currency: 'USD', balance: 96.72, used: 53.28, limit: 150 })
  })

  test('DeepSeek prefers the USD entry, amounts are strings', () => {
    const r = parseDeepSeekBalance({
      is_available: true,
      balance_infos: [
        { currency: 'CNY', total_balance: '110.00', granted_balance: '10.00', topped_up_balance: '100.00' },
        { currency: 'USD', total_balance: '4.20', granted_balance: '0.00', topped_up_balance: '4.20' },
      ],
    })
    expect(r).toMatchObject({ currency: 'USD', balance: 4.2 })
    expect(r.meaning).toContain('other currency')
  })

  test('Vercel AI Gateway credits as decimal strings', () => {
    expect(parseVercelCredits({ balance: '95.50', total_used: '4.50' })).toMatchObject({
      currency: 'USD',
      balance: 95.5,
      used: 4.5,
    })
  })

  test('Tavily plan credits, paygo_limit null is fine', () => {
    const r = parseTavilyUsage({
      key: { usage: 0, limit: null },
      account: { current_plan: 'Researcher', plan_usage: 120, plan_limit: 1000, paygo_usage: 0, paygo_limit: null },
    })
    expect(r).toMatchObject({ currency: 'credits', balance: 880, used: 120, limit: 1000 })
    expect(r.meaning).toContain('Researcher')
  })

  test('Firecrawl v2 credit usage', () => {
    const r = parseFirecrawlCredits({
      success: true,
      data: {
        remainingCredits: 450,
        planCredits: 500,
        billingPeriodStart: '2026-12-01T00:00:00Z',
        billingPeriodEnd: '2027-01-01T00:00:00Z',
      },
    })
    expect(r).toMatchObject({ currency: 'credits', balance: 450, limit: 500, periodEnd: '2027-01-01T00:00:00Z' })
  })

  test('BFL credits are cents of a dollar', () => {
    expect(parseBflCredits({ credits: 1234 })).toMatchObject({ currency: 'USD', balance: 12.34 })
  })

  test('Deepgram sums balances over projects', () => {
    const r = parseDeepgramBalances([
      { balances: [{ balance_id: 'a', amount: 150.5, units: 'usd' }] },
      { balances: [{ balance_id: 'b', amount: 49.5, units: 'usd' }] },
    ])
    expect(r).toMatchObject({ currency: 'USD', balance: 200 })
  })

  test('Deepgram: no project or a balance without amount is an error, not $0', () => {
    expect(() => parseDeepgramBalances([])).toThrow('no project')
    expect(() => parseDeepgramBalances([{ balances: [{ balance_id: 'a', amt: 5, units: 'usd' }] }])).toThrow()
    expect(parseDeepgramBalances([{ balances: [] }]).balance).toBe(0)
  })

  test('cost report paging stops at a bound and says so', async () => {
    let n = 0
    const get: JsonGet = async () => ({ data: [], has_more: true, next_page: `p${++n}` })
    const res = await getPages(get, 'https://x/first', {}, (p) => `https://x/${p}`, 3)
    expect(res).toMatchObject({ truncated: true })
    expect(res.pages).toHaveLength(3)
    const done = await getPages(
      async () => ({ data: [], has_more: false }),
      'https://x',
      {},
      (p) => p,
    )
    expect(done).toMatchObject({ truncated: false })
  })

  test('fal billing credits; missing block is an error', () => {
    expect(parseFalBilling({ credits: { current_balance: '12.5', currency: 'usd' } })).toMatchObject({
      currency: 'USD',
      balance: 12.5,
    })
    expect(() => parseFalBilling({ username: 'x' })).toThrow()
  })

  test('Requesty key spend is no balance', () => {
    const r = parseRequestyKey({ id: 'x', monthly_spend: '3.5', monthly_limit: '0' })
    expect(r).toMatchObject({ balance: null, used: 3.5, limit: null })
    expect(parseRequestyKey({ monthly_spend: 1, monthly_limit: 20 }).limit).toBe(20)
  })

  test('OpenAI costs sum buckets (value may be a string)', () => {
    const r = parseOpenAICosts([
      {
        object: 'page',
        data: [
          { results: [{ amount: { value: 0.06, currency: 'usd' } }] },
          { results: [{ amount: { value: '1.94', currency: 'usd' } }, { amount: { value: 3 } }] },
          { results: [] },
        ],
        has_more: false,
      },
    ])
    expect(r).toMatchObject({ currency: 'USD', used: 5, balance: null })
  })

  test('Anthropic cost report amounts are cents', () => {
    const r = parseAnthropicCostReport([
      { data: [{ results: [{ amount: '123.45', currency: 'USD' }] }, { results: [{ amount: '76.55' }] }] },
    ])
    expect(r).toMatchObject({ currency: 'USD', used: 2 })
  })

  test('Exa credits', () => {
    expect(parseExaCredits({ credits_usd: 42 })).toMatchObject({ currency: 'USD', balance: 42 })
  })

  test('a shape change throws instead of reading as zero', () => {
    expect(() => parseOpenRouterCredits({ data: {} })).toThrow('unexpected response shape')
    expect(() => parseDeepSeekBalance({ balance_infos: [] })).toThrow()
  })

  test('monthStart is the first of the month in UTC', () => {
    expect(monthStart(NOW).toISOString()).toBe('2026-12-01T00:00:00.000Z')
  })
})

describe('secret scrubbing', () => {
  test('removes the key, bearer tokens and key-like strings', () => {
    const text = `Invalid key ${SECRET}; header was Bearer abcdefghijklmnop1234; url ?api_key=zzz123456789&x=1`
    const out = scrubSecrets(text, [SECRET])
    expect(out).not.toContain(SECRET)
    expect(out).not.toContain('abcdefghijklmnop1234')
    expect(out).not.toContain('zzz123456789')
    expect(out).toContain('Bearer ***')
  })

  test('catches key-shaped strings it was not told about', () => {
    expect(scrubSecrets('bad token tvly-dev-AbCdEf123456789', [])).not.toContain('AbCdEf123456789')
  })

  test('a key across the length cap of a plain-text body never survives, not even in part', async () => {
    const key = 'dg0123456789abcdef0123456789abcdef01234567'
    const body = `${'x'.repeat(175)} invalid credentials ${key} ${'y'.repeat(40)}`
    const get: JsonGet = async () => {
      throw new BudgetHttpError(401, `HTTP 401: ${errorMessageFromBody(body)}`)
    }
    const r = await checkProvider(
      findBudgetProvider('deepgram')!,
      'DEEPGRAM_API_KEY',
      { DEEPGRAM_API_KEY: key },
      get,
      NOW,
    )
    for (let i = 0; i + 8 <= key.length; i++) expect(r.error).not.toContain(key.slice(i, i + 8))
  })

  test('a fragment of a known key (provider cut its own echo) is removed', () => {
    const out = scrubSecrets(`bad key: ${SECRET.slice(0, 20)}`, [SECRET])
    expect(out).not.toContain(SECRET.slice(0, 12))
  })

  test('unknown hex / UUID keys and lowercase bearer are scrubbed', () => {
    const hex = '0123456789abcdef0123456789abcdef01234567'
    const uuid = '3f2504e0-4f89-11d3-9a0c-0305e82c3301'
    const out = scrubSecrets(`key ${hex} id ${uuid} header bearer abc123def456ghi`, [])
    expect(out).not.toContain(hex)
    expect(out).not.toContain(uuid)
    expect(out).not.toContain('abc123def456ghi')
    expect(scrubSecrets('Invalid API key provided', [])).toBe('Invalid API key provided')
  })

  test('caps the length', () => {
    expect(scrubSecrets('x'.repeat(1000), []).length).toBeLessThanOrEqual(240)
  })

  test('error bodies: provider message first', () => {
    expect(errorMessageFromBody('{"error":{"message":"nope","type":"auth"}}')).toBe('nope')
    expect(errorMessageFromBody('{"message":"bad"}')).toBe('bad')
    expect(errorMessageFromBody('<html>oops</html>')).toBe('<html>oops</html>')
  })

  test('checkProvider: a failing call never leaks the key, adds the scope hint', async () => {
    const env = { FAL_API_KEY: SECRET }
    const get: JsonGet = async () => {
      throw new BudgetHttpError(403, `HTTP 403: key ${SECRET} is not permitted`)
    }
    const r = await checkProvider(findBudgetProvider('fal')!, 'FAL_API_KEY', env, get, NOW)
    expect(r.status).toBe('error')
    expect(r.error).not.toContain(SECRET)
    expect(r.error).toContain('billing:usage:read')
    expect(JSON.stringify(r)).not.toContain(SECRET)
  })

  test('checkProvider: timeouts read as such', async () => {
    const get: JsonGet = async () => {
      throw new DOMException('The operation timed out.', 'TimeoutError')
    }
    const r = await checkProvider(findBudgetProvider('bfl')!, 'BFL_API_KEY', { BFL_API_KEY: SECRET }, get, NOW)
    expect(r).toMatchObject({ status: 'error', error: 'timed out after 10s' })
  })
})

describe('pure budget logic', () => {
  test('totals per currency, provider units left out', () => {
    const totals = totalsByCurrency([
      { effective: { amount: 10, currency: 'USD', source: 'api' } },
      { effective: { amount: 2.5, currency: 'USD', source: 'manual' } },
      { effective: { amount: 20, currency: 'EUR', source: 'manual' } },
      { effective: { amount: 500, currency: 'credits', source: 'api' } },
      { effective: null },
    ])
    expect(totals).toEqual([
      { currency: 'USD', amount: 12.5, providers: 2 },
      { currency: 'EUR', amount: 20, providers: 1 },
    ])
  })

  test('effective balance: API when ok with a balance, otherwise manual', () => {
    const manual = { id: 'x', amount: 7, currency: 'USD', enteredAt: NOW.toISOString() }
    const reading = { currency: 'USD', balance: 3, used: null, limit: null, meaning: '' }
    expect(effectiveBalance(reading, 'ok', manual)?.source).toBe('api')
    expect(effectiveBalance(reading, 'error', manual)?.source).toBe('manual')
    expect(effectiveBalance({ ...reading, balance: null }, 'ok', manual)?.amount).toBe(7)
  })

  test('low threshold: default for money, none for credits, own value wins', () => {
    expect(resolveLowThreshold(null, { amount: 1, currency: 'USD', source: 'api' })).toBe(2)
    expect(resolveLowThreshold(null, { amount: 1, currency: 'credits', source: 'api' })).toBeNull()
    const manual = { id: 'x', amount: null, currency: 'USD', lowThreshold: 50, enteredAt: '' }
    expect(resolveLowThreshold(manual, null)).toBe(50)
  })

  test('amount input: thousands separators, decimal comma, ambiguous input rejected', () => {
    expect(parseAmountInput('')).toEqual({ ok: true, value: null })
    expect(parseAmountInput('1500')).toEqual({ ok: true, value: 1500 })
    expect(parseAmountInput('1,500')).toEqual({ ok: true, value: 1500 })
    expect(parseAmountInput('1,250.50')).toEqual({ ok: true, value: 1250.5 })
    expect(parseAmountInput('1.250,50')).toEqual({ ok: true, value: 1250.5 })
    expect(parseAmountInput('12,5')).toEqual({ ok: true, value: 12.5 })
    expect(parseAmountInput('$10')).toEqual({ ok: true, value: 10 })
    expect(parseAmountInput('20 EUR')).toEqual({ ok: true, value: 20 })
    expect(parseAmountInput('1,5,0')).toEqual({ ok: false })
    expect(parseAmountInput('ten')).toEqual({ ok: false })
  })

  test('formatting', () => {
    expect(formatBudgetAmount(12.345, 'USD')).toBe('$12.35')
    expect(formatBudgetAmount(1500, 'credits')).toBe('1,500 credits')
    expect(formatBudgetAmount(null, 'USD')).toBe('—')
  })
})

describe('manual entries', () => {
  test('save, edit keeps the age unless the amount changes, remove', async () => {
    const first = await saveManualBudgetEntry({ id: 'mistral', amount: 20, currency: 'eur' }, NOW)
    expect(first).toMatchObject({ id: 'mistral', currency: 'EUR', label: null, enteredAt: NOW.toISOString() })

    const later = new Date(NOW.getTime() + 86_400_000)
    const noteOnly = await saveManualBudgetEntry(
      { id: 'mistral', amount: 20, currency: 'EUR', note: 'prepaid', lowThreshold: 3 },
      later,
    )
    expect(noteOnly.enteredAt).toBe(NOW.toISOString())
    const newAmount = await saveManualBudgetEntry({ id: 'mistral', amount: 15, currency: 'EUR' }, later)
    expect(newAmount.enteredAt).toBe(later.toISOString())

    const custom = await saveManualBudgetEntry(
      { label: 'Some New Cloud', billingUrl: 'https://example.com/billing', amount: 9, currency: 'USD' },
      NOW,
    )
    expect(custom.id).toBe('some-new-cloud')
    expect((await listManualBudgetEntries()).map((e) => e.id)).toEqual(['mistral', 'some-new-cloud'])

    expect(await removeManualBudgetEntry('mistral')).toBe(true)
    expect(await removeManualBudgetEntry('mistral')).toBe(false)
  })

  test('a registry provider typed by its display name edits that provider, no duplicate row', async () => {
    expect(findBudgetProviderByName('Black Forest Labs')?.id).toBe('bfl')
    expect(findBudgetProviderByName('google ai studio')?.id).toBe('gemini')
    expect(findBudgetProviderByName('bfl')?.id).toBe('bfl')
    const entry = await saveManualBudgetEntry({ label: 'Black Forest Labs', amount: 10, currency: 'USD' }, NOW)
    expect(entry).toMatchObject({ id: 'bfl', label: null })
    expect((await listManualBudgetEntries()).map((e) => e.id)).toEqual(['bfl'])
  })

  test('rejects a non-http billing link and a nameless provider', async () => {
    await expect(
      saveManualBudgetEntry({ label: 'X', billingUrl: 'javascript:alert(1)', amount: 1, currency: 'USD' }),
    ).rejects.toThrow('http')
    await expect(saveManualBudgetEntry({ id: 'not-in-registry', amount: 1, currency: 'USD' })).rejects.toThrow()
  })
})

describe('overview', () => {
  const env = {
    OPENROUTER_API_KEY: SECRET,
    DEEPSEEK_API_KEY: 'sk-deepseek-abcdefghijklmnop',
    OPENAI_API_KEY: 'sk-proj-abcdefghijklmnop',
    MISTRAL_API_KEY: 'mistral-abcdefghijklmnop',
  }

  function fakeGet(calls: string[]): JsonGet {
    return async (url) => {
      calls.push(url)
      if (url.includes('openrouter.ai')) return { data: { total_credits: 10, total_usage: 8.5 } }
      if (url.includes('deepseek'))
        throw new BudgetHttpError(401, `HTTP 401: Authentication Fails (${env.DEEPSEEK_API_KEY})`)
      throw new Error(`unexpected ${url}`)
    }
  }

  test('statuses, totals, low balance, cache, no key values', async () => {
    await saveManualBudgetEntry({ id: 'mistral', amount: 20, currency: 'EUR' }, NOW)
    await saveManualBudgetEntry({ id: 'deepseek', amount: 12, currency: 'USD' }, NOW)
    await saveManualBudgetEntry({ label: 'Local GPU Cloud', amount: 50, currency: 'USD' }, NOW)

    const calls: string[] = []
    const res = await getProviderBudgets({ env, get: fakeGet(calls), now: NOW })
    expect(calls).toHaveLength(2)
    const byId = Object.fromEntries(res.rows.map((r) => [r.providerId, r]))

    expect(byId.openrouter).toMatchObject({ status: 'ok', low: true, lowThreshold: 2 })
    expect(byId.openrouter!.effective).toEqual({ amount: 1.5, currency: 'USD', source: 'api' })
    expect(byId.deepseek!.status).toBe('error')
    expect(byId.deepseek!.effective?.source).toBe('manual')
    expect(byId.openai).toMatchObject({ status: 'admin_key_needed', keyEnvVars: ['OPENAI_ADMIN_KEY'] })
    expect(byId.mistral).toMatchObject({ status: 'manual', hasApi: false })
    expect(byId['local-gpu-cloud']).toMatchObject({ status: 'manual', custom: true, label: 'Local GPU Cloud' })
    expect(byId.anthropic).toBeUndefined()
    expect(res.knownProviders.some((p) => p.id === 'anthropic')).toBe(true)
    expect(res.totals).toEqual([
      { currency: 'USD', amount: 63.5, providers: 3 },
      { currency: 'EUR', amount: 20, providers: 1 },
    ])

    const json = JSON.stringify(res)
    for (const value of Object.values(env)) expect(json).not.toContain(value)

    // Cached: no second round of calls, until refresh
    await getProviderBudgets({ env, get: fakeGet(calls), now: NOW })
    expect(calls).toHaveLength(2)
    await getProviderBudgets({ env, get: fakeGet(calls), now: NOW, refresh: true })
    expect(calls).toHaveLength(4)
  })

  test('a newly set key is read even while the cache is fresh', async () => {
    const calls: string[] = []
    await getProviderBudgets({ env: { OPENROUTER_API_KEY: SECRET }, get: fakeGet(calls), now: NOW })
    expect(calls).toHaveLength(1)
    await getProviderBudgets({ env, get: fakeGet(calls), now: NOW })
    expect(calls).toHaveLength(2)
    expect(calls[1]).toContain('deepseek')
  })

  test('cache freshness is per reading: a new key does not extend older readings', async () => {
    const calls: string[] = []
    await getProviderBudgets({ env: { OPENROUTER_API_KEY: SECRET }, get: fakeGet(calls), now: NOW })
    const at25 = new Date(NOW.getTime() + 25 * 60_000)
    await getProviderBudgets({ env, get: fakeGet(calls), now: at25 })
    expect(calls).toHaveLength(2) // only DeepSeek was new
    const at50 = new Date(NOW.getTime() + 50 * 60_000)
    await getProviderBudgets({ env, get: fakeGet(calls), now: at50 })
    expect(calls.slice(2)).toEqual([expect.stringContaining('openrouter.ai')])
  })

  test('an entry saved while the providers are read is in the answer', async () => {
    const get: JsonGet = async (url, headers) => {
      await saveManualBudgetEntry({ id: 'mistral', amount: 15, currency: 'EUR' }, NOW)
      return fakeGet([])(url, headers)
    }
    const res = await getProviderBudgets({ env: { OPENROUTER_API_KEY: SECRET }, get, now: NOW })
    expect(res.rows.find((r) => r.providerId === 'mistral')?.manual?.amount).toBe(15)
  })

  test('server mirror: local only, no calls', async () => {
    process.env.REPODECK_MIRROR = '1'
    try {
      const calls: string[] = []
      const res = await getProviderBudgets({ env, get: fakeGet(calls), now: NOW })
      expect(res).toMatchObject({ localOnly: true, rows: [] })
      expect(calls).toHaveLength(0)
    } finally {
      delete process.env.REPODECK_MIRROR
    }
  })
})
