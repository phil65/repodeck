import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import {
  addAccount,
  loadAccounts,
  removeAccount,
  toggleAccountEnabled,
} from '../server/accounts'
import { collectActivitySnapshot } from '../server/activity'
import {
  collectDashboardSnapshot,
  readCachedDashboardSnapshot,
} from '../server/collector'
import { fetchForgeRepoDetail, rerunForgeWorkflow } from '../server/forges'
import { setReposHidden } from '../server/hidden-repos'
import { collectLocalActivity } from '../server/local-activity'
import {
  addWorkspaceFolder,
  listWorkspaceFolderStatuses,
  removeWorkspaceFolder,
  toggleWorkspaceFolder,
} from '../server/workspaces'

export const getCachedDashboardSnapshot = createServerFn({ method: 'GET' }).handler(
  async () => {
    return readCachedDashboardSnapshot()
  },
)

export const getDashboardSnapshot = createServerFn({ method: 'GET' })
  .validator(
    z
      .object({
        force: z.boolean().optional(),
      })
      .optional(),
  )
  .handler(async ({ data }) => {
    return collectDashboardSnapshot({ force: data?.force ?? false })
  })

export const getActivitySnapshot = createServerFn({ method: 'GET' })
  .validator(
    z
      .object({
        force: z.boolean().optional(),
      })
      .optional(),
  )
  .handler(async ({ data }) => {
    return collectActivitySnapshot({ force: data?.force ?? false })
  })

/** Claude Code sessions, worktrees and eval jobs; throws on a server mirror. */
export const getLocalActivity = createServerFn({ method: 'GET' }).handler(async () => {
  return collectLocalActivity()
})

export const getRepoDetail = createServerFn({ method: 'GET' })
  .validator(
    z.object({
      repoUrl: z.string().url(),
      fullName: z.string().min(1),
      accountId: z.string().optional(),
      defaultBranch: z.string().nullable(),
      latestReleaseTag: z.string().nullable(),
      force: z.boolean().optional(),
    }),
  )
  .handler(async ({ data }) => {
    const accounts = await loadAccounts()
    const account = data.accountId
      ? accounts.find((a) => a.id === data.accountId)
      : undefined
    return fetchForgeRepoDetail({
      repoUrl: data.repoUrl,
      fullName: data.fullName,
      defaultBranch: data.defaultBranch,
      latestReleaseTag: data.latestReleaseTag,
      account,
      force: data.force,
    })
  })

export const triggerWorkflowRerun = createServerFn({ method: 'POST' })
  .validator(
    z.object({
      repoUrl: z.string().url(),
      accountId: z.string().optional(),
      runId: z.number().int().positive(),
    }),
  )
  .handler(async ({ data }) => {
    const accounts = await loadAccounts()
    const account = data.accountId
      ? accounts.find((a) => a.id === data.accountId)
      : undefined
    return rerunForgeWorkflow({
      repoUrl: data.repoUrl,
      runId: data.runId,
      account,
    })
  })

export const setReposHiddenFn = createServerFn({ method: 'POST' })
  .validator(z.object({ repoKeys: z.array(z.string().min(1)), hidden: z.boolean() }))
  .handler(async ({ data }) => setReposHidden(data.repoKeys, data.hidden))

export const addForgeAccount = createServerFn({ method: 'POST' })
  .validator(
    z.object({
      url: z.string().url(),
      label: z.string().optional(),
      forge: z.enum(['github', 'gitlab', 'gitea', 'gitly', 'gitcafe']).optional(),
      baseUrl: z.string().url().optional(),
      tokenEnv: z
        .string()
        .regex(/^[A-Z0-9_]+$/)
        .optional(),
    }),
  )
  .handler(async ({ data }) => {
    return addAccount(data)
  })

export const toggleForgeAccount = createServerFn({ method: 'POST' })
  .validator(
    z.object({
      id: z.string().min(1),
      enabled: z.boolean(),
    }),
  )
  .handler(async ({ data }) => {
    return toggleAccountEnabled(data.id, data.enabled)
  })

export const removeForgeAccount = createServerFn({ method: 'POST' })
  .validator(
    z.object({
      id: z.string().min(1),
    }),
  )
  .handler(async ({ data }) => {
    return removeAccount(data.id)
  })

export const getWorkspaceFoldersFn = createServerFn({ method: 'GET' }).handler(async () => {
  return listWorkspaceFolderStatuses()
})

export const addWorkspaceFolderFn = createServerFn({ method: 'POST' })
  .validator(
    z.object({
      path: z.string().min(1),
      label: z.string().optional(),
    }),
  )
  .handler(async ({ data }) => {
    return addWorkspaceFolder(data)
  })

export const toggleWorkspaceFolderFn = createServerFn({ method: 'POST' })
  .validator(
    z.object({
      id: z.string().min(1),
      enabled: z.boolean(),
    }),
  )
  .handler(async ({ data }) => {
    return toggleWorkspaceFolder(data.id, data.enabled)
  })

export const removeWorkspaceFolderFn = createServerFn({ method: 'POST' })
  .validator(
    z.object({
      id: z.string().min(1),
    }),
  )
  .handler(async ({ data }) => {
    return removeWorkspaceFolder(data.id)
  })
