/**
 * Lightweight shallow workspace mirror for server deployments (`REPODECK_MIRROR=1`).
 *
 * Keeps `--depth=1` clones of enabled forge repos (not archived, not hidden) under `REPODECK_ROOT`
 * so `.repodeck.toml` watchers, Copier drift, dependency graphs, and outdated direct
 * deps all work 24/7 on `phil65.cloud` without manual checkouts.
 */

import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { loadAccounts } from './accounts'
import { getWorkspaceRoot } from './config'
import { syncForgeAccount } from './forges'
import { getHiddenRepoKeys } from './hidden-repos'
import type { NormalizedForgeRepo } from './forges'

const execFileAsync = promisify(execFile)

let mirrorInFlight: Promise<MirrorSyncSummary> | null = null

export interface MirrorSyncSummary {
  total: number
  cloned: number
  updated: number
  failed: number
  durationMs: number
}

export interface MirrorTarget {
  folderName: string
  canonicalKey: string
  repoUrl: string
  tokenEnv?: string
  defaultBranch: string
}

export type MirrorCandidateRepo = Pick<
  NormalizedForgeRepo,
  'canonicalKey' | 'host' | 'owner' | 'name' | 'fullName' | 'url' | 'isArchived' | 'defaultBranch'
>

function sanitizeMirrorSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^\.+/, '') || 'repo'
}

export function toCloneUrl(repoUrl: string): string {
  const trimmed = repoUrl.replace(/\/+$/, '')
  return trimmed.endsWith('.git') ? trimmed : `${trimmed}.git`
}

export function normalizeRemoteUrl(raw: string): string {
  const trimmed = raw
    .trim()
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
  try {
    const u = new URL(trimmed)
    const cleanPath = u.pathname.replace(/\/+$/, '').replace(/\.git$/i, '')
    if (u.protocol === 'file:') {
      return `file://${cleanPath}`
    }
    return `${u.protocol.toLowerCase()}//${u.host.toLowerCase()}${cleanPath.toLowerCase()}`
  } catch {
    return trimmed
  }
}

/**
 * Resolves enabled forge repos into mirror targets:
 * - Deduplicates by canonical `host/owner/repo` key (not bare short repo name)
 * - Matches `collector.ts` key assignment for `hidden-repos.json` (both host-qualified and bare keys)
 * - Assigns collision-free depth-1 folder names compatible with `scanWorkspaces`
 */
