import path from 'node:path'
import { z } from 'zod'
import type { DashboardSnapshot } from '../lib/types'
import { getCacheDir } from './config'
import { readValidatedListStore, updateValidatedListStore } from './json-store'

/** Repos the user hid by hand, by `RepoRecord.key`. Local to this RepoDeck, nothing changes on the forge. */

const repoKeySchema = z.string().min(1)

function getHiddenReposPath(): string {
  return path.join(getCacheDir(), 'hidden-repos.json')
}

export async function getHiddenRepoKeys(): Promise<Set<string>> {
  const { items } = await readValidatedListStore(getHiddenReposPath(), 'hidden', repoKeySchema)
  return new Set(items)
}

/** Hides or shows repos; returns all hidden keys. */
export async function setReposHidden(repoKeys: string[], hidden: boolean): Promise<string[]> {
  return updateValidatedListStore(getHiddenReposPath(), 'hidden', repoKeySchema, (current) => {
    const keys = new Set(current)
    for (const key of repoKeys) {
      if (hidden) keys.add(key)
      else keys.delete(key)
    }
    const next = [...keys].sort()
    return { next, result: next }
  })
}

/** Marks hidden repos. Applied when a snapshot is read, so a change shows without a new sync. */
export async function markHiddenRepos(snapshot: DashboardSnapshot): Promise<DashboardSnapshot> {
  const hidden = await getHiddenRepoKeys()
  return { ...snapshot, repos: snapshot.repos.map((r) => ({ ...r, isHidden: hidden.has(r.key) })) }
}
