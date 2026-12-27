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
import { getHiddenRepos } from './hidden-repos'
import { parseRemoteUrl, runPool } from './workspace'
import { hidesRepo } from '../lib/hidden-repos'
import type { HiddenRepo } from '../lib/hidden-repos'
import type { NormalizedForgeRepo } from './forges'

const execFileAsync = promisify(execFile)

const CONCURRENCY = 6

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

/** A clone in the mirror and the repo its `origin` names. */
export interface MirrorFolder {
  folderName: string
  canonicalKey: string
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
 * - Leaves out what the dashboard shows as hidden: the short `owner/repo` key belongs to the first of `folders`, then to
 *   the first account, as in `scanWorkspace` and `collector.ts`
 * - Keeps a repo in the folder it already has: the scan reads the first clone of a repo, a second one would go stale
 * - Assigns collision-free depth-1 folder names to the others, compatible with `scanWorkspace`
 */
export function selectMirrorTargets(
  syncedAccounts: Array<{ tokenEnv?: string; repos: MirrorCandidateRepo[] }>,
  hidden: Iterable<HiddenRepo>,
  folders: MirrorFolder[] = [],
): MirrorTarget[] {
  const hiddenEntries = [...hidden]
  const canonicalKeyOf = (r: MirrorCandidateRepo) => (r.canonicalKey || `${r.host}/${r.fullName}`).toLowerCase()
  const baseKeys = new Map(
    syncedAccounts.flatMap((a) => a.repos.map((r) => [canonicalKeyOf(r), r.fullName.toLowerCase()])),
  )

  // The first folder of each repo, also of the hidden and archived ones: those stay where they are
  const folderOf = new Map<string, string>()
  for (const f of folders) {
    if (baseKeys.has(f.canonicalKey) && !folderOf.has(f.canonicalKey)) folderOf.set(f.canonicalKey, f.folderName)
  }

  const repoKeys = new Map<string, string>()
  const usedKeys = new Set<string>()
  for (const canonicalKey of new Set([...folderOf.keys(), ...baseKeys.keys()])) {
    const baseKey = baseKeys.get(canonicalKey)!
    const key = usedKeys.has(baseKey) ? canonicalKey : baseKey
    usedKeys.add(key)
    repoKeys.set(canonicalKey, key)
  }

  const seenCanonical = new Set<string>()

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
      const canonicalKey = canonicalKeyOf(r)
      if (seenCanonical.has(canonicalKey)) continue
      seenCanonical.add(canonicalKey)

      const ref = { key: repoKeys.get(canonicalKey)!, repo: canonicalKey }
      if (r.isArchived || hiddenEntries.some((entry) => hidesRepo(entry, ref))) continue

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

  const usedFolders = new Set([...folderOf.values()].map((name) => name.toLowerCase()))
  return selected.map((t) => {
    const shortSeg = sanitizeMirrorSegment(t.name)
    const ownerSeg = sanitizeMirrorSegment(t.owner)
    const hostSeg = sanitizeMirrorSegment(t.host)
    const shortLower = shortSeg.toLowerCase()
    const ownerShort = `${ownerSeg}--${shortSeg}`
    const ownerShortLower = ownerShort.toLowerCase()
    const hostOwnerShort = `${hostSeg}--${ownerSeg}--${shortSeg}`

    let folderName: string
    const ownFolder = folderOf.get(t.canonicalKey)
    if (ownFolder) {
      folderName = ownFolder
    } else if (shortCounts.get(shortLower) === 1 && !usedFolders.has(shortLower)) {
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

/** The clones in the mirror, in the order of `scanWorkspace`. */
export async function listMirrorFolders(workspaceRoot: string): Promise<MirrorFolder[]> {
  const entries = await fs.readdir(workspaceRoot, { withFileTypes: true })
  const names = entries
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .map((e) => e.name)
    .sort()
  const folders = await runPool(names, CONCURRENCY, async (folderName): Promise<MirrorFolder | null> => {
    const dest = path.join(workspaceRoot, folderName)
    try {
      // Without its own `.git`, git would answer for a repo further up
      await fs.access(path.join(dest, '.git'))
      const { stdout } = await execFileAsync('git', ['-C', dest, 'remote', 'get-url', 'origin'], { timeout: 10_000 })
      const remote = parseRemoteUrl(stdout)
      return remote && { folderName, canonicalKey: `${remote.host}/${remote.owner}/${remote.repo}`.toLowerCase() }
    } catch {
      return null
    }
  })
  return folders.filter((f) => f !== null)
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
    const hidden = await getHiddenRepos()
    const syncedAccounts: Array<{ tokenEnv?: string; repos: MirrorCandidateRepo[] }> = []

    for (const acc of accounts) {
      const synced = await syncForgeAccount(acc)
      syncedAccounts.push({ tokenEnv: acc.tokenEnv, repos: synced.repos })
    }

    const targets = selectMirrorTargets(syncedAccounts, hidden, await listMirrorFolders(workspaceRoot))

    let cloned = 0
    let updated = 0
    let failed = 0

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
