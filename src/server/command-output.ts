import type { ChildProcess } from 'node:child_process'

/**
 * Calls `done` once, with the exit code (null after a signal), when the command ended and its output is
 * read. A process it left behind can hold the output open for good, so the rest of the output is
 * waited for `graceMs`, not until every process has closed it.
 */
export function onCommandEnd(child: ChildProcess, done: (code: number | null) => void, graceMs = 1000): void {
  let isDone = false
  const finish = (code: number | null) => {
    if (isDone) return
    isDone = true
    done(code)
  }
  child.on('close', finish)
  child.on('exit', (code) => {
    const timer = setTimeout(() => {
      child.stdout?.destroy()
      child.stderr?.destroy()
      finish(code)
    }, graceMs)
    child.on('close', () => clearTimeout(timer))
  })
}
