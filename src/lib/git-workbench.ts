import type { GitActionResult, GitDiffHunk, GitRepoState } from './git-types'

export const GIT_COMMITS_PAGE_SIZE = 150

/** Combines paginated `getGitRepoState` responses into a single state, deduplicating commits by OID. */
export function mergeGitRepoStatePages(pages: GitRepoState[]): GitRepoState | undefined {
  if (pages.length === 0) return undefined
  const first = pages[0]!
  const last = pages[pages.length - 1]!
  if (pages.length === 1) return first

  const seen = new Set<string>()
  const commits = []
  for (const page of pages) {
    for (const c of page.commits) {
      if (seen.has(c.oid)) continue
      seen.add(c.oid)
      commits.push(c)
    }
  }

  return {
    ...first,
    commits,
    hasMoreCommits: last.hasMoreCommits,
  }
}

/** The mutation key of all actions that change a repo. */
export function gitActionKey(repoKey: string): string[] {
  return ['git-action', repoKey]
}

export function formatActionErrorMessage(error: unknown, fallback = 'Request failed'): string {
  const raw = error instanceof Error ? error.message : String(error)
  const trimmed = raw.trim()
  return trimmed || fallback
}

export function gitActionErrorResult(command: string, error: unknown): GitActionResult {
  return {
    ok: false,
    command,
    stdout: '',
    stderr: formatActionErrorMessage(error),
    exitCode: 1,
    durationMs: 0,
    ranAt: new Date().toISOString(),
  }
}

/** Content-based identity for an armed hunk discard confirmation, scoped to file + staged view. */
export function hunkConfirmSignature(
  filePath: string,
  showingStaged: boolean,
  hunk: Pick<GitDiffHunk, 'rawLines'>,
): string {
  return `${filePath}\0${showingStaged ? '1' : '0'}\0${hunk.rawLines.join('\n')}`
}

export interface RerunFeedback {
  ok: boolean
  message: string
}

export function resolveRerunFeedback(res: { ok: boolean; message: string }): RerunFeedback {
  return {
    ok: res.ok,
    message: res.ok ? 'Re-run queued' : res.message || 'Re-run failed',
  }
}

export function resolveRerunErrorFeedback(error: unknown): RerunFeedback {
  return {
    ok: false,
    message: formatActionErrorMessage(error, 'Re-run request failed'),
  }
}
