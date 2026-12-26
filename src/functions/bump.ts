import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import { BUMP_TARGETS, bumpItemSchema } from '../lib/bump'
import { continueBump, discardBump, listBumpJobs, readBumpDiff, startBumps, stopBump } from '../server/bump'
import { collectBumpInfo } from '../server/bump-info'

const idSchema = z.object({ id: z.string().min(1) })

export const getBumpInfoFn = createServerFn({ method: 'POST' })
  .validator(z.object({ repoKeys: z.array(z.string().min(1)).max(500), fetch: z.boolean() }))
  .handler(async ({ data }) => collectBumpInfo(data))

export const listBumpJobsFn = createServerFn({ method: 'GET' }).handler(async () => listBumpJobs())

export const startBumpsFn = createServerFn({ method: 'POST' })
  .validator(z.object({ items: z.array(bumpItemSchema).min(1).max(100), target: z.enum(BUMP_TARGETS) }))
  .handler(async ({ data }) => startBumps(data))

export const continueBumpFn = createServerFn({ method: 'POST' })
  .validator(
    z.object({
      ...idSchema.shape,
      target: z.enum(BUMP_TARGETS),
      seenHead: bumpItemSchema.shape.seenHead,
      isConfirmed: z.boolean(),
    }),
  )
  .handler(async ({ data }) => continueBump(data))

export const stopBumpFn = createServerFn({ method: 'POST' })
  .validator(idSchema)
  .handler(async ({ data }) => stopBump(data.id))

export const discardBumpFn = createServerFn({ method: 'POST' })
  .validator(idSchema)
  .handler(async ({ data }) => discardBump(data.id))

export const getBumpDiffFn = createServerFn({ method: 'GET' })
  .validator(idSchema)
  .handler(async ({ data }) => readBumpDiff(data.id))
