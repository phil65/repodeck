import crypto from 'node:crypto'
import path from 'node:path'
import { z } from 'zod'
import type { WatchersSnapshot } from '../lib/manifest-schema'
import type {
  SuggestedQueueCandidate,
  WorkQueueItem,
  WorkQueuePriority,
  WorkQueueResponse,
  WorkQueueSource,
  WorkQueueStatus,
} from '../lib/quota-types'
import { buildWatcherDispatchDraft } from '../lib/runner-types'
import { getCacheDir } from './config'
import type { OutdatedDepsSnapshot } from './deps'
import { getHiddenRepoKeys } from './hidden-repos'
import { readValidatedListStore, updateValidatedListStore } from './json-store'
import { loadAgentRuns } from './runners'
import { readCachedOutdatedDepsSnapshot } from './deps'
import { readCachedWatchersSnapshot } from './watchers'
import { resolveRepoLocalPath } from './workspaces'

const workQueueItemSchema = z.object({
  id: z.string().min(1),
  source: z.enum(['manual', 'watcher', 'deps', 'manifest-task']),
  repoKey: z.string().min(1),
  repoFullName: z.string().nullable().optional(),
  localPath: z.string().nullable().optional(),
  title: z.string().min(1),
  prompt: z.string(),
  priority: z.enum(['high', 'normal', 'low']).default('normal'),
  status: z.enum(['queued', 'dispatched', 'done', 'skipped']).default('queued'),
  preferredRunnerId: z.string().nullable().optional(),
  watcherId: z.string().nullable().optional(),
  taskId: z.string().nullable().optional(),
  dedupeKey: z.string().nullable().optional(),
  lastRunId: z.string().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
})

const PRIORITY_RANK: Record<WorkQueuePriority, number> = {
  high: 0,
  normal: 1,
  low: 2,
}

const STATUS_RANK: Record<WorkQueueStatus, number> = {
  queued: 0,
  dispatched: 1,
  done: 2,
  skipped: 3,
}

function getWorkQueuePath(): string {
  return path.join(getCacheDir(), 'work-queue.json')
}

export function sortWorkQueue(items: WorkQueueItem[]): WorkQueueItem[] {
  return [...items].sort((a, b) => {
    const s = STATUS_RANK[a.status] - STATUS_RANK[b.status]
    if (s !== 0) return s
    if (a.status === 'queued') {
      const p = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]
      if (p !== 0) return p
      return a.createdAt.localeCompare(b.createdAt)
    }
    return b.updatedAt.localeCompare(a.updatedAt)
  })
}

export async function listWorkQueueItems(): Promise<WorkQueueItem[]> {
  try {
    const res = await readValidatedListStore(getWorkQueuePath(), 'items', workQueueItemSchema)
    return sortWorkQueue(res.items)
  } catch {
    return []
  }
}

export async function enqueueWorkItem(input: {
  source: WorkQueueSource
  repoKey: string
  repoFullName?: string | null
  localPath?: string | null
  title: string
  prompt: string
  priority?: WorkQueuePriority
  preferredRunnerId?: string | null
  watcherId?: string | null
  taskId?: string | null
  dedupeKey?: string | null
}): Promise<{ item: WorkQueueItem; deduplicated: boolean }> {
  const repoKey = input.repoKey.trim()
  const title = input.title.trim()
  const prompt = input.prompt.trim()
  if (!repoKey) throw new Error('repoKey is required')
  if (!title) throw new Error('title is required')
  if (!prompt) throw new Error('prompt is required')

  const resolvedLocalPath = input.localPath ?? (await resolveRepoLocalPath(repoKey))

  return updateValidatedListStore<WorkQueueItem, { item: WorkQueueItem; deduplicated: boolean }>(
    getWorkQueuePath(),
    'items',
    workQueueItemSchema,
    (items) => {
      if (input.dedupeKey) {
        const existing = items.find((i) => i.dedupeKey === input.dedupeKey && i.status === 'queued')
        if (existing) {
          return {
            next: items,
            result: { item: existing, deduplicated: true },
            skipWrite: true,
          }
        }
      }

      const now = new Date().toISOString()
      const created: WorkQueueItem = {
        id: `q_${crypto.randomBytes(6).toString('hex')}`,
        source: input.source,
        repoKey,
        repoFullName: input.repoFullName ?? repoKey,
        localPath: resolvedLocalPath,
        title,
        prompt,
        priority: input.priority ?? 'normal',
        status: 'queued',
        preferredRunnerId: input.preferredRunnerId ?? null,
        watcherId: input.watcherId ?? null,
        taskId: input.taskId ?? null,
        dedupeKey: input.dedupeKey ?? null,
        lastRunId: null,
        createdAt: now,
        updatedAt: now,
      }
      return {
        next: [created, ...items],
        result: { item: created, deduplicated: false },
      }
    },
  )
}

export async function updateWorkQueueItem(
  id: string,
  patch: Partial<Pick<WorkQueueItem, 'title' | 'prompt' | 'priority' | 'status' | 'preferredRunnerId' | 'lastRunId'>>,
): Promise<WorkQueueItem | null> {
  return updateValidatedListStore<WorkQueueItem, WorkQueueItem | null>(
    getWorkQueuePath(),
    'items',
    workQueueItemSchema,
    (items) => {
      let updated: WorkQueueItem | null = null
      const next = items.map((item) => {
        if (item.id !== id) return item
        updated = {
          ...item,
          ...patch,
          updatedAt: new Date().toISOString(),
        }
        return updated
      })
      return { next, result: updated, skipWrite: updated === null }
    },
  )
}

