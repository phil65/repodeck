import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { z } from 'zod'
import { getAllowedHostOwners } from './accounts'
import { getCacheDir, getWorkspaceRoot } from './config'
import {
  atomicWriteJson,
  readValidatedListStore,
  updateValidatedListStore,
} from './json-store'
import { scanWorkspace } from './workspace'
import type { WorkspaceFolderConfig, WorkspaceFolderStatus } from '../lib/types'

const workspaceFolderSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  path: z.string().min(1),
  enabled: z.boolean().default(true),
})

export function isServerMirrorMode(): boolean {
  return process.env.REPODECK_MIRROR === '1'
}

export function expandHomePath(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '~') return os.homedir()
  if (trimmed.startsWith('~/')) return path.join(os.homedir(), trimmed.slice(2))
  return path.resolve(trimmed)
}

function getWorkspacesJsonPath(): string {
  return path.join(getCacheDir(), 'workspaces.json')
}

function defaultWorkspaceFolders(): WorkspaceFolderConfig[] {
  const envList = process.env.REPODECK_ROOTS?.trim()
  if (envList) {
    const parts = envList
      .split(/[,:]/)
      .map((s) => s.trim())
      .filter(Boolean)
    if (parts.length > 0) {
      return parts.map((p, idx) => {
        const resolved = expandHomePath(p)
        return {
          id: `env-${idx}`,
          label: path.basename(resolved) || resolved,
          path: resolved,
          enabled: true,
        }
      })
    }
  }
  const root = getWorkspaceRoot()
  return [
    {
      id: 'default',
      label: isServerMirrorMode() ? 'Server Mirror' : path.basename(root) || 'Workspace',
      path: root,
      enabled: true,
    },
  ]
}

export async function loadWorkspaceFolders(): Promise<WorkspaceFolderConfig[]> {
  if (isServerMirrorMode()) {
    return defaultWorkspaceFolders()
  }
  const stored = await readValidatedListStore(
    getWorkspacesJsonPath(),
    'workspaces',
    workspaceFolderSchema,
  )
  if (stored.exists && !stored.parseError) {
    return stored.items
  }
  return defaultWorkspaceFolders()
}

export async function saveWorkspaceFolders(workspaces: WorkspaceFolderConfig[]): Promise<void> {
  await atomicWriteJson(getWorkspacesJsonPath(), { workspaces })
  invalidateRepoPathIndex()
}

async function inspectFolderStatus(folder: WorkspaceFolderConfig): Promise<WorkspaceFolderStatus> {
  const resolved = expandHomePath(folder.path)
  try {
    const entries = await fs.readdir(resolved, { withFileTypes: true })
    let gitRepoCount = 0
    await Promise.all(
      entries
        .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
        .map(async (e) => {
          try {
            await fs.stat(path.join(resolved, e.name, '.git'))
            gitRepoCount++
          } catch {
            // not a git repo
          }
        }),
    )
    return { ...folder, path: resolved, exists: true, gitRepoCount }
  } catch {
    return { ...folder, path: resolved, exists: false, gitRepoCount: 0 }
  }
}

export async function listWorkspaceFolderStatuses(): Promise<WorkspaceFolderStatus[]> {
  const folders = await loadWorkspaceFolders()
  return Promise.all(folders.map(inspectFolderStatus))
}

export async function getEnabledWorkspaceRoots(): Promise<string[]> {
  const folders = await loadWorkspaceFolders()
  const roots: string[] = []
  const seen = new Set<string>()
  for (const f of folders) {
    if (!f.enabled) continue
    const resolved = expandHomePath(f.path)
    if (!seen.has(resolved)) {
      seen.add(resolved)
      roots.push(resolved)
    }
  }
  return roots
}

const REPO_PATH_INDEX_TTL_MS = 30_000
interface RepoPathIndex {
  cacheKey: string
  expiresAt: number
  exactMap: Map<string, string>
  byShortName: Map<string, string[]>
  repos: { repoKey: string; path: string }[]
}
let repoPathIndexCache: RepoPathIndex | null = null

export function invalidateRepoPathIndex(): void {
  repoPathIndexCache = null
}

