import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import {
  getEvalEditorData,
  getEvalJobStatus,
  getEvalServerTexts,
  listEvalRepos,
  probeEvalAgentOptions,
  saveEvalExperiment,
  saveEvalOverrides,
  startEvalJob,
  stopEvalJob,
} from '../server/eval-editor'
import {
  getEvalExperimentResults,
  getEvalOverview,
  getEvalRunDetail,
  listEvalExperiments,
} from '../server/eval-results'
import { getSyncedOverview, getSyncedResults, getSyncedRunDetail, listSyncedExperiments } from '../server/eval-synced'
import { isServerMirrorMode } from '../server/workspaces'

const experimentInput = z.object({ repoKey: z.string().min(1), file: z.string().min(1) })

/*
 * Reading results works in both modes: a local RepoDeck reads the repos' `evals/`, a server
 * (`REPODECK_MIRROR=1`) the read-only copy `eval sync` sent (`server/eval-synced.ts`). Editing,
 * running and judging stay local.
 */

export const listEvalExperimentsFn = createServerFn({ method: 'GET' }).handler(() =>
  isServerMirrorMode() ? listSyncedExperiments() : listEvalExperiments(),
)

export const getEvalOverviewFn = createServerFn({ method: 'GET' }).handler(() =>
  isServerMirrorMode() ? getSyncedOverview() : getEvalOverview(),
)

export const getEvalExperimentResultsFn = createServerFn({ method: 'GET' })
  .validator(experimentInput)
  .handler(({ data }) =>
    isServerMirrorMode()
      ? getSyncedResults(data.repoKey, data.file)
      : getEvalExperimentResults(data.repoKey, data.file),
  )

export const getEvalRunDetailFn = createServerFn({ method: 'GET' })
  .validator(
    experimentInput.extend({
      taskId: z.string().min(1),
      serverId: z.string().min(1),
      variantId: z.string().min(1),
      repeat: z.number().int().positive(),
    }),
  )
  .handler(({ data }) =>
    isServerMirrorMode()
      ? getSyncedRunDetail(data.repoKey, data.file, data)
      : getEvalRunDetail(data.repoKey, data.file, data),
  )

const jobInput = z.object({ repoKey: z.string().min(1), file: z.string().min(1) })

function localOnly() {
  if (isServerMirrorMode()) throw new Error('Evals run on a local RepoDeck only')
}

export const getEvalEditorDataFn = createServerFn({ method: 'GET' })
  .validator(z.object({ repoKey: z.string().min(1), file: z.string().min(1).nullable() }))
  .handler(({ data }) => {
    localOnly()
    return getEvalEditorData(data.repoKey, data.file)
  })

export const saveEvalExperimentFn = createServerFn({ method: 'POST' })
  .validator(
    z.object({
      repoKey: z.string().min(1),
      previousFile: z.string().min(1).nullable(),
      experiment: z.record(z.string(), z.unknown()),
    }),
  )
  .handler(({ data }) => {
    localOnly()
    return saveEvalExperiment(data.repoKey, data.experiment, data.previousFile)
  })

export const startEvalJobFn = createServerFn({ method: 'POST' })
  .validator(jobInput.extend({ command: z.enum(['run', 'judge']).default('run') }))
  .handler(({ data }) => {
    localOnly()
    return startEvalJob(data.repoKey, data.file, data.command)
  })

export const stopEvalJobFn = createServerFn({ method: 'POST' })
  .validator(jobInput)
  .handler(({ data }) => {
    localOnly()
    return stopEvalJob(data.repoKey, data.file)
  })

export const getEvalJobStatusFn = createServerFn({ method: 'GET' })
  .validator(jobInput)
  .handler(({ data }) => {
    localOnly()
    return getEvalJobStatus(data.repoKey, data.file)
  })

const serverInput = jobInput.extend({ serverId: z.string().min(1) })

/** POST: it starts the server, so no plain link may trigger it. */
export const getEvalServerTextsFn = createServerFn({ method: 'POST' })
  .validator(serverInput)
  .handler(({ data }) => {
    localOnly()
    return getEvalServerTexts(data.repoKey, data.file, data.serverId)
  })

export const saveEvalOverridesFn = createServerFn({ method: 'POST' })
  .validator(serverInput.extend({ overrides: z.record(z.string(), z.unknown()) }))
  .handler(({ data }) => {
    localOnly()
    return saveEvalOverrides(data.repoKey, data.file, data.serverId, data.overrides)
  })

export const listEvalReposFn = createServerFn({ method: 'GET' }).handler(() => {
  localOnly()
  return listEvalRepos()
})

const probeAgentInput = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('claude-code'), refresh: z.boolean().optional() }),
  z.object({ kind: z.literal('runner'), runnerId: z.string().min(1), refresh: z.boolean().optional() }),
  z.object({
    kind: z.literal('agentpool'),
    repoKey: z.string().min(1),
    manifest: z.string().min(1),
    agentName: z.string().min(1),
    refresh: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal('acp'),
    repoKey: z.string().min(1),
    commandLine: z.string().min(1),
    refresh: z.boolean().optional(),
  }),
])

/** POST: starts the ACP agent briefly to query its session/options (or session/new fallback). */
export const probeEvalAgentOptionsFn = createServerFn({ method: 'POST' })
  .validator(probeAgentInput)
  .handler(({ data }) => {
    localOnly()
    return probeEvalAgentOptions(data)
  })
