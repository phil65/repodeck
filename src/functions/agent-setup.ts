import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import { readAgentSetupFile } from '../server/agent-setup'

export const getAgentSetupFile = createServerFn({ method: 'GET' })
  .validator(z.object({ repoKey: z.string().min(1), path: z.string().min(1) }))
  .handler(async ({ data }) => readAgentSetupFile(data.repoKey, data.path))
