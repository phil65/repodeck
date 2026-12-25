import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { z } from 'zod'

const STALE_LOCK_MS = 30_000
const LOCK_TIMEOUT_MS = 8_000

/** In-process serialization queues keyed by resolved file path */
const inProcessQueues = new Map<string, Promise<unknown>>()

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function acquireLockFile(lockPath: string): Promise<() => Promise<void>> {
  const dir = path.dirname(lockPath)
  await fs.mkdir(dir, { recursive: true })
  const deadline = Date.now() + LOCK_TIMEOUT_MS

  while (true) {
    try {
      const handle = await fs.open(lockPath, 'wx', 0o600)
      await handle.writeFile(`${process.pid} ${Date.now()}\n`, 'utf8')
      await handle.close()
      return async () => {
        await fs.unlink(lockPath).catch(() => {})
      }
    } catch (err: any) {
      if (err?.code !== 'EEXIST') throw err

      // Check for stale lock from a crashed process
      try {
        const st = await fs.stat(lockPath)
        if (Date.now() - st.mtimeMs > STALE_LOCK_MS) {
          await fs.unlink(lockPath).catch(() => {})
          continue
        }
      } catch {
        // Lock disappeared between open and stat; retry immediately
        continue
      }

      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for store lock: ${lockPath}`, { cause: err })
      }
      await sleep(15 + Math.floor(Math.random() * 25))
    }
  }
}

/**
 * Serializes read-modify-write operations on `filePath` both within the current
 * process and across processes (e.g. web UI + stdio MCP server).
 */
export async function withFileLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
  const key = path.resolve(filePath)
  const prev = inProcessQueues.get(key) ?? Promise.resolve()

  let releaseInProcess!: () => void
  const gate = new Promise<void>((resolve) => {
    releaseInProcess = resolve
  })
  const tail = prev.then(
    () => gate,
    () => gate,
  )
  inProcessQueues.set(key, tail)

  try {
    await prev.catch(() => {})
    const releaseDiskLock = await acquireLockFile(`${key}.lock`)
    try {
      return await fn()
    } finally {
      await releaseDiskLock()
    }
  } finally {
    releaseInProcess()
    if (inProcessQueues.get(key) === tail) {
      inProcessQueues.delete(key)
    }
  }
}

export async function atomicWriteJson(filePath: string, payload: unknown, opts?: { mode?: number }): Promise<void> {
  const dir = path.dirname(filePath)
  await fs.mkdir(dir, { recursive: true })
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
  const text = JSON.stringify(payload, null, 2) + '\n'
  await fs.writeFile(tmpPath, text, opts?.mode !== undefined ? { encoding: 'utf8', mode: opts.mode } : 'utf8')
  await fs.rename(tmpPath, filePath)
}

export interface ReadListStoreResult<T> {
  exists: boolean
  items: T[]
  invalidItems: unknown[]
  parseError: boolean
  droppedCount: number
}

async function backupCorruptFile(filePath: string): Promise<void> {
  try {
    const bakPath = `${filePath}.corrupt.${Date.now()}.bak`
    await fs.copyFile(filePath, bakPath)
  } catch {
    // non-fatal
  }
}

/**
 * Reads a JSON store of shape `{ [wrapperKey]: T[] }`, validating records one by
 * one so a single invalid entry never drops the rest of the file.
 */
export async function readValidatedListStore<T>(
  filePath: string,
  wrapperKey: string,
  itemSchema: z.ZodType<T>,
  opts?: { backupOnCorrupt?: boolean },
): Promise<ReadListStoreResult<T>> {
  let raw: string
  try {
    raw = await fs.readFile(filePath, 'utf8')
  } catch (err: any) {
    if (err?.code === 'ENOENT') {
      return { exists: false, items: [], invalidItems: [], parseError: false, droppedCount: 0 }
    }
    throw err
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    if (opts?.backupOnCorrupt) await backupCorruptFile(filePath)
    return { exists: true, items: [], invalidItems: [], parseError: true, droppedCount: 0 }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    if (opts?.backupOnCorrupt) await backupCorruptFile(filePath)
    return { exists: true, items: [], invalidItems: [], parseError: true, droppedCount: 0 }
  }

  const rawList = (parsed as Record<string, unknown>)[wrapperKey]
  if (!Array.isArray(rawList)) {
    if (opts?.backupOnCorrupt) await backupCorruptFile(filePath)
    return { exists: true, items: [], invalidItems: [], parseError: true, droppedCount: 0 }
  }

  const items: T[] = []
  const invalidItems: unknown[] = []
  for (const entry of rawList) {
    const res = itemSchema.safeParse(entry)
    if (res.success) {
      items.push(res.data)
    } else {
      invalidItems.push(entry)
    }
  }

  return { exists: true, items, invalidItems, parseError: false, droppedCount: invalidItems.length }
}

const idOf = (entry: unknown): unknown => (entry as { id?: unknown } | null)?.id

/**
 * Locked, atomic read-modify-write for a list JSON store `{ [wrapperKey]: T[] }`.
 * If the existing file is unparseable JSON, backs it up before writing.
 */
export async function updateValidatedListStore<T, R>(
  filePath: string,
  wrapperKey: string,
  itemSchema: z.ZodType<T>,
  mutator: (current: T[]) => { next: T[]; result: R; skipWrite?: boolean },
  opts?: { mode?: number },
): Promise<R> {
  return withFileLock(filePath, async () => {
    const loaded = await readValidatedListStore(filePath, wrapperKey, itemSchema, {
      backupOnCorrupt: true,
    })
    const { next, result, skipWrite } = mutator([...loaded.items])
    if (!skipWrite) {
      // An entry that was saved again under its id replaces the unreadable one
      const ids = new Set(next.map(idOf))
      const kept = loaded.invalidItems.filter((entry) => idOf(entry) === undefined || !ids.has(idOf(entry)))
      await atomicWriteJson(filePath, { [wrapperKey]: [...next, ...kept] }, { mode: opts?.mode })
    }
    return result
  })
}
