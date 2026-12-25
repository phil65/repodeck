import fs from 'node:fs/promises'
import path from 'node:path'

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * Takes an exclusive PID lock file; a lock belonging to a process that is no longer
 * running is cleared and taken over.
 */
export async function acquirePidLock(
  lockFile: string,
  busyMessage: (pid: number) => string,
): Promise<() => Promise<void>> {
  await fs.mkdir(path.dirname(lockFile), { recursive: true })
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await fs.writeFile(lockFile, String(process.pid), { flag: 'wx' })
      return () => fs.rm(lockFile, { force: true })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
      const pid = Number((await fs.readFile(lockFile, 'utf8').catch(() => '')).trim())
      if (isProcessAlive(pid)) {
        throw new Error(busyMessage(pid), { cause: err })
      }
      await fs.rm(lockFile, { force: true })
    }
  }
  throw new Error(`can't take lock ${lockFile}`)
}

/** Lock path placed alongside an experiment's results folder (`results/<id>.lock`). */
export function experimentLockFile(resultsDir: string): string {
  return `${resultsDir}.lock`
}

/** Prevents two processes from running, judging, compacting, or building artifacts for the same experiment at once. */
export function acquireExperimentLock(resultsDir: string): Promise<() => Promise<void>> {
  return acquirePidLock(
    experimentLockFile(resultsDir),
    (pid) => `this experiment is being run or judged by another process (pid ${pid}); try again when it is done`,
  )
}
