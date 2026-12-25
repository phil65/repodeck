import type { LocalGitInfo } from './types'

/** Whether a checkout has uncommitted changes, or may have some because `git status` failed. */
export function needsLocalCheck(local: LocalGitInfo | null): boolean {
  return local !== null && (local.dirtyCount === null || local.dirtyCount > 0)
}
