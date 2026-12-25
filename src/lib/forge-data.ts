import type { RepoRecord } from './types'

/**
 * Whether a forge answered for the repo. Without an answer its CI state, PRs and issues are not
 * known: `NONE` and 0 are placeholders then. Every repo a forge reports has a push or update time.
 */
export function hasForgeData(repo: Pick<RepoRecord, 'pushedAt'>): boolean {
  return repo.pushedAt !== null
}
