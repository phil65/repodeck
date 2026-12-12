import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import { collectOutdatedDepsSnapshot, runSolverDryRun } from '../server/deps'

export const getOutdatedDepsSnapshot = createServerFn({ method: 'GET' })
  .validator(
    z
      .object({
        force: z.boolean().optional(),
      })
      .optional(),
  )
  .handler(async ({ data }) => {
    return collectOutdatedDepsSnapshot({ force: data?.force ?? false })
  })

export const triggerSolverDryRun = createServerFn({ method: 'POST' })
  .validator(
    z.object({
      repoKey: z.string().min(1),
      ecosystem: z.enum(['pypi', 'crates', 'npm']),
    }),
  )
  .handler(async ({ data }) => {
    return runSolverDryRun(data)
  })