async function getRepoPathIndex(): Promise<RepoPathIndex | null> {
  const [roots, allowedHostOwners] = await Promise.all([
    getEnabledWorkspaceRoots(),
    getAllowedHostOwners(),
  ])
  if (roots.length === 0) return null

  const cacheKey = `${roots.join('|')}::${[...allowedHostOwners].sort().join(',')}`
  const now = Date.now()
  let index =
    repoPathIndexCache &&
    repoPathIndexCache.cacheKey === cacheKey &&
    repoPathIndexCache.expiresAt > now
      ? repoPathIndexCache
      : null

  if (!index) {
    const ws = await scanWorkspace(roots, allowedHostOwners.size > 0 ? allowedHostOwners : null)
    const exactMap = new Map<string, string>()
    const byShortName = new Map<string, string[]>()
    const repos: { repoKey: string; path: string }[] = []
    for (const r of ws.repos) {
      repos.push({ repoKey: r.repoKey, path: r.localPath })
      exactMap.set(r.repoKey.toLowerCase(), r.localPath)
      exactMap.set(r.canonicalKey.toLowerCase(), r.localPath)
      for (const short of new Set([r.remoteRepoName.toLowerCase(), r.folderName.toLowerCase()])) {
        const list = byShortName.get(short) ?? []
        if (!list.includes(r.localPath)) list.push(r.localPath)
        byShortName.set(short, list)
      }
    }
    index = { cacheKey, expiresAt: now + REPO_PATH_INDEX_TTL_MS, exactMap, byShortName, repos }
    repoPathIndexCache = index
  }
  return index
}

/** The workspace's local repos with their folders. */
export async function listLocalRepoPaths(): Promise<{ repoKey: string; path: string }[]> {
  return (await getRepoPathIndex())?.repos ?? []
}

/**
 * Strictly resolves a repoKey (`owner/repo`, or unambiguous legacy bare name)
 * to its local checkout path by looking it up in the scanned workspace repos.
 * Uses a 30s in-memory index cache so Git workbench & queue calls never re-scan
 * every repo on disk on each click. Returns `null` if not cloned locally.
 */
export async function resolveRepoLocalPath(repoKey: string): Promise<string | null> {
  const keyLower = repoKey.trim().toLowerCase()
  if (!keyLower) return null
  const index = await getRepoPathIndex()
  if (!index) return null

  // 1. Exact canonical repoKey match (`owner/repo` or `host/owner/repo`)
  const exact = index.exactMap.get(keyLower)
  if (exact) return exact

  // 2. Backwards-compatible fallback for bare short names (no `/` or `:`) ONLY if unambiguous
  if (!keyLower.includes('/') && !keyLower.includes(':')) {
    const matches = index.byShortName.get(keyLower)
    if (matches && matches.length === 1) return matches[0]!
  }

  return null
}

export async function addWorkspaceFolder(input: {
  label?: string
  path: string
}): Promise<WorkspaceFolderStatus[]> {
  const resolved = expandHomePath(input.path)
  const label = input.label?.trim() || path.basename(resolved) || resolved
  const initial = await loadWorkspaceFolders()
  await updateValidatedListStore(
    getWorkspacesJsonPath(),
    'workspaces',
    workspaceFolderSchema,
    (stored) => {
      const folders = stored.length > 0 ? [...stored] : [...initial]
      const existingIdx = folders.findIndex((f) => expandHomePath(f.path) === resolved)
      if (existingIdx >= 0) {
        folders[existingIdx] = { ...folders[existingIdx]!, label, path: resolved, enabled: true }
      } else {
        folders.push({
          id: `ws-${crypto.randomBytes(4).toString('hex')}`,
          label,
          path: resolved,
          enabled: true,
        })
      }
      return { next: folders, result: folders }
    },
  )
  invalidateRepoPathIndex()
  return listWorkspaceFolderStatuses()
}

export async function toggleWorkspaceFolder(
  id: string,
  enabled: boolean,
): Promise<WorkspaceFolderStatus[]> {
  const initial = await loadWorkspaceFolders()
  await updateValidatedListStore(
    getWorkspacesJsonPath(),
    'workspaces',
    workspaceFolderSchema,
    (stored) => {
      const base = stored.length > 0 ? stored : initial
      const updated = base.map((f) => (f.id === id ? { ...f, enabled } : f))
      return { next: updated, result: updated }
    },
  )
  invalidateRepoPathIndex()
  return listWorkspaceFolderStatuses()
}

export async function removeWorkspaceFolder(id: string): Promise<WorkspaceFolderStatus[]> {
  const initial = await loadWorkspaceFolders()
  await updateValidatedListStore(
    getWorkspacesJsonPath(),
    'workspaces',
    workspaceFolderSchema,
    (stored) => {
      const base = stored.length > 0 ? stored : initial
      const updated = base.filter((f) => f.id !== id)
      return { next: updated, result: updated }
    },
  )
  invalidateRepoPathIndex()
  return listWorkspaceFolderStatuses()
}