export function selectMirrorTargets(
  syncedAccounts: Array<{ tokenEnv?: string; repos: MirrorCandidateRepo[] }>,
  hidden: Set<string>,
): MirrorTarget[] {
  const hiddenLower = new Set([...hidden].map((k) => k.toLowerCase()))
  const seenCanonical = new Set<string>()
  const usedKeys = new Set<string>()

  const selected: Array<{
    canonicalKey: string
    host: string
    owner: string
    name: string
    repoUrl: string
    tokenEnv?: string
    defaultBranch: string
  }> = []

  for (const acc of syncedAccounts) {
    for (const r of acc.repos) {
      const canonicalKey = (r.canonicalKey || `${r.host}/${r.fullName}`).toLowerCase()
      if (seenCanonical.has(canonicalKey)) continue
      seenCanonical.add(canonicalKey)

      const baseKey = r.fullName.toLowerCase()
      const repoKey = usedKeys.has(baseKey) ? canonicalKey : baseKey
      usedKeys.add(repoKey)

      if (r.isArchived || hiddenLower.has(canonicalKey) || hiddenLower.has(repoKey)) continue

      selected.push({
        canonicalKey,
        host: r.host,
        owner: r.owner,
        name: r.name,
        repoUrl: r.url,
        tokenEnv: acc.tokenEnv,
        defaultBranch: r.defaultBranch || 'main',
      })
    }
  }

  const shortCounts = new Map<string, number>()
  const ownerShortCounts = new Map<string, number>()
  for (const t of selected) {
    const shortSeg = sanitizeMirrorSegment(t.name).toLowerCase()
    const ownerShortSeg = `${sanitizeMirrorSegment(t.owner)}--${sanitizeMirrorSegment(t.name)}`.toLowerCase()
    shortCounts.set(shortSeg, (shortCounts.get(shortSeg) ?? 0) + 1)
    ownerShortCounts.set(ownerShortSeg, (ownerShortCounts.get(ownerShortSeg) ?? 0) + 1)
  }

  // Reserve unique short names so disambiguated `owner--name` folders never collide with a unique repo named `owner--name`
  const reservedUniqueShorts = new Set<string>()
  for (const [shortSeg, count] of shortCounts) {
    if (count === 1) reservedUniqueShorts.add(shortSeg)
  }

  const usedFolders = new Set<string>()
  return selected.map((t) => {
    const shortSeg = sanitizeMirrorSegment(t.name)
    const ownerSeg = sanitizeMirrorSegment(t.owner)
    const hostSeg = sanitizeMirrorSegment(t.host)
    const shortLower = shortSeg.toLowerCase()
    const ownerShort = `${ownerSeg}--${shortSeg}`
    const ownerShortLower = ownerShort.toLowerCase()
    const hostOwnerShort = `${hostSeg}--${ownerSeg}--${shortSeg}`

    let folderName: string
    if (shortCounts.get(shortLower) === 1 && !usedFolders.has(shortLower)) {
      folderName = shortSeg
    } else if (
      ownerShortCounts.get(ownerShortLower) === 1 &&
      !reservedUniqueShorts.has(ownerShortLower) &&
      !usedFolders.has(ownerShortLower)
    ) {
      folderName = ownerShort
    } else if (
      !reservedUniqueShorts.has(hostOwnerShort.toLowerCase()) &&
      !usedFolders.has(hostOwnerShort.toLowerCase())
    ) {
      folderName = hostOwnerShort
    } else {
      const hash = crypto.createHash('sha256').update(t.canonicalKey).digest('hex').slice(0, 8)
      folderName = `${hostOwnerShort}--${hash}`
    }

    usedFolders.add(folderName.toLowerCase())
    return {
      folderName,
      canonicalKey: t.canonicalKey,
      repoUrl: t.repoUrl,
      tokenEnv: t.tokenEnv,
      defaultBranch: t.defaultBranch,
    }
  })
}

function buildGitAuthArgs(repoUrl: string, tokenEnv?: string): string[] {
  try {
    const u = new URL(repoUrl)
    if (u.protocol !== 'https:') return []
    const host = u.hostname.toLowerCase()
    const explicitToken = tokenEnv ? process.env[tokenEnv]?.trim() : undefined
    const githubFallback =
      host === 'github.com' ? process.env.GITHUB_TOKEN?.trim() || process.env.GH_TOKEN?.trim() : undefined
    const token = explicitToken || githubFallback
    if (!token) return []
    const b64 = Buffer.from(`x-access-token:${token}`).toString('base64')
    return ['-c', `http.${u.origin}/.extraheader=AUTHORIZATION: basic ${b64}`]
  } catch {
    return []
  }
}

