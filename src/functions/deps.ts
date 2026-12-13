import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import {
  collectOutdatedDepsSnapshot,
  runDepUpdate,
  runSolverDryRun,
} from '../server/deps'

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

export const triggerDepUpdate = createServerFn({ method: 'POST' })
  .validator(
    z.object({
      repoKey: z.string().min(1),
      ecosystem: z.enum(['pypi', 'crates', 'npm']),
      mode: z.enum(['in-range', 'latest']).optional(),
      packageName: z.string().min(1).optional(),
      targetVersion: z.string().min(1).optional(),
      group: z.enum(['runtime', 'dev', 'optional', 'peer', 'build']).optional(),
      depGroupName: z.string().min(1).optional(),
    }),
  )
  .handler(async ({ data }) => {
    const result = await runDepUpdate(data)
    const snapshot = result.ok
      ? await collectOutdatedDepsSnapshot({ refreshLockfiles: true })
      : null
    return { result, snapshot }
  })
