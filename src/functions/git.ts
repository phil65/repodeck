import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import {
  applyGitHunk,
  applyGitStash,
  checkoutGitBranch,
  commitGitChanges,
  createGitStash,
  deleteGitBranch,
  discardGitFile,
  draftGitCommitMessage,
  getGitBranches,
  getGitCommitDetail,
  getGitFileDiff,
  getGitRepoState,
  getGitStashDetail,
  getGitStashFileDiff,
  getGitStashes,
  runGitRemoteOp,
  stageGitFiles,
  unstageGitFiles,
} from '../server/git-local'

export const getGitRepoStateFn = createServerFn({ method: 'GET' })
  .validator(
    z.object({
      repoKey: z.string().min(1),
      limit: z.number().int().min(20).max(500).optional(),
      skip: z.number().int().min(0).optional(),
      allBranches: z.boolean().optional(),
    }),
  )
  .handler(async ({ data }) => getGitRepoState(data))

export const getGitCommitDetailFn = createServerFn({ method: 'GET' })
  .validator(
    z.object({
      repoKey: z.string().min(1),
      oid: z.string().min(4),
    }),
  )
  .handler(async ({ data }) => getGitCommitDetail(data))

export const getGitFileDiffFn = createServerFn({ method: 'GET' })
  .validator(
    z.object({
      repoKey: z.string().min(1),
      filePath: z.string().min(1),
      commitOid: z.string().nullable().optional(),
      staged: z.boolean().optional(),
      untracked: z.boolean().optional(),
      ignoreWhitespace: z.boolean().optional(),
      contextLines: z.number().int().min(1).max(20).optional(),
    }),
  )
  .handler(async ({ data }) => getGitFileDiff(data))

export const getGitBranchesFn = createServerFn({ method: 'GET' })
  .validator(z.object({ repoKey: z.string().min(1) }))
  .handler(async ({ data }) => getGitBranches(data.repoKey))

export const stageGitFilesFn = createServerFn({ method: 'POST' })
  .validator(
    z.object({
      repoKey: z.string().min(1),
      paths: z.array(z.string()),
    }),
  )
  .handler(async ({ data }) => stageGitFiles(data.repoKey, data.paths))

export const unstageGitFilesFn = createServerFn({ method: 'POST' })
  .validator(
    z.object({
      repoKey: z.string().min(1),
      paths: z.array(z.string()),
    }),
  )
  .handler(async ({ data }) => unstageGitFiles(data.repoKey, data.paths))

export const discardGitFileFn = createServerFn({ method: 'POST' })
  .validator(
    z.object({
      repoKey: z.string().min(1),
      filePath: z.string().min(1),
      untracked: z.boolean(),
    }),
  )
  .handler(async ({ data }) => discardGitFile(data.repoKey, data.filePath, data.untracked))

export const applyGitHunkFn = createServerFn({ method: 'POST' })
  .validator(
    z.object({
      repoKey: z.string().min(1),
      filePath: z.string().min(1),
      patchHeader: z.array(z.string()),
      hunkRawLines: z.array(z.string()),
      action: z.enum(['stage', 'unstage', 'discard']),
    }),
  )
  .handler(async ({ data }) => applyGitHunk(data))

export const commitGitChangesFn = createServerFn({ method: 'POST' })
  .validator(
    z.object({
      repoKey: z.string().min(1),
      message: z.string().min(1),
      amend: z.boolean().optional(),
    }),
  )
  .handler(async ({ data }) => commitGitChanges(data))

export const runGitRemoteOpFn = createServerFn({ method: 'POST' })
  .validator(
    z.object({
      repoKey: z.string().min(1),
      op: z.enum(['fetch', 'pull', 'push']),
      setUpstream: z.boolean().optional(),
    }),
  )
  .handler(async ({ data }) => runGitRemoteOp(data))

export const getGitStashesFn = createServerFn({ method: 'GET' })
  .validator(
    z.object({
      repoKey: z.string().min(1),
      limit: z.number().int().min(10).max(500).optional(),
    }),
  )
  .handler(async ({ data }) => getGitStashes(data.repoKey, data.limit))

export const getGitStashDetailFn = createServerFn({ method: 'GET' })
  .validator(
    z.object({
      repoKey: z.string().min(1),
      stashRef: z.string().min(1),
    }),
  )
  .handler(async ({ data }) => getGitStashDetail(data.repoKey, data.stashRef))

export const getGitStashFileDiffFn = createServerFn({ method: 'GET' })
  .validator(
    z.object({
      repoKey: z.string().min(1),
      stashRef: z.string().min(1),
      filePath: z.string().min(1),
      ignoreWhitespace: z.boolean().optional(),
    }),
  )
  .handler(async ({ data }) => getGitStashFileDiff(data))

export const createGitStashFn = createServerFn({ method: 'POST' })
  .validator(
    z.object({
      repoKey: z.string().min(1),
      message: z.string().optional(),
      includeUntracked: z.boolean().optional(),
    }),
  )
  .handler(async ({ data }) => createGitStash(data))

export const applyGitStashFn = createServerFn({ method: 'POST' })
  .validator(
    z.object({
      repoKey: z.string().min(1),
      stashRef: z.string().min(1),
      oid: z.string().min(1),
      action: z.enum(['apply', 'pop', 'drop']),
    }),
  )
  .handler(async ({ data }) => applyGitStash(data))

export const draftGitCommitMessageFn = createServerFn({ method: 'GET' })
  .validator(z.object({ repoKey: z.string().min(1) }))
  .handler(async ({ data }) => draftGitCommitMessage(data.repoKey))

export const checkoutGitBranchFn = createServerFn({ method: 'POST' })
  .validator(
    z.object({
      repoKey: z.string().min(1),
      branch: z.string().min(1),
      create: z.boolean().optional(),
      startPoint: z.string().optional(),
    }),
  )
  .handler(async ({ data }) => checkoutGitBranch(data))

export const deleteGitBranchFn = createServerFn({ method: 'POST' })
  .validator(
    z.object({
      repoKey: z.string().min(1),
      branch: z.string().min(1),
      force: z.boolean().optional(),
    }),
  )
  .handler(async ({ data }) => deleteGitBranch(data))