export async function syncSingleRepo(
  workspaceRoot: string,
  folderName: string,
  repoUrl: string,
  tokenEnv: string | undefined,
  defaultBranch: string,
): Promise<'cloned' | 'updated' | 'failed'> {
  const safeName = path.basename(folderName)
  if (!safeName || safeName === '.' || safeName === '..' || safeName !== folderName) return 'failed'
  const dest = path.join(workspaceRoot, safeName)
  const cloneUrl = toCloneUrl(repoUrl)
  const authArgs = buildGitAuthArgs(repoUrl, tokenEnv)
  const gitEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
  }

  try {
    const hasGit = await fs
      .stat(path.join(dest, '.git'))
      .then(() => true)
      .catch(() => false)

    if (hasGit) {
      const existingOrigin = await execFileAsync('git', ['-C', dest, 'remote', 'get-url', 'origin'], {
        timeout: 10_000,
        env: gitEnv,
      })
        .then((r) => r.stdout.trim())
        .catch(() => null)

      if (existingOrigin !== null && normalizeRemoteUrl(existingOrigin) === normalizeRemoteUrl(cloneUrl)) {
        await execFileAsync('git', [...authArgs, '-C', dest, 'fetch', '--depth=1', 'origin', defaultBranch], {
          timeout: 30_000,
          env: gitEnv,
        })
        await execFileAsync('git', ['-C', dest, 'reset', '--hard', 'FETCH_HEAD'], {
          timeout: 10_000,
          env: gitEnv,
        })
        return 'updated'
      }

      // Folder belongs to a different origin (or has no origin): replace cleanly before sending auth headers
      await fs.rm(dest, { recursive: true, force: true })
    }

    await execFileAsync('git', [...authArgs, 'clone', '--depth=1', '--single-branch', '--no-tags', cloneUrl, dest], {
      timeout: 60_000,
      env: gitEnv,
    })
    return 'cloned'
  } catch {
    return 'failed'
  }
}

const MIRROR_MARKER = '.repodeck-mirror'

async function assertSafeMirrorRoot(workspaceRoot: string): Promise<void> {
  await fs.mkdir(workspaceRoot, { recursive: true })
  const markerPath = path.join(workspaceRoot, MIRROR_MARKER)
  const hasMarker = await fs
    .stat(markerPath)
    .then(() => true)
    .catch(() => false)
  if (hasMarker) return

  const entries = await fs.readdir(workspaceRoot)
  const resolved = path.resolve(workspaceRoot)
  const isContainerMirror =
    resolved === '/data/mirror' || resolved === '/data/workspace' || process.env.REPODECK_MIRROR_FORCE === '1'
  if (entries.length > 0 && !isContainerMirror) {
    throw new Error(
      `Refusing to mirror into non-empty directory "${workspaceRoot}" without ${MIRROR_MARKER} marker (protects local dev checkouts from git reset --hard). Point REPODECK_ROOT at an empty dedicated mirror folder.`,
    )
  }
  await fs.writeFile(markerPath, `repodeck-mirror ${new Date().toISOString()}\n`, 'utf8')
}

export async function syncWorkspaceMirror(): Promise<MirrorSyncSummary> {
  if (mirrorInFlight) return mirrorInFlight

  mirrorInFlight = (async () => {
    const t0 = Date.now()
    const workspaceRoot = getWorkspaceRoot()
    await assertSafeMirrorRoot(workspaceRoot)

    const accounts = (await loadAccounts()).filter((a) => a.enabled)
    const hidden = await getHiddenRepoKeys()
    const syncedAccounts: Array<{ tokenEnv?: string; repos: MirrorCandidateRepo[] }> = []

    for (const acc of accounts) {
      const synced = await syncForgeAccount(acc)
      syncedAccounts.push({ tokenEnv: acc.tokenEnv, repos: synced.repos })
    }

    const targets = selectMirrorTargets(syncedAccounts, hidden)

    let cloned = 0
    let updated = 0
    let failed = 0
    const CONCURRENCY = 6

    for (let i = 0; i < targets.length; i += CONCURRENCY) {
      const batch = targets.slice(i, i + CONCURRENCY)
      const results = await Promise.all(
        batch.map((t) => syncSingleRepo(workspaceRoot, t.folderName, t.repoUrl, t.tokenEnv, t.defaultBranch)),
      )
      for (const r of results) {
        if (r === 'cloned') cloned++
        else if (r === 'updated') updated++
        else failed++
      }
    }

    return {
      total: targets.length,
      cloned,
      updated,
      failed,
      durationMs: Date.now() - t0,
    }
  })().finally(() => {
    mirrorInFlight = null
  })

  return mirrorInFlight
}
