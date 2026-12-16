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

/** An agent as it may leave the machine: what it is and its model, no arguments (they can carry secrets). */
export function syncAgentLabel(agent: { type: string; model?: string; command?: string }): string {
  const who = agent.type === 'claude-code' ? 'Claude Code' : (agent.command ?? 'acp').split(/[\\/]/).pop() || 'acp'
  return agent.model ? `${who} · ${agent.model}` : who
}

/** A judge of a recorded batch: the name and version the agent reported, and its model. */
export function syncJudgeLabel(judge: { name?: string; version?: string; model?: string }): string {
  const who = [judge.name ?? 'judge', judge.version].filter(Boolean).join(' ')
  return judge.model ? `${who} (${judge.model})` : who
}

/** `OPENAI_API_KEY=...` (environment style, upper case) and `--api-key=...` */
const SECRET_ASSIGNMENT = /\b([A-Z0-9_]*(?:TOKEN|KEY|SECRET|PASSWORD|PASSWD|CREDENTIALS?|AUTH)[A-Z0-9_]*)=[^\s"'\\]+/g
const SECRET_FLAG = /(--?[a-z0-9-]*(?:token|api-key|apikey|secret|password)[a-z0-9-]*)=[^\s"'\\]+/g
/** A credential after an auth scheme: long, with a digit (so "Basic information" stays) */
const BEARER = /\b(Bearer|Basic)\s+(?=[A-Za-z0-9._~+/=-]*\d)[A-Za-z0-9._~+/=-]{12,}/g
const URL_USERINFO = /([a-z][a-z0-9+.-]*:\/\/)[^\s/@"'\\]+@/gi

/**
 * Text that leaves the machine (the serialized snapshot, digests and run files): the home folder
 * becomes `~`, and the obvious secret shapes are masked (`API_KEY=...`, `Bearer ...`, `user:pass@`
 * in URLs). A safety net, not a guarantee: labels and command lines are not sent at all
 * (`syncAgentLabel`), and tool inputs and outputs go as the agent saw them. JSON stays valid: no
 * match takes a quote or a backslash.
 */
export function scrubText(text: string, home?: string): string {
  const out = home && home.length > 1 ? text.split(home).join('~') : text
  return out
    .replace(SECRET_ASSIGNMENT, '$1=***')
    .replace(SECRET_FLAG, '$1=***')
    .replace(BEARER, '$1 ***')
    .replace(URL_USERINFO, '$1***@')
}

/**
 * A sync target: an absolute local folder, or `[user@]host:/path` (or `host:~/path`) over SSH. No rsync daemon
 * (`host::module`, `rsync://`), nothing that could pass for an option (`-x`, `user@-oProxy...`).
 */
export function isSyncTarget(target: string): boolean {
  if (/^\//.test(target)) return !target.includes('\n')
  const m = /^(?:([A-Za-z0-9._][A-Za-z0-9._-]*)@)?([A-Za-z0-9][A-Za-z0-9.-]*):([/~][^\n]*)$/.exec(target)
  return Boolean(m) && !target.includes('::') && !target.includes('rsync://')
}
