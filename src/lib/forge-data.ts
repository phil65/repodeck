import type { RepoRecord } from './types'

/**
 * Whether a forge answered for the repo. Without an answer its CI state, PRs and issues are not
 * known: `NONE` and 0 are placeholders then. Every repo a forge reports has a push or update time.
 */
export function hasForgeData(repo: Pick<RepoRecord, 'pushedAt'>): boolean {
  return repo.pushedAt !== null
}

/** The `repo-detail` query of a repo's page: its key, and what the server function takes. */
export function repoDetailQuery(repo: RepoRecord) {
  const latestReleaseTag = repo.latestRelease?.tagName ?? null
  return {
    queryKey: ['repo-detail', repo.url, latestReleaseTag],
    data: {
      repoUrl: repo.url,
      fullName: repo.fullName,
      accountId: repo.accountId,
      defaultBranch: repo.defaultBranch,
      latestReleaseTag,
    },
  }
}
