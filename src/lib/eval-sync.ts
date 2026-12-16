/**
 * The synced copy of eval results (docs/evals.md, "Remote"): names and folders shared by the
 * laptop side (`eval sync`) and the server side that reads it.
 */

export const SNAPSHOT_FILE = 'snapshot.json'
export const RUNS_DIR = 'runs'

/** An id as the experiment schema allows it (it names a folder): never `.`, `..` or a path. */
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

export function isIdSegment(value: string): boolean {
  return ID.test(value) && value.length <= 200
}

/** A folder name for a repo key or an experiment file: `phil65/formcad` gives `phil65_formcad`. */
export function syncFolderName(value: string): string {
  const name = value.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._-]+/, '')
  return name.slice(0, 120) || '_'
}

export interface SyncRunKey {
  taskId: string
  serverId: string
  variantId: string
  repeat: number
}

/** `<task>/<server>/<variant>/<repeat>`, the run's folder under `runs/` and its key in the snapshot; null: not a plain id. */
export function syncRunPath(key: SyncRunKey): string | null {
  const parts = [key.taskId, key.serverId, key.variantId]
  if (!parts.every(isIdSegment) || !Number.isInteger(key.repeat) || key.repeat < 1) return null
  return [...parts, String(key.repeat)].join('/')
}

const SECRET_FLAG = /(token|key|secret|passw|auth|credential|cookie)/i

/**
 * An agent's label (`agentpool serve-acp ./agents.yaml --agent x`) as it may leave the machine: the
 * value of a flag that sounds like a secret (`--api-key x`, `--token=x`) is masked, and the home
 * folder is `~`. Environments are never part of a label.
 */
export function redactCommandLine(label: string, home?: string): string {
  const words = label.split(' ')
  const out: string[] = []
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!
    const eq = /^(--?[A-Za-z0-9_-]+)=(.*)$/.exec(w)
    if (eq && SECRET_FLAG.test(eq[1]!)) {
      out.push(`${eq[1]}=***`)
    } else if (/^--?[A-Za-z0-9_-]+$/.test(w) && SECRET_FLAG.test(w) && i + 1 < words.length && !words[i + 1]!.startsWith('-')) {
      out.push(w, '***')
      i++
    } else {
      out.push(w)
    }
  }
  const text = out.join(' ')
  return home && home.length > 1 ? text.split(home).join('~') : text
}
