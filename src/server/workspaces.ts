import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { z } from 'zod'
import { getCacheDir, getWorkspaceRoot } from './config'
import type { WorkspaceFolderConfig, WorkspaceFolderStatus } from '../lib/types'

const workspaceFolderSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  path: z.string().min(1),
  enabled: z.boolean().default(true),
})

const workspacesFileSchema = z.object({
  workspaces: z.array(workspaceFolderSchema).default([]),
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
  try {
    const raw = await fs.readFile(getWorkspacesJsonPath(), 'utf8')
    const parsed = workspacesFileSchema.safeParse(JSON.parse(raw))
    if (parsed.success) {
      return parsed.data.workspaces
    }
  } catch {
    // not created yet
  }
  return defaultWorkspaceFolders()
}

export async function saveWorkspaceFolders(workspaces: WorkspaceFolderConfig[]): Promise<void> {
  const dir = getCacheDir()
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(
    getWorkspacesJsonPath(),
    JSON.stringify({ workspaces }, null, 2) + '\n',
    'utf8',
  )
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

export async function resolveRepoLocalPath(repoKey: string): Promise<string> {
  const safeName = path.basename(repoKey)
  const roots = await getEnabledWorkspaceRoots()
  for (const root of roots) {
    const candidate = path.join(root, safeName)
    try {
      await fs.stat(path.join(candidate, '.git'))
      return candidate
    } catch {
      // try next root
    }
  }
  return path.join(roots[0] ?? getWorkspaceRoot(), safeName)
}

export async function addWorkspaceFolder(input: {
  label?: string
  path: string
}): Promise<WorkspaceFolderStatus[]> {
  const resolved = expandHomePath(input.path)
  const folders = await loadWorkspaceFolders()
  const existingIdx = folders.findIndex((f) => expandHomePath(f.path) === resolved)
  const label = input.label?.trim() || path.basename(resolved) || resolved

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
  await saveWorkspaceFolders(folders)
  return listWorkspaceFolderStatuses()
}

export async function toggleWorkspaceFolder(
  id: string,
  enabled: boolean,
): Promise<WorkspaceFolderStatus[]> {
  const folders = await loadWorkspaceFolders()
  const updated = folders.map((f) => (f.id === id ? { ...f, enabled } : f))
  await saveWorkspaceFolders(updated)
  return listWorkspaceFolderStatuses()
}

export async function removeWorkspaceFolder(id: string): Promise<WorkspaceFolderStatus[]> {
  const folders = await loadWorkspaceFolders()
  const updated = folders.filter((f) => f.id !== id)
  await saveWorkspaceFolders(updated)
  return listWorkspaceFolderStatuses()
}
