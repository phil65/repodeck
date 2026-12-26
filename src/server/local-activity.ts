import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import {
  lastReflogTime,
  mapCwdToRepo,
  parseSessionHead,
  parseWorktreePorcelain,
  shortenHome,
} from '../lib/session-meta'
import { listEvalJobs } from './eval-editor'
import { runPool } from './workspace'
import { getEnabledWorkspaceRoots, isServerMirrorMode, listLocalRepoPaths } from './workspaces'
import type { SessionMeta } from '../lib/session-meta'
import type { ActivityItem, LocalActivitySnapshot, LocalWorktreeInfo } from '../lib/types'

/**
 * Local-only activity for the Activity tab's timeline: Claude Code sessions, worktrees and eval
 * jobs. Session files are read for metadata only (timestamp, cwd, gitBranch, sessionId,
 * entrypoint): message content, prompts, tool inputs and outputs never leave `parseSessionHead`.
 */

const execFileAsync = promisify(execFile)

const DAY_MS = 24 * 60 * 60 * 1000
const RANGE_MS = 7 * DAY_MS
/** A session whose file was written this recently counts as running */
export const SESSION_RUNNING_MS = 2 * 60 * 1000
const HEAD_BYTES = 64 * 1024
const HEAD_MAX_BYTES = 256 * 1024
const WORKTREE_TTL_MS = 30_000

function claudeProjectsDir(): string {
  return process.env.REPODECK_CLAUDE_PROJECTS_DIR ?? path.join(os.homedir(), '.claude', 'projects')
}

/**
 * Worktree folders by the workspace convention: `<parent>/.<root name>-worktrees` next to each
 * workspace root (`~/dev/oss` → `~/dev/.oss-worktrees`).
 */
export function worktreeRootsFor(workspaceRoots: string[]): string[] {
  return workspaceRoots.map((r) => path.join(path.dirname(r), `.${path.basename(r)}-worktrees`))
}

// ---------------------------------------------------------------------------------------------
// Session heads: the head of a session file never changes, so its metadata is read once.

interface HeadCacheEntry {
  meta: SessionMeta | null
  /** File size when `meta` was null: read again once it grew */
  size: number
  /** No metadata in the first HEAD_MAX_BYTES: the head can't change any more, never read again */
  final: boolean
}
const headCache: Map<string, HeadCacheEntry> = ((
  globalThis as { __repodeckSessionHeads?: Map<string, HeadCacheEntry> }
).__repodeckSessionHeads ??= new Map())

async function readHead(file: string, bytes: number): Promise<{ text: string; complete: boolean }> {
  const fh = await fs.open(file, 'r')
  try {
    const buf = Buffer.alloc(bytes)
    const { bytesRead } = await fh.read(buf, 0, bytes, 0)
    const { size } = await fh.stat()
    return { text: buf.subarray(0, bytesRead).toString('utf8'), complete: bytesRead >= size }
  } finally {
    await fh.close()
  }
}

async function sessionMeta(file: string, size: number): Promise<SessionMeta | null> {
  const cached = headCache.get(file)
  if (cached && (cached.meta || cached.final || cached.size === size)) return cached.meta
  let meta: SessionMeta | null = null
  let final = false
  for (const bytes of [HEAD_BYTES, HEAD_MAX_BYTES]) {
    const head = await readHead(file, bytes)
    meta = parseSessionHead(head.text, head.complete)
    if (meta || head.complete) break
    if (bytes === HEAD_MAX_BYTES) final = true
  }
  headCache.set(file, { meta, size, final })
  return meta
}

interface SessionFile {
  file: string
  size: number
  mtimeMs: number
}

async function listRecentSessionFiles(now: number): Promise<SessionFile[]> {
  const root = claudeProjectsDir()
  let dirs: string[]
  try {
    dirs = await fs.readdir(root)
  } catch {
    return []
  }
  const lists = await runPool(dirs, 8, async (d): Promise<SessionFile[]> => {
    const dir = path.join(root, d)
    let names: string[]
    try {
      names = await fs.readdir(dir)
    } catch {
      return []
    }
    // Only the top level: sub-agent transcripts live in `<session>/subagents/`
    const found: SessionFile[] = []
    for (const n of names) {
      if (!n.endsWith('.jsonl')) continue
      const file = path.join(dir, n)
      try {
        const st = await fs.stat(file)
        if (st.isFile() && now - st.mtimeMs <= RANGE_MS) {
          found.push({ file, size: st.size, mtimeMs: st.mtimeMs })
        }
      } catch {
        // gone meanwhile
      }
    }
    return found
  })
  // Newest first: a session resumed elsewhere is in two files, the newest one counts
  return lists.flat().sort((a, b) => b.mtimeMs - a.mtimeMs)
}

