import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export function getWorkspaceRoot(): string {
  if (process.env.REPODECK_ROOT) {
    return path.resolve(process.env.REPODECK_ROOT)
  }
  const parent = path.resolve(process.cwd(), '..')
  if (fs.existsSync(path.join(parent, 'stacks.py')) || fs.existsSync(path.join(parent, 'agentpool'))) {
    return parent
  }
  const fallback = path.join(os.homedir(), 'dev', 'oss')
  if (fs.existsSync(fallback)) {
    return fallback
  }
  return parent
}

export function getCacheDir(): string {
  return process.env.REPODECK_CACHE_DIR ?? path.join(process.cwd(), '.repodeck-cache')
}

export function getConfiguredOwner(): string | null {
  return process.env.REPODECK_OWNER ?? null
}

/** Snapshot cache TTL in milliseconds (default 3 minutes) */
export const SNAPSHOT_TTL_MS = 3 * 60 * 1000
/** Repo detail cache TTL in milliseconds (default 60 seconds) */
export const DETAIL_TTL_MS = 60 * 1000
