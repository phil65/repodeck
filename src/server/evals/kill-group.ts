import type { ChildProcess } from 'node:child_process'

/** Signals a `detached` child and everything it started (`npx` and shells start the real program). */
export function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!child.pid) return
  try {
    process.kill(-child.pid, signal)
  } catch {
    // Already gone
  }
}