export async function removeWorkQueueItem(id: string): Promise<boolean> {
  return updateValidatedListStore<WorkQueueItem, boolean>(getWorkQueuePath(), 'items', workQueueItemSchema, (items) => {
    const next = items.filter((i) => i.id !== id)
    const removed = next.length !== items.length
    return { next, result: removed, skipWrite: !removed }
  })
}

/**
 * Surfaces suggested backlog candidates from RepoDeck's drifted watchers and outdated deps
 * so the user can enqueue any of them in one click. Never triggers runs automatically.
 */
export async function buildSuggestedCandidates(existingItems: WorkQueueItem[]): Promise<SuggestedQueueCandidate[]> {
  const runs = await loadAgentRuns()
  const runStatusById = new Map(runs.map((r) => [r.id, r.status]))
  const activeRunStatuses = new Set(['starting', 'running', 'waiting'])
  const activeKeys = new Set(
    existingItems
      .filter((i) => {
        if (i.status === 'queued') return true
        if (i.status !== 'dispatched') return false
        if (!i.lastRunId) return true
        const runStatus = runStatusById.get(i.lastRunId)
        return Boolean(runStatus && activeRunStatuses.has(runStatus))
      })
      .map((i) => i.dedupeKey)
      .filter((k): k is string => Boolean(k)),
  )

  const candidates: SuggestedQueueCandidate[] = []

  // 1. Drifted upstream watchers (`status === 'drifted' | 'overdue'`, cache-only so queue loads instantly)
  let watchersSnap: WatchersSnapshot | null
  try {
    watchersSnap = await readCachedWatchersSnapshot()
  } catch {
    watchersSnap = null
  }

  if (watchersSnap) {
    for (const w of watchersSnap.watchers) {
      if (w.status !== 'drifted' && w.status !== 'overdue') continue
      const linkedTasks = watchersSnap.tasks.filter(
        (t) =>
          t.repoKey === w.repoKey &&
          (w.linkedTaskIds.includes(t.id) || t.watch?.toLowerCase() === w.name.toLowerCase()),
      )
      const task = linkedTasks.find((t) => t.kind === 'sync') ?? linkedTasks[0] ?? null
      const verifyCmds = linkedTasks.filter((t) => Boolean(t.cmd)).map((t) => t.cmd!)
      const draft = buildWatcherDispatchDraft(w, task, task?.localPath ?? null, null, {
        verifyCmds,
      })
      const dedupeKey = `watcher:${w.id}:${w.latest ?? 'latest'}`
      const versionInfo = w.pinned && w.latest ? `${w.pinned} → ${w.latest}` : (w.summary ?? 'upstream behind')
      candidates.push({
        dedupeKey,
        source: 'watcher',
        repoKey: w.repoKey,
        repoFullName: w.repoFullName,
        localPath: task?.localPath ?? null,
        title: draft.title,
        subtitle: `Watcher behind · ${versionInfo}`,
        prompt: draft.prompt,
        priority: 'high',
        watcherId: w.id,
        alreadyQueued: activeKeys.has(dedupeKey),
      })
    }
  }

  // 2. Outdated dependencies (cache-only; group by repo so each repo is 1 clean candidate)
  let depsSnap: OutdatedDepsSnapshot | null
  try {
    depsSnap = await readCachedOutdatedDepsSnapshot()
  } catch {
    depsSnap = null
  }

  if (depsSnap) {
    for (const repo of Object.values(depsSnap.byRepo)) {
      const outdated = repo.outdated
      if (outdated.length === 0) continue
      const ownCount = repo.ownStackOutdatedCount
      const topList = outdated
        .slice(0, 8)
        .map((d) => `- \`${d.name}\`: \`${d.locked || d.spec}\` → \`${d.latest}\``)
        .join('\n')
      const dedupeKey = `deps:${repo.repoKey}`
      const prompt = [
        `# Dependency Update: ${repo.repoKey}`,
        '',
        `Update outdated dependencies in \`${repo.repoKey}\` (${outdated.length} outdated${ownCount > 0 ? `, including ${ownCount} own-stack` : ''}):`,
        '',
        topList,
        outdated.length > 8 ? `- ...and ${outdated.length - 8} more` : null,
        '',
        'Run the full test suite and typecheck/lint checks after updating, and summarize any breaking changes.',
      ]
        .filter((l): l is string => l !== null)
        .join('\n')

      candidates.push({
        dedupeKey,
        source: 'deps',
        repoKey: repo.repoKey,
        repoFullName: repo.repoKey,
        localPath: null,
        title: `Update ${outdated.length} outdated dep${outdated.length === 1 ? '' : 's'} in ${repo.repoKey}`,
        subtitle:
          ownCount > 0
            ? `${ownCount} own-stack + ${outdated.length - ownCount} external outdated`
            : `${outdated.length} outdated package${outdated.length === 1 ? '' : 's'}`,
        prompt,
        priority: ownCount > 0 ? 'normal' : 'low',
        watcherId: null,
        alreadyQueued: activeKeys.has(dedupeKey),
      })
    }
  }

  const hidden = await getHiddenRepoKeys()
  return candidates.filter((c) => !hidden.has(c.repoKey))
}

export async function getWorkQueueOverview(): Promise<WorkQueueResponse> {
  const items = await listWorkQueueItems()
  const suggestions = await buildSuggestedCandidates(items)
  return { items, suggestions }
}
