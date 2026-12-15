import type { EvalDigestFileOp, EvalDigestStep } from './eval-schema'

/**
 * Pure helpers over a run's digest (`digest.json`, made by `server/evals/digest.ts`), shared with
 * the browser: the small numbers of the flow and the file tree of the exploration view.
 */

/** Stronger first: a step that reads and writes a file shows as writing it. */
export const FILE_OP_RANK: readonly EvalDigestFileOp[] = ['delete', 'write', 'edit', 'read', 'search', 'list']

export function strongestOp(ops: Iterable<EvalDigestFileOp>): EvalDigestFileOp | null {
  const set = new Set(ops)
  return FILE_OP_RANK.find((op) => set.has(op)) ?? null
}

const CHANGES: ReadonlySet<EvalDigestFileOp> = new Set(['edit', 'write', 'delete'])

export interface FlowStats {
  /** Distinct paths the run touched */
  files: number
  /** Distinct files read before the first edit, write or delete; null: nothing was changed */
  readBeforeEdit: number | null
  /** Reads of a file that was read before */
  reReads: number
  /** Shell commands that failed, of all shell commands */
  failedShell: number
  shell: number
}

export function flowStats(steps: readonly Pick<EvalDigestStep, 'ok' | 'shell' | 'files'>[]): FlowStats {
  const touched = new Set<string>()
  const read = new Set<string>()
  let readBeforeEdit: number | null = null
  let reReads = 0
  let shell = 0
  let failedShell = 0
  for (const step of steps) {
    if (step.shell) {
      shell++
      if (!step.ok) failedShell++
    }
    const files = step.files ?? []
    // The reads of the step that makes the first change came before it
    for (const f of files) {
      touched.add(f.path)
      if (f.op !== 'read') continue
      if (read.has(f.path)) reReads++
      read.add(f.path)
    }
    if (readBeforeEdit === null && files.some((f) => CHANGES.has(f.op))) readBeforeEdit = read.size
  }
  return { files: touched.size, readBeforeEdit, reReads, failedShell, shell }
}

/** One row of the exploration tree: a folder or file, with the steps that touched it. */
export interface FileTreeRow {
  /** Full path (the key) */
  path: string
  /** What the row shows: the last segments, single-child folders folded in (`src/lib`) */
  label: string
  depth: number
  /** Has rows below it */
  folder: boolean
  /** Step indexes (into the digest's steps) that touched exactly this path, with the op */
  touches: { step: number; op: EvalDigestFileOp }[]
}

interface Node {
  name: string
  path: string
  children: Map<string, Node>
  touches: { step: number; op: EvalDigestFileOp }[]
}

/**
 * The files of a run as a compact tree: paths split at `/` (absolute ones under `/`), folders
 * with one child folded into one row, sorted with folders first.
 */
export function fileTree(steps: readonly Pick<EvalDigestStep, 'files'>[]): FileTreeRow[] {
  const root: Node = { name: '', path: '', children: new Map(), touches: [] }
  steps.forEach((step, index) => {
    for (const { path, op } of step.files ?? []) {
      const segments = path.split('/').filter((p) => p && p !== '.')
      // A pattern stays one row: `build/**/*.log` is `**/*.log` in `build`
      const glob = segments.findIndex((p) => /[*?[{]/.test(p))
      const parts = glob < 0 ? segments : [...segments.slice(0, glob), segments.slice(glob).join('/')]
      let node = path.startsWith('/') ? child(root, '/') : root
      for (const part of parts) node = child(node, part)
      // `.`: the run folder itself
      if (node === root) node = child(root, '.')
      node.touches.push({ step: index, op })
    }
  })
  const rows: FileTreeRow[] = []
  const walk = (node: Node, depth: number) => {
    const kids = [...node.children.values()].sort(
      (a, b) => Number(b.children.size > 0) - Number(a.children.size > 0) || a.name.localeCompare(b.name),
    )
    for (const kid of kids) {
      let row = kid
      let label = kid.name
      // A folder nobody touched with one folder in it is one row: `src/lib`
      while (row.touches.length === 0 && row.children.size === 1) {
        const [only] = row.children.values()
        if (only.children.size === 0) break
        row = only
        label = join(label, only.name)
      }
      rows.push({ path: row.path, label, depth, folder: row.children.size > 0, touches: row.touches })
      walk(row, depth + 1)
    }
  }
  walk(root, 0)
  return rows
}

function join(parent: string, name: string): string {
  if (!parent) return name
  return parent === '/' ? `/${name}` : `${parent}/${name}`
}

function child(node: Node, name: string): Node {
  let kid = node.children.get(name)
  if (!kid) {
    kid = { name, path: join(node.path, name), children: new Map(), touches: [] }
    node.children.set(name, kid)
  }
  return kid
}
