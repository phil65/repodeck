import type { ForgeAccountStatus, RepoRecord } from './types'

/** Issues and PRs by the owner of a configured account, or by everybody else */
export type AuthorFilter = 'me' | 'others'

/**
 * Whether an issue or PR of `repo` is by the user: its author is the owner of an enabled account
 * on the repo's forge. The same name on another forge can be somebody else.
 */
export function isMine(
  accounts: ForgeAccountStatus[],
  repo: Pick<RepoRecord, 'host'>,
  item: { author: string },
): boolean {
  const author = item.author.toLowerCase()
  const host = repo.host.toLowerCase()
  return accounts.some((a) => a.enabled && a.host.toLowerCase() === host && a.owner.toLowerCase() === author)
}
