import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import type { ManualBudgetEntry, ProviderBudgetsResponse } from '../lib/budget-types'
import {
  getProviderBudgets,
  removeManualBudgetEntry,
  saveManualBudgetEntry,
} from '../server/budgets'
import { isServerMirrorMode } from '../server/workspaces'

function localOnly() {
  if (isServerMirrorMode()) throw new Error('Provider budgets live on a local RepoDeck only')
}

/**
 * Reads are allowed on a mirror (the answer says `localOnly`); writes are not. GET never
 * refreshes (cached readings, or a first read of a provider not cached yet): only the POST
 * below calls every provider again.
 */
export const getProviderBudgetsFn = createServerFn({ method: 'GET' }).handler(
  async (): Promise<ProviderBudgetsResponse> => {
    return getProviderBudgets({ refresh: false })
  },
)

/** POST: it calls every provider's API, so no plain link may trigger it. */
export const refreshProviderBudgetsFn = createServerFn({ method: 'POST' }).handler(
  async (): Promise<ProviderBudgetsResponse> => {
    return getProviderBudgets({ refresh: true })
  },
)

export const saveBudgetEntryFn = createServerFn({ method: 'POST' })
  .validator(
    z.object({
      id: z.string().max(60).nullable().optional(),
      label: z.string().max(80).nullable().optional(),
      billingUrl: z.string().max(500).nullable().optional(),
      amount: z.number().finite().nullable(),
      currency: z.string().min(1).max(12),
      note: z.string().max(300).nullable().optional(),
      lowThreshold: z.number().finite().min(0).nullable().optional(),
    }),
  )
  .handler(async ({ data }): Promise<ManualBudgetEntry> => {
    localOnly()
    return saveManualBudgetEntry(data)
  })

export const removeBudgetEntryFn = createServerFn({ method: 'POST' })
  .validator(z.object({ id: z.string().min(1).max(60) }))
  .handler(async ({ data }): Promise<{ ok: boolean }> => {
    localOnly()
    return { ok: await removeManualBudgetEntry(data.id) }
  })
