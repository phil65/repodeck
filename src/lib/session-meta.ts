/**
 * Pure helpers for the local activity sensor: Claude Code session metadata, `git worktree list`
 * output and mapping a working directory to a repo. No I/O here.
 */

/**
 * The only fields read from a session file. Message content, prompts, tool inputs and outputs are
 * never copied out of the parsed lines.
 */
export interface SessionMeta {
  sessionId: string | null
  cwd: string
  gitBranch: string | null
  entrypoint: string | null
  /** Earliest `timestamp` found in the head of the file */
  startedAt: string
}

const MAX_HEAD_LINES = 40

function str(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

/**
 * Reads the metadata from the first lines of a session `.jsonl` file. `complete` says whether
 * `head` is the whole file: if not, the last (possibly cut) line is skipped. Returns null until a
 * line with both `cwd` and `timestamp` is there.
 */
export function parseSessionHead(head: string, complete: boolean): SessionMeta | null {
  const lines = head.split('\n')
  if (!complete) lines.pop()
  let sessionId: string | null = null
  let cwd: string | null = null
  let gitBranch: string | null = null
  let entrypoint: string | null = null
  let startedAt: number | null = null
  let parsed = 0
  for (const raw of lines) {
    const line = raw.trim()
    if (!line) continue
    if (++parsed > MAX_HEAD_LINES) break
    let row: unknown
    try {
      row = JSON.parse(line)
    } catch {
      continue
    }
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue
    const r = row as Record<string, unknown>
    // Sub-agent lines carry their own context; the session is the main thread
    if (r.isSidechain === true) continue
    sessionId ??= str(r.sessionId)
    const ts = str(r.timestamp)
    if (ts) {
      const t = Date.parse(ts)
      if (!Number.isNaN(t) && (startedAt === null || t < startedAt)) startedAt = t
    }
    if (!cwd && str(r.cwd)) {
      cwd = str(r.cwd)
      gitBranch = str(r.gitBranch)
      entrypoint = str(r.entrypoint)
    }
  }
  if (!cwd || startedAt === null) return null
  return { sessionId, cwd, gitBranch, entrypoint, startedAt: new Date(startedAt).toISOString() }
}

export interface WorktreeEntry {
  path: string
  head: string | null
  branch: string | null
  bare: boolean
  prunable: boolean
}

/** Parses `git worktree list --porcelain`. The first entry is the main working tree. */
export function parseWorktreePorcelain(text: string): WorktreeEntry[] {
  const out: WorktreeEntry[] = []
  let cur: WorktreeEntry | null = null
  for (const line of text.split('\n')) {
    if (line.startsWith('worktree ')) {
      if (cur) out.push(cur)
      cur = { path: line.slice('worktree '.length), head: null, branch: null, bare: false, prunable: false }
    } else if (!cur) {
      continue
    } else if (line.startsWith('HEAD ')) {
      cur.head = line.slice(5)
    } else if (line.startsWith('branch ')) {
      cur.branch = line.slice(7).replace(/^refs\/heads\//, '')
    } else if (line === 'bare') {
      cur.bare = true
    } else if (line.startsWith('prunable')) {
      cur.prunable = true
    }
  }
  if (cur) out.push(cur)
  return out
}

function trimSlash(p: string): string {
  return p.length > 1 ? p.replace(/\/+$/, '') : p
}

function isInside(child: string, parent: string): boolean {
  return child === parent || child.startsWith(parent === '/' ? '/' : `${parent}/`)
}

export interface CwdRepoMatch {
  repoKey: string
  /** Worktree folder name when the cwd is in a worktree */
  worktree: string | null
}

/**
 * Maps a working directory to a repo: the deepest repo checkout or known worktree that contains
 * it wins. A cwd in `worktreeRoots/<name>` whose worktree is gone maps by name: `<name>` is a repo
 * folder name, or starts with one followed by `-` (`repodeck-timeline` → `repodeck`).
 */
export function mapCwdToRepo(
  cwd: string,
  repos: ReadonlyArray<{ repoKey: string; path: string }>,
  worktrees: ReadonlyArray<{ repoKey: string; path: string; name: string }> = [],
  worktreeRoots: ReadonlyArray<string> = [],
): CwdRepoMatch | null {
  const dir = trimSlash(cwd)
  let best: { len: number; match: CwdRepoMatch } | null = null
  for (const r of repos) {
    const p = trimSlash(r.path)
    if (isInside(dir, p) && (!best || p.length > best.len)) {
      best = { len: p.length, match: { repoKey: r.repoKey, worktree: null } }
    }
  }
  for (const w of worktrees) {
    const p = trimSlash(w.path)
    if (isInside(dir, p) && (!best || p.length > best.len)) {
      best = { len: p.length, match: { repoKey: w.repoKey, worktree: w.name } }
    }
  }
  if (best) return best.match

  for (const rootRaw of worktreeRoots) {
    const root = trimSlash(rootRaw)
    if (!dir.startsWith(`${root}/`)) continue
    const name = dir.slice(root.length + 1).split('/')[0]
    if (!name) continue
    let pick: { len: number; repoKey: string } | null = null
    for (const r of repos) {
      const folder = trimSlash(r.path).split('/').pop() ?? ''
      if (!folder) continue
      if ((name === folder || name.startsWith(`${folder}-`)) && (!pick || folder.length > pick.len)) {
        pick = { len: folder.length, repoKey: r.repoKey }
      }
    }
    if (pick) return { repoKey: pick.repoKey, worktree: name }
  }
  return null
}

/**
 * Time of the last entry of a reflog (`<old> <new> <name> <email> <unix seconds> <tz>\t<msg>`),
 * from the end of the file. Only the timestamp is read.
 */
export function lastReflogTime(tail: string): string | null {
  const lines = tail.split('\n').filter((l) => l.trim())
  for (let i = lines.length - 1; i >= 0; i--) {
    const head = lines[i]!.split('\t')[0]!
    const m = head.match(/>\s+(\d{9,})\s+[+-]\d{4}\s*$/)
    if (m) return new Date(Number(m[1]) * 1000).toISOString()
  }
  return null
}

/** `~/...` for paths under home, else the path itself. */
export function shortenHome(p: string, home: string): string {
  const h = trimSlash(home)
  if (h && h !== '/' && isInside(p, h)) return `~${p.slice(h.length)}`
  return p
}
