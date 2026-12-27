import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { getCacheDir } from './config'

interface CacheEnvelope<T> {
  savedAt: number
  etag?: string
  data: T
}

function safeKey(key: string): string {
  return key.replace(/[^a-zA-Z0-9._-]/g, '_')
}

async function ensureCacheDir(): Promise<string> {
  const dir = getCacheDir()
  await fs.mkdir(dir, { recursive: true })
  return dir
}

export async function readCache<T>(
  key: string,
  maxAgeMs?: number,
): Promise<{ data: T; etag?: string; savedAt: number; isFresh: boolean } | null> {
  try {
    const dir = getCacheDir()
    const filePath = path.join(dir, `${safeKey(key)}.json`)
    const raw = await fs.readFile(filePath, 'utf8')
    const parsed = JSON.parse(raw) as CacheEnvelope<T>
    const age = Date.now() - parsed.savedAt
    const isFresh = maxAgeMs === undefined ? true : age <= maxAgeMs
    return {
      data: parsed.data,
      etag: parsed.etag,
      savedAt: parsed.savedAt,
      isFresh,
    }
  } catch {
    return null
  }
}

export async function writeCache<T>(key: string, data: T, etag?: string): Promise<void> {
  let tmpPath: string | null = null
  try {
    const dir = await ensureCacheDir()
    const filePath = path.join(dir, `${safeKey(key)}.json`)
    tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
    const payload: CacheEnvelope<T> = {
      savedAt: Date.now(),
      etag,
      data,
    }
    await fs.writeFile(tmpPath, JSON.stringify(payload), 'utf8')
    await fs.rename(tmpPath, filePath)
  } catch {
    if (tmpPath) {
      await fs.unlink(tmpPath).catch(() => {})
    }
    // Non-fatal: cache write failure shouldn't break dashboard
  }
}