function formatSpan(ms: number): string {
  const min = Math.max(0, Math.round(ms / 60_000))
  if (min < 60) return `${min}m`
  const h = Math.floor(min / 60)
  if (h < 24) return `${h}h ${min % 60}m`
  return `${Math.floor(h / 24)}d ${h % 24}h`
}

function isTempDir(dir: string): boolean {
  const tmp = os.tmpdir()
  return dir === tmp || dir.startsWith(`${tmp}/`) || dir.startsWith('/tmp/') || dir.startsWith('/var/tmp/')
}

// ---------------------------------------------------------------------------------------------
// Worktrees

interface WorktreeRecord extends LocalWorktreeInfo {
  absPath: string
}

let worktreeCache: { expiresAt: number; key: string; list: WorktreeRecord[] } | null = null

async function readTail(file: string, bytes: number): Promise<string> {
  const fh = await fs.open(file, 'r')
  try {
    const { size } = await fh.stat()
    const len = Math.min(bytes, size)
    const buf = Buffer.alloc(len)
    await fh.read(buf, 0, len, size - len)
    return buf.toString('utf8')
  } finally {
    await fh.close()
  }
}

/**
 * Last HEAD change in a worktree (commit, checkout, reset): the time inside the last entry of its
 * reflog. File times are no good here: `git status` rewrites the index, and maintenance can touch
 * every reflog at once.
 */
async function worktreeLastChanged(worktreePath: string): Promise<string | null> {
  try {
    const dotGit = (await fs.readFile(path.join(worktreePath, '.git'), 'utf8')).trim()
    const m = dotGit.match(/^gitdir:\s*(.+)$/m)
    if (!m) return null
    const gitDir = path.resolve(worktreePath, m[1]!.trim())
    return lastReflogTime(await readTail(path.join(gitDir, 'logs', 'HEAD'), 4096))
  } catch {
    return null
  }
}

async function listWorktrees(
  repos: { repoKey: string; path: string }[],
): Promise<{ list: WorktreeRecord[]; failed: number }> {
  const key = repos.map((r) => r.path).join('|')
  if (worktreeCache && worktreeCache.key === key && worktreeCache.expiresAt > Date.now()) {
    return { list: worktreeCache.list, failed: 0 }
  }
  const home = os.homedir()
  let failed = 0
  const lists = await runPool(repos, 6, async (r): Promise<WorktreeRecord[]> => {
    let stdout: string
    try {
      ;({ stdout } = await execFileAsync('git', ['-C', r.path, 'worktree', 'list', '--porcelain'], {
        timeout: 5_000,
        maxBuffer: 1024 * 1024,
      }))
    } catch {
      failed++
      return []
    }
    // The first entry is the main working tree
    const extra = parseWorktreePorcelain(stdout)
      .slice(1)
      .filter((w) => !w.bare && !w.prunable)
    const baseCounts = new Map<string, number>()
    for (const w of extra) {
      const base = path.basename(w.path)
      baseCounts.set(base, (baseCounts.get(base) ?? 0) + 1)
    }
    const parentBaseCounts = new Map<string, number>()
    for (const w of extra) {
      const base = path.basename(w.path)
      if ((baseCounts.get(base) ?? 0) > 1) {
        const pair = `${path.basename(path.dirname(w.path))}/${base}`
        parentBaseCounts.set(pair, (parentBaseCounts.get(pair) ?? 0) + 1)
      }
    }
    const out: WorktreeRecord[] = []
    for (const w of extra) {
      const shortPath = shortenHome(w.path, home)
      const base = path.basename(w.path)
      let name = base
      if ((baseCounts.get(base) ?? 0) > 1) {
        const pair = `${path.basename(path.dirname(w.path))}/${base}`
        name = (parentBaseCounts.get(pair) ?? 0) === 1 ? pair : shortPath
      }
      out.push({
        repoKey: r.repoKey,
        name,
        path: shortPath,
        absPath: w.path,
        branch: w.branch,
        head: w.head ? w.head.slice(0, 7) : null,
        lastChangedAt: await worktreeLastChanged(w.path),
      })
    }
    return out
  })
  const list = lists.flat()
  // A listing with failures is used once but not kept: the next poll tries again
  if (failed === 0) worktreeCache = { expiresAt: Date.now() + WORKTREE_TTL_MS, key, list }
  return { list, failed }
}

// ---------------------------------------------------------------------------------------------

