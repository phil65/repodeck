/**
 * Lightweight shallow workspace mirror for server deployments (`REPODECK_MIRROR=1`).
 *
 * Keeps `--depth=1` clones of enabled forge repos (not archived, not hidden) under `REPODECK_ROOT`
 * so `.repodeck.toml` watchers, Copier drift, dependency graphs, and outdated direct
 * deps all work 24/7 on `phil65.cloud` without manual checkouts.
 */

import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { loadAccounts } from './accounts'
import { getWorkspaceRoot } from './config'
import { getHiddenRepoKeys } from './hidden-repos'
import { syncForgeAccount } from './forges'

const execFileAsync = promisify(execFile)

let mirrorInFlight: Promise<MirrorSyncSummary> | null = null

export interface MirrorSyncSummary {
  total: number
  cloned: number
  updated: number
  failed: number
  durationMs: number
}

function buildGitAuthArgs(repoUrl: string, tokenEnv?: string): string[] {
  try {
    const u = new URL(repoUrl)
    if (u.protocol !== 'https:') return []
    const host = u.hostname.toLowerCase()
    const explicitToken = tokenEnv ? process.env[tokenEnv]?.trim() : undefined
    const githubFallback =
      host === 'github.com'
        ? process.env.GITHUB_TOKEN?.trim() || process.env.GH_TOKEN?.trim()
        : undefined
    const token = explicitToken || githubFallback
    if (!token) return []
    const b64 = Buffer.from(`x-access-token:${token}`).toString('base64')
    return ['-c', `http.${u.origin}/.extraheader=AUTHORIZATION: basic ${b64}`]
  } catch {
    return []
  }
}

async function syncSingleRepo(
  workspaceRoot: string,
  name: string,
  repoUrl: string,
  tokenEnv: string | undefined,
  defaultBranch: string,
): Promise<'cloned' | 'updated' | 'failed'> {
  const safeName = path.basename(name)
  if (!safeName || safeName === '.' || safeName === '..') return 'failed'
  const dest = path.join(workspaceRoot, safeName)
  const cloneUrl = `${repoUrl.replace(/\/+$/, '')}.git`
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

    if (!hasGit) {
      await execFileAsync(
        'git',
        [...authArgs, 'clone', '--depth=1', '--single-branch', '--no-tags', cloneUrl, dest],
        { timeout: 60_000, env: gitEnv },
      )
      return 'cloned'
    }

    await execFileAsync(
      'git',
      [...authArgs, '-C', dest, 'fetch', '--depth=1', 'origin', defaultBranch],
      { timeout: 30_000, env: gitEnv },
    )
    await execFileAsync('git', ['-C', dest, 'reset', '--hard', 'FETCH_HEAD'], {
      timeout: 10_000,
      env: gitEnv,
    })
    return 'updated'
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
    resolved === '/data/mirror' ||
    resolved === '/data/workspace' ||
    process.env.REPODECK_MIRROR_FORCE === '1'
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
    const targets: Array<{
      name: string
      repoUrl: string
      tokenEnv?: string
      defaultBranch: string
    }> = []
    const seenNames = new Set<string>()
    const hidden = await getHiddenRepoKeys()

    for (const acc of accounts) {
      const synced = await syncForgeAccount(acc)
      for (const r of synced.repos) {
        if (r.isArchived || hidden.has(r.fullName.toLowerCase())) continue
        const key = r.name.toLowerCase()
        if (seenNames.has(key)) continue
        seenNames.add(key)
        targets.push({
          name: r.name,
          repoUrl: r.url,
          tokenEnv: acc.tokenEnv,
          defaultBranch: r.defaultBranch || 'main',
        })
      }
    }

    let cloned = 0
    let updated = 0
    let failed = 0
    const CONCURRENCY = 6

    for (let i = 0; i < targets.length; i += CONCURRENCY) {
      const batch = targets.slice(i, i + CONCURRENCY)
      const results = await Promise.all(
        batch.map((t) =>
          syncSingleRepo(workspaceRoot, t.name, t.repoUrl, t.tokenEnv, t.defaultBranch),
        ),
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
