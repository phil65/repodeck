import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { readCache, writeCache } from '../src/server/cache'

describe('cache atomic writes (#99)', () => {
  const origCacheDir = process.env.REPODECK_CACHE_DIR
  let tmpDir = ''

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'repodeck-cache-test-'))
    process.env.REPODECK_CACHE_DIR = tmpDir
  })

  afterEach(async () => {
    if (origCacheDir === undefined) delete process.env.REPODECK_CACHE_DIR
    else process.env.REPODECK_CACHE_DIR = origCacheDir
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  test('concurrent writeCache calls for the same key never corrupt the cache or leave .tmp files', async () => {
    let corrupted = 0
    for (let round = 0; round < 40; round++) {
      const key = `watch_gh_rel_owner_repo_${round}`
      const payloads = Array.from({ length: 8 }, (_, i) => ({
        round,
        writer: i,
        pad: 'x'.repeat(i % 2 === 0 ? 5000 : 50),
      }))
      await Promise.all(payloads.map((p) => writeCache(key, p)))
      const entry = await readCache<{ round: number; writer: number; pad: string }>(key)
      if (!entry || entry.data.round !== round) {
        corrupted++
      }
    }
    expect(corrupted).toBe(0)

    const entries = await fs.readdir(tmpDir)
    expect(entries.filter((f) => f.endsWith('.tmp'))).toEqual([])
  })

  test('cleans up temporary file when rename fails', async () => {
    // Force fs.rename to fail (EISDIR) by placing a directory at the target cache path
    await fs.mkdir(path.join(tmpDir, 'blocked_key.json'))
    await writeCache('blocked_key', { hello: 'world' })

    const entries = await fs.readdir(tmpDir)
    expect(entries.filter((f) => f.endsWith('.tmp'))).toEqual([])
  })
})
