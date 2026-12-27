/**
 * An entry of `hidden-repos.json`: the repo with its `host/owner/repo`, plus the `RepoRecord.key` it had when it was
 * hidden. Older entries are the key alone. When two hosts have the same `owner/repo`, the short key can move to the
 * other one, so only the full name says which was hidden.
 */
export type HiddenRepo = string | HiddenRepoRef

export interface HiddenRepoRef {
  key: string
  repo: string
}

export function hiddenRepoRef(r: { key: string; host: string; fullName: string }): HiddenRepoRef {
  return { key: r.key, repo: `${r.host}/${r.fullName}`.toLowerCase() }
}

const hostOf = (repo: string) => repo.slice(0, repo.indexOf('/'))

export function hidesRepo(entry: HiddenRepo, ref: HiddenRepoRef): boolean {
  if (typeof entry !== 'string') {
    // The key of a clone stays when the repo is renamed on the forge, and on one host it means one repo
    return entry.repo === ref.repo || (entry.key === ref.key && hostOf(entry.repo) === hostOf(ref.repo))
  }
  const key = entry.toLowerCase()
  return key === ref.key || key === ref.repo
}

export function markHidden<T extends { key: string; host: string; fullName: string }>(
  repos: T[],
  hidden: HiddenRepo[],
): Array<T & { isHidden: boolean }> {
  return repos.map((r) => {
    const ref = hiddenRepoRef(r)
    return { ...r, isHidden: hidden.some((entry) => hidesRepo(entry, ref)) }
  })
}