export async function collectLocalActivity(): Promise<LocalActivitySnapshot> {
  if (isServerMirrorMode()) throw new Error('Local activity is only collected on a local RepoDeck')
  const now = Date.now()
  const home = os.homedir()
  const errors: string[] = []

  const [repos, roots] = await Promise.all([listLocalRepoPaths(), getEnabledWorkspaceRoots()])
  const worktreeRoots = worktreeRootsFor(roots)

  const [listing, sessionFiles] = await Promise.all([
    listWorktrees(repos).catch((err) => {
      errors.push(`worktrees: ${err instanceof Error ? err.message : String(err)}`)
      return { list: [] as WorktreeRecord[], failed: 0 }
    }),
    listRecentSessionFiles(now),
  ])
  const worktrees = listing.list
  if (listing.failed > 0) errors.push(`git worktree list failed in ${listing.failed} repo(s)`)

  // Forget files that left the 7 days (or were deleted)
  const current = new Set(sessionFiles.map((f) => f.file))
  for (const file of headCache.keys()) if (!current.has(file)) headCache.delete(file)
  const worktreePaths = worktrees.map((w) => ({ repoKey: w.repoKey, path: w.absPath, name: w.name }))

  const items: ActivityItem[] = []

  // Claude Code sessions
  const metas = await runPool(sessionFiles, 8, async (f) => {
    try {
      return { f, meta: await sessionMeta(f.file, f.size) }
    } catch {
      return { f, meta: null }
    }
  })
  const seenSessions = new Set<string>()
  for (const { f, meta } of metas) {
    if (!meta) continue
    const sessionId = meta.sessionId ?? path.basename(f.file, '.jsonl')
    if (seenSessions.has(sessionId)) continue
    const match = mapCwdToRepo(meta.cwd, repos, worktreePaths, worktreeRoots)
    // Scratch sessions (eval runs and the like) outside every repo are noise
    if (!match && isTempDir(meta.cwd)) continue
    seenSessions.add(sessionId)
    const running = now - f.mtimeMs <= SESSION_RUNNING_MS
    const lastIso = new Date(f.mtimeMs).toISOString()
    const startMs = Date.parse(meta.startedAt)
    const where = shortenHome(meta.cwd, home)
    const branch = meta.gitBranch && meta.gitBranch !== 'HEAD' ? meta.gitBranch : null
    const via = meta.entrypoint && meta.entrypoint !== 'cli' ? ` (${meta.entrypoint})` : ''
    items.push({
      id: `session:${sessionId}`,
      kind: 'session',
      timestamp: lastIso,
      startTimestamp: meta.startedAt,
      endTimestamp: running ? null : lastIso,
      status: running ? 'running' : 'done',
      repoKey: match?.repoKey ?? null,
      repoFullName: match?.repoKey ?? where,
      accountId: null,
      actor: 'Claude Code',
      isBot: false,
      action: running ? 'Claude session · active' : 'Claude session',
      title: `Claude Code session${via}`,
      subtitle: `${where} · ${formatSpan(f.mtimeMs - startMs)} · ${sessionId.slice(0, 8)}`,
      url: null,
      ref: branch,
      // Unmapped sessions are grouped by folder in the "other" lane
      worktree: match ? match.worktree : where,
      tone: running ? 'violet' : 'neutral',
      source: 'local',
    })
  }

  // Worktrees: a mark at their last change
  for (const w of worktrees) {
    if (!w.lastChangedAt) continue
    const t = Date.parse(w.lastChangedAt)
    if (Number.isNaN(t) || now - t > RANGE_MS) continue
    items.push({
      id: `worktree:${w.repoKey}:${w.path}`,
      kind: 'worktree',
      timestamp: w.lastChangedAt,
      repoKey: w.repoKey,
      repoFullName: w.repoKey,
      accountId: null,
      actor: 'git',
      isBot: false,
      action: 'worktree changed',
      title: `worktree ${w.name}`,
      subtitle: `${w.path}${w.head ? ` · ${w.head}` : ''}`,
      url: null,
      ref: w.branch,
      worktree: w.name,
      tone: 'neutral',
      source: 'local',
    })
  }

  // Eval jobs started from the Evals tab (in this server process)
  for (const job of listEvalJobs()) {
    const running = job.exitCode === null
    const end = job.endedAt ?? (running ? null : job.startedAt)
    if (!running && end && now - Date.parse(end) > RANGE_MS) continue
    items.push({
      id: `eval:${job.repoKey}::${job.file}::${job.startedAt}`,
      kind: 'eval',
      timestamp: end ?? new Date(now).toISOString(),
      startTimestamp: job.startedAt,
      endTimestamp: end,
      status: running ? 'running' : 'done',
      repoKey: job.repoKey,
      repoFullName: job.repoKey,
      accountId: null,
      actor: 'RepoDeck',
      isBot: false,
      action: running ? 'eval running' : job.exitCode === 0 ? 'eval finished' : `eval exited ${job.exitCode}`,
      title: `Eval ${job.file}`,
      url: null,
      tone: running ? 'violet' : job.exitCode === 0 ? 'success' : 'danger',
      source: 'local',
    })
  }

  items.sort((a, b) => b.timestamp.localeCompare(a.timestamp))
  return {
    generatedAt: new Date(now).toISOString(),
    items,
    worktrees: worktrees.map(({ absPath: _abs, ...w }) => w),
    sessionsScanned: sessionFiles.length,
    errors,
  }
}
