import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import { collectWatchersSnapshot, executeDeclaredTask } from '../server/watchers'

export const getWatchersSnapshot = createServerFn({ method: 'GET' })
  .validator(
    z
      .object({
        force: z.boolean().optional(),
      })
      .optional(),
  )
  .handler(async ({ data }) => {
    return collectWatchersSnapshot({ force: data?.force ?? false })
  })

export const runRepoTask = createServerFn({ method: 'POST' })
  .validator(
    z.object({
      repoKey: z.string().min(1),
      taskId: z.string().min(1),
    }),
  )
  .handler(async ({ data }) => {
    return executeDeclaredTask(data)
  })
