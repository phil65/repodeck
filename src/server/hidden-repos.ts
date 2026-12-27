import path from 'node:path'
import { z } from 'zod'
import { hidesRepo, markHidden } from '../lib/hidden-repos'
import type { HiddenRepo } from '../lib/hidden-repos'
import type { DashboardSnapshot } from '../lib/types'
import { getCacheDir } from './config'
import { readValidatedListStore, updateValidatedListStore } from './json-store'

/** Repos the user hid by hand. Local to this RepoDeck, nothing changes on the forge. */

export const hiddenRepoSchema = z.union([
  z.string().min(1),
  z.object({ key: z.string().min(1), repo: z.string().min(1) }),
])

const keyOf = (entry: HiddenRepo) => (typeof entry === 'string' ? entry : entry.key)

function getHiddenReposPath(): string {
  return path.join(getCacheDir(), 'hidden-repos.json')
}

export async function getHiddenRepos(): Promise<HiddenRepo[]> {
  const { items } = await readValidatedListStore(getHiddenReposPath(), 'hidden', hiddenRepoSchema)
  return items
}

export async function getHiddenRepoKeys(): Promise<Set<string>> {
  return new Set((await getHiddenRepos()).map(keyOf))
}

/** Hides or shows repos; returns all entries. */
export async function setReposHidden(repos: HiddenRepo[], hidden: boolean): Promise<HiddenRepo[]> {
  return updateValidatedListStore(getHiddenReposPath(), 'hidden', hiddenRepoSchema, (current) => {
    const isListed = (entry: HiddenRepo) =>
      repos.some((r) => (typeof r === 'string' ? keyOf(entry) === r : hidesRepo(entry, r)))
    const next = current.filter((entry) => !isListed(entry))
    if (hidden) next.push(...repos)
    next.sort((a, b) => keyOf(a).localeCompare(keyOf(b)))
    return { next, result: next }
  })
}

/** Marks hidden repos. Applied when a snapshot is read, so a change shows without a new sync. */
export async function markHiddenRepos(snapshot: DashboardSnapshot): Promise<DashboardSnapshot> {
  return { ...snapshot, repos: markHidden(snapshot.repos, await getHiddenRepos()) }
}
