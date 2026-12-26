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

/** Collects a command's output and keeps its last `max` characters, where the summary and the errors are. */
export function outputTail(max: number): { append: (text: string) => void; toString: () => string } {
  let kept = ''
  let total = 0
  return {
    append(text) {
      total += text.length
      kept += text
      if (kept.length > 2 * max) kept = kept.slice(-max)
    },
    toString() {
      const end = kept.slice(-max).trim()
      const left = total - Math.min(total, max)
      return left > 0 ? `[... ${left.toLocaleString('en-US')} characters of output left out]\n${end}` : end
    },
  }
}

/** The last `max` characters of an output, with a line in front that says how much is missing. */
export function tailOf(output: string, max: number): string {
  const tail = outputTail(max)
  tail.append(output)
  return tail.toString()
}
