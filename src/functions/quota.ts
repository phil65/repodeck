import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import type {
  QuotaOverviewResponse,
  QuotaPolicyConfig,
  WorkQueueItem,
  WorkQueueResponse,
} from '../lib/quota-types'
import {
  getQuotaOverview,
  recordLiveRunnerQuota,
  saveQuotaPolicy,
} from '../server/quota'
import {
  enqueueWorkItem,
  getWorkQueueOverview,
  removeWorkQueueItem,
  updateWorkQueueItem,
} from '../server/queue'

const quotaMeterSchema = z.object({
  meterId: z.string(),
  label: z.string().nullable().optional(),
  usedPercent: z.number().nullable().optional(),
  used: z.number().nullable().optional(),
  limit: z.number().nullable().optional(),
  remaining: z.number().nullable().optional(),
  unit: z.string().nullable().optional(),
  window: z.string().nullable().optional(),
  resetsAt: z.string().nullable().optional(),
  status: z.string().nullable().optional(),
})

const quotaPoolSchema = z.object({
  poolId: z.string(),
  label: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  state: z.string().nullable().optional(),
  meters: z.array(quotaMeterSchema),
})

export const getQuotaOverviewFn = createServerFn({ method: 'GET' })
  .validator(z.object({ refresh: z.boolean().optional() }).optional())
  .handler(async ({ data }): Promise<QuotaOverviewResponse> => {
    return getQuotaOverview({ refresh: Boolean(data?.refresh) })
  })

export const refreshQuotasFn = createServerFn({ method: 'POST' }).handler(
  async (): Promise<QuotaOverviewResponse> => {
    return getQuotaOverview({ refresh: true })
  },
)

export const recordLiveQuotaFn = createServerFn({ method: 'POST' })
  .validator(
    z.object({
      runnerId: z.string().min(1),
      pools: z.array(quotaPoolSchema),
      agentName: z.string().nullable().optional(),
      agentVersion: z.string().nullable().optional(),
    }),
  )
  .handler(async ({ data }) => {
    return recordLiveRunnerQuota(data.runnerId, data.pools, {
      name: data.agentName,
      version: data.agentVersion,
    })
  })

export const saveQuotaPolicyFn = createServerFn({ method: 'POST' })
  .validator(
    z.object({
      quotaSource: z.enum(['acp', 't3']).optional(),
      autoDispatch: z.boolean().optional(),
      mode: z.enum(['pacing', 'end-of-window']).optional(),
      targetWeeklyPct: z.number().min(10).max(100).optional(),
      shortWindowCeilingPct: z.number().min(10).max(95).optional(),
      endWindowHours: z.number().min(1).max(168).optional(),
      minSurplusPct: z.number().min(1).max(80).optional(),
      maxRecommendedBatch: z.number().int().min(1).max(10).optional(),
      pollIntervalMinutes: z.number().int().min(5).max(240).optional(),
    }),
  )
  .handler(async ({ data }): Promise<QuotaPolicyConfig> => {
    return saveQuotaPolicy(data)
  })

export const getWorkQueueFn = createServerFn({ method: 'GET' }).handler(
  async (): Promise<WorkQueueResponse> => {
    return getWorkQueueOverview()
  },
)

export const enqueueWorkItemFn = createServerFn({ method: 'POST' })
  .validator(
    z.object({
      source: z.enum(['manual', 'watcher', 'deps', 'manifest-task']),
      repoKey: z.string().min(1),
      repoFullName: z.string().nullable().optional(),
      localPath: z.string().nullable().optional(),
      title: z.string().min(1),
      prompt: z.string().min(1),
      priority: z.enum(['high', 'normal', 'low']).optional(),
      preferredRunnerId: z.string().nullable().optional(),
      watcherId: z.string().nullable().optional(),
      taskId: z.string().nullable().optional(),
      dedupeKey: z.string().nullable().optional(),
    }),
  )
  .handler(async ({ data }) => {
    return enqueueWorkItem(data)
  })

export const updateWorkQueueItemFn = createServerFn({ method: 'POST' })
  .validator(
    z.object({
      id: z.string().min(1),
      patch: z.object({
        title: z.string().min(1).optional(),
        prompt: z.string().min(1).optional(),
        priority: z.enum(['high', 'normal', 'low']).optional(),
        status: z.enum(['queued', 'dispatched', 'done', 'skipped']).optional(),
        preferredRunnerId: z.string().nullable().optional(),
        lastRunId: z.string().nullable().optional(),
      }),
    }),
  )
  .handler(async ({ data }): Promise<WorkQueueItem | null> => {
    return updateWorkQueueItem(data.id, data.patch)
  })

export const removeWorkQueueItemFn = createServerFn({ method: 'POST' })
  .validator(z.object({ id: z.string().min(1) }))
  .handler(async ({ data }): Promise<{ ok: boolean }> => {
    const ok = await removeWorkQueueItem(data.id)
    return { ok }
  })

export const markQueueItemStatusFn = createServerFn({ method: 'POST' })
  .validator(
    z.object({
      id: z.string().min(1),
      status: z.enum(['queued', 'dispatched', 'done', 'skipped']),
      lastRunId: z.string().nullable().optional(),
    }),
  )
  .handler(async ({ data }): Promise<WorkQueueItem | null> => {
    return updateWorkQueueItem(data.id, {
      status: data.status,
      ...(data.lastRunId !== undefined ? { lastRunId: data.lastRunId } : {}),
    })
  })
