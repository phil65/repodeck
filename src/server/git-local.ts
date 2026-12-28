import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { countUnpushedCommits, NO_OPTIONAL_LOCKS, runPool } from './workspace'
import { isServerMirrorMode, resolveRepoLocalPath } from './workspaces'
import type {
  GitActionResult,
  GitBranchInfo,
  GitChangedFile,
  GitCommitDetail,
  GitCommitNode,
  GitDiffHunk,
  GitDiffLine,
  GitFileDiff,
  GitFileStatusCode,
  GitRef,
  GitRepoState,
  GitStashDetail,
  GitStashEntry,
} from '../lib/git-types'

const execFileAsync = promisify(execFile)

const MAX_BUFFER = 16 * 1024 * 1024
const MAX_DIFF_CHARS = 350_000
const MAX_UNTRACKED_BYTES = 256 * 1024
const DEFAULT_CONTEXT_LINES = 4

function assertLocalGitAllowed() {
  if (isServerMirrorMode()) {
    throw new Error('Local Git workbench actions are disabled in server mirror mode.')
  }
}

async function resolveSafeRepoPath(repoKey: string): Promise<string> {
  assertLocalGitAllowed()
  const localPath = await resolveRepoLocalPath(repoKey)
  if (!localPath) {
    throw new Error(`Repository "${repoKey}" was not found in any enabled local workspace folder.`)
  }
  return localPath
}

function assertSafeRelativeFilePath(filePath: string): string {
  const cleaned = filePath.replace(/\\/g, '/').replace(/^\/+/, '')
  if (!cleaned || cleaned.split('/').includes('..')) {
    throw new Error(`Invalid relative file path: "${filePath}"`)
  }
  return cleaned
}

function assertSafeRefName(name: string): string {
  const trimmed = name.trim()
  if (
    !trimmed ||
    trimmed.startsWith('-') ||
    trimmed.includes('..') ||
    trimmed.includes('@{') ||
    /[\s~^:?*[\]\\]/.test(trimmed)
  ) {
    throw new Error(`Invalid git ref name: "${name}"`)
  }
  return trimmed
}

/** Settings of the user that change a diff's text, which is read and applied here. */
const PLAIN_DIFF = ['--no-ext-diff', '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/']

function withPlainDiff(args: string[]): string[] {
  const at = args.findIndex((arg) => !arg.startsWith('-'))
  if (args[at] !== 'diff' && args[at] !== 'show') return args
  return [...args.slice(0, at + 1), ...PLAIN_DIFF, ...args.slice(at + 1)]
}

async function runGit(
  cwd: string,
  args: string[],
  timeout = 20_000,
  encoding: 'utf8' | 'latin1' = 'utf8',
): Promise<{ stdout: string; stderr: string; exitCode: number; durationMs: number }> {
  const t0 = Date.now()
  try {
    const { stdout, stderr } = await execFileAsync('git', withPlainDiff(args), {
      cwd,
      timeout,
      encoding,
      maxBuffer: MAX_BUFFER,
      env: {
        ...process.env,
        ...NO_OPTIONAL_LOCKS,
        GIT_TERMINAL_PROMPT: '0',
        LC_ALL: 'C',
      },
    })
    return {
      stdout: stdout ?? '',
      stderr: stderr ?? '',
      exitCode: 0,
      durationMs: Date.now() - t0,
    }
  } catch (err: any) {
    return {
      stdout: typeof err?.stdout === 'string' ? err.stdout : '',
      stderr: typeof err?.stderr === 'string' ? err.stderr : err instanceof Error ? err.message : String(err),
      exitCode: typeof err?.code === 'number' ? err.code : 1,
      durationMs: Date.now() - t0,
    }
  }
}

/** For commands that get file names: git takes them as they are, not as patterns (`[slug].tsx`, `:x`). */
function runGitOnFiles(cwd: string, args: string[], encoding?: 'utf8' | 'latin1') {
  return runGit(cwd, ['--literal-pathspecs', ...args], undefined, encoding)
}

async function runGitWithStdin(
  cwd: string,
  args: string[],
  stdin: string | Buffer,
  timeout = 20_000,
): Promise<{ stdout: string; stderr: string; exitCode: number; durationMs: number }> {
  const t0 = Date.now()
  return new Promise((resolve) => {
    const child = spawn('git', args, {
      cwd,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        LC_ALL: 'C',
      },
    })
    let stdout = ''
    let stderr = ''
    let settled = false

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true
        child.kill('SIGTERM')
        resolve({
          stdout,
          stderr: `${stderr}\nCommand timed out after ${timeout}ms`.trim(),
          exitCode: 124,
          durationMs: Date.now() - t0,
        })
      }
    }, timeout)

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8')
    })
    child.on('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({
        stdout,
        stderr: err.message,
        exitCode: 1,
        durationMs: Date.now() - t0,
      })
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({
        stdout,
        stderr,
        exitCode: code ?? 0,
        durationMs: Date.now() - t0,
      })
    })

    child.stdin.write(stdin)
    child.stdin.end()
  })
}

function toActionResult(
  args: string[],
  res: { stdout: string; stderr: string; exitCode: number; durationMs: number },
): GitActionResult {
  const cmdDisplay = `git ${args.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' ')}`
  return {
    ok: res.exitCode === 0,
    command: cmdDisplay,
    stdout: res.stdout.trimEnd(),
    stderr: res.stderr.trimEnd(),
    exitCode: res.exitCode,
    durationMs: res.durationMs,
    ranAt: new Date().toISOString(),
  }
}

/** The result of an action that wasn't run, for the output log. */
function refusedAction(args: string[], reason: string): GitActionResult {
  return toActionResult(args, { stdout: '', stderr: reason, exitCode: 1, durationMs: 0 })
}

/** The refs in `%D` of `--decorate=full`: the full name tells a local `feat/x` from a remote branch. */
function parseDecorations(raw: string): GitRef[] {
  const refs: GitRef[] = []
  for (const part of raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)) {
    const [, prefix, ref] = part.match(/^(HEAD -> |tag: )?(.+)$/)!
    const name = ref!.replace(/^refs\/(heads|remotes|tags)\//, '')
    if (prefix === 'HEAD -> ' || ref === 'HEAD') refs.push({ name, kind: 'head', isCurrent: true })
    else if (prefix) refs.push({ name, kind: 'tag' })
    else if (ref!.startsWith('refs/heads/')) refs.push({ name, kind: 'local' })
    else if (!name.endsWith('/HEAD')) refs.push({ name, kind: 'remote' })
  }
  return refs
}

function normalizeStatusCode(ch: string): GitFileStatusCode | ' ' {
  switch (ch) {
    case 'M':
    case 'A':
    case 'D':
    case 'R':
    case 'C':
    case 'U':
    case 'T':
    case '?':
      return ch
    default:
      return ' '
  }
}

function parsePorcelainStatus(stdout: string): {
  branch: string
  isDetached: boolean
  upstream: string | null
  upstreamGone: boolean
  ahead: number
  behind: number
  files: GitChangedFile[]
} {
  let branch = 'HEAD'
  let isDetached = false
  let upstream: string | null = null
  let upstreamGone = false
  let ahead = 0
  let behind = 0
  const files: GitChangedFile[] = []

  // Porcelain v1 with -z: entries separated by NUL
  const tokens = stdout.split('\0')
  let i = 0
  while (i < tokens.length) {
    const entry = tokens[i]
    i++
    if (!entry) continue

    if (entry.startsWith('## ')) {
      const header = entry.slice(3).trim()
      if (header.startsWith('HEAD (no branch)') || header.startsWith('No commits yet')) {
        isDetached = header.startsWith('HEAD (no branch)')
        branch = isDetached ? 'HEAD (detached)' : header.replace(/^No commits yet on\s+/, '').split('...')[0]!
        continue
      }
      const dots = header.indexOf('...')
      if (dots >= 0) {
        branch = header.slice(0, dots).trim()
        const rest = header.slice(dots + 3)
        const bracketIdx = rest.indexOf(' [')
        if (bracketIdx >= 0) {
          upstream = rest.slice(0, bracketIdx).trim()
          const tracking = rest.slice(bracketIdx + 2, rest.lastIndexOf(']'))
          const aheadM = tracking.match(/ahead\s+(\d+)/)
          const behindM = tracking.match(/behind\s+(\d+)/)
          if (aheadM) ahead = Number(aheadM[1])
          if (behindM) behind = Number(behindM[1])
          upstreamGone = tracking === 'gone'
        } else {
          upstream = rest.trim()
        }
      } else {
        branch = header.split(' ')[0] || 'main'
      }
      continue
    }

    if (entry.length < 4) continue
    const x = normalizeStatusCode(entry[0])
    const y = normalizeStatusCode(entry[1])
    const filePath = entry.slice(3)
    let oldPath: string | undefined

    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      // With -z, rename/copy entry is followed by the original path token
      if (i < tokens.length && tokens[i]) {
        oldPath = tokens[i]
        i++
      }
    }

    const untracked = x === '?' && y === '?'
    const staged = !untracked && x !== ' '
    const unstaged = untracked || y !== ' '
    const primary: GitFileStatusCode = untracked ? '?' : y !== ' ' ? y : x !== ' ' ? x : 'M'

    files.push({
      path: filePath,
      oldPath,
      indexStatus: x,
      worktreeStatus: y,
      status: primary,
      staged,
      unstaged,
      untracked,
    })
  }

  return { branch, isDetached, upstream, upstreamGone, ahead, behind, files }
}

function parseLogOutput(stdout: string): GitCommitNode[] {
  const commits: GitCommitNode[] = []
  const records = stdout.split('\x1e')
  for (const rec of records) {
    const trimmed = rec.trim()
    if (!trimmed) continue
    const parts = trimmed.split('\x1f')
    if (parts.length < 8) continue
    const [oid, shortOid, parentsRaw, subject, body, authorName, authorEmail, committedAt, decRaw] = parts
    commits.push({
      oid: oid.trim(),
      shortOid: shortOid.trim(),
      parents: parentsRaw.trim() ? parentsRaw.trim().split(' ').filter(Boolean) : [],
      subject: subject ?? '',
      body: (body ?? '').trim(),
      authorName: authorName ?? '',
      authorEmail: authorEmail ?? '',
      committedAt: committedAt ?? '',
      refs: parseDecorations(decRaw ?? ''),
    })
  }
  return commits
}

export async function getGitRepoState(opts: {
  repoKey: string
  limit?: number
  skip?: number
  allBranches?: boolean
}): Promise<GitRepoState> {
  const localPath = await resolveSafeRepoPath(opts.repoKey)
  const limit = Math.min(Math.max(opts.limit ?? 150, 20), 500)
  const skip = Math.max(opts.skip ?? 0, 0)
  const allBranches = opts.allBranches ?? true

  const logArgs = [
    'log',
    ...(allBranches ? ['--all'] : ['HEAD']),
    '--topo-order',
    '--decorate=full',
    `-n`,
    String(limit + 1),
    ...(skip > 0 ? [`--skip=${skip}`] : []),
    '--pretty=format:%x1e%H%x1f%h%x1f%P%x1f%s%x1f%b%x1f%an%x1f%ae%x1f%aI%x1f%D',
  ]

  const [statusRes, logRes, headMsgRes] = await Promise.all([
    runGit(localPath, ['status', '--porcelain=v1', '-b', '-z', '-uall']),
    runGit(localPath, logArgs),
    runGit(localPath, ['log', '-1', '--pretty=%B']),
  ])

  // Without this check, a failed `git status` looks like a clean working tree
  if (statusRes.exitCode !== 0) {
    throw new Error(`git status failed: ${statusRes.stderr.trim() || `exit code ${statusRes.exitCode}`}`)
  }
  const parsedStatus = parsePorcelainStatus(statusRes.stdout)
  const allCommits = parseLogOutput(logRes.stdout)
  const hasMoreCommits = allCommits.length > limit
  const commits = hasMoreCommits ? allCommits.slice(0, limit) : allCommits

  const stagedCount = parsedStatus.files.filter((f) => f.staged).length
  const unstagedCount = parsedStatus.files.filter((f) => f.unstaged && !f.untracked).length
  const untrackedCount = parsedStatus.files.filter((f) => f.untracked).length

  return {
    repoKey: opts.repoKey,
    localPath,
    branch: parsedStatus.branch,
    isDetached: parsedStatus.isDetached,
    upstream: parsedStatus.upstream,
    upstreamGone: parsedStatus.upstreamGone,
    ahead: parsedStatus.upstreamGone ? await countUnpushedCommits(localPath) : parsedStatus.ahead,
    behind: parsedStatus.behind,
    workingFiles: parsedStatus.files,
    stagedCount,
    unstagedCount,
    untrackedCount,
    commits,
    hasMoreCommits,
    lastCommitMessage: headMsgRes.exitCode === 0 ? headMsgRes.stdout.trim() : null,
  }
}

export async function getGitCommitDetail(opts: { repoKey: string; oid: string }): Promise<GitCommitDetail> {
  const localPath = await resolveSafeRepoPath(opts.repoKey)
  const oid = assertSafeRefName(opts.oid)

  const [metaRes, statusRes, numstatRes] = await Promise.all([
    runGit(localPath, [
      'show',
      '-s',
      '--decorate=full',
      '--pretty=format:%x1e%H%x1f%h%x1f%P%x1f%s%x1f%b%x1f%an%x1f%ae%x1f%aI%x1f%D',
      oid,
    ]),
    runGit(localPath, ['diff-tree', '--no-commit-id', '--name-status', '-r', '-m', '--root', '-z', oid]),
    runGit(localPath, ['diff-tree', '--no-commit-id', '--numstat', '-r', '-m', '--root', '-z', oid]),
  ])

  const meta = parseLogOutput(metaRes.stdout)[0]
  if (!meta) {
    throw new Error(`Commit "${oid}" not found in ${opts.repoKey}`)
  }

  // Parse numstat map (path -> {additions, deletions})
  const statsMap = new Map<string, { additions: number | null; deletions: number | null }>()
  const numTokens = numstatRes.stdout.split('\0')
  let ni = 0
  while (ni < numTokens.length) {
    const tok = numTokens[ni]
    ni++
    if (!tok) continue
    const [addStr, delStr, maybePath] = tok.split('\t')
    let filePath = maybePath
    if (filePath === '') {
      // Rename in -z numstat: followed by oldPath then newPath
      ni++ // skip oldPath
      filePath = numTokens[ni] ?? ''
      ni++
    }
    if (filePath) {
      statsMap.set(filePath, {
        additions: addStr === '-' ? null : Number(addStr),
        deletions: delStr === '-' ? null : Number(delStr),
      })
    }
  }

  // Parse name-status -z
  const files: GitChangedFile[] = []
  const seenPaths = new Set<string>()
  const tokens = statusRes.stdout.split('\0')
  let i = 0
  while (i < tokens.length) {
    const statusTok = tokens[i]
    i++
    if (!statusTok) continue
    const code = normalizeStatusCode(statusTok[0])
    const effectiveCode: GitFileStatusCode = code === ' ' ? 'M' : code
    let filePath: string
    let oldPath: string | undefined
    if (effectiveCode === 'R' || effectiveCode === 'C') {
      oldPath = tokens[i] ?? ''
      i++
      filePath = tokens[i] ?? ''
      i++
    } else {
      filePath = tokens[i] ?? ''
      i++
    }
    if (!filePath || seenPaths.has(filePath)) continue
    seenPaths.add(filePath)
    const st = statsMap.get(filePath)
    files.push({
      path: filePath,
      oldPath,
      indexStatus: effectiveCode,
      worktreeStatus: ' ',
      status: effectiveCode,
      staged: false,
      unstaged: false,
      untracked: false,
      additions: st?.additions ?? null,
      deletions: st?.deletions ?? null,
    })
  }

  return {
    oid: meta.oid,
    shortOid: meta.shortOid,
    parents: meta.parents,
    subject: meta.subject,
    body: meta.body,
    authorName: meta.authorName,
    authorEmail: meta.authorEmail,
    committedAt: meta.committedAt,
    files,
  }
}

function parseUnifiedDiff(rawDiff: string, filePath: string): GitFileDiff {
  const truncated = rawDiff.length > MAX_DIFF_CHARS
  const text = truncated ? rawDiff.slice(0, MAX_DIFF_CHARS) : rawDiff
  const lines = text.split('\n')

  const patchHeader: string[] = []
  const hunks: GitDiffHunk[] = []
  let isBinary = false
  let oldPath: string | undefined
  let additions = 0
  let deletions = 0

  let currentHunk: GitDiffHunk | null = null
  let oldLine = 0
  let newLine = 0

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    // Ignore trailing empty string produced by trailing newline
    if (i === lines.length - 1 && line === '') continue

    if (line.startsWith('Binary files ') || line === 'GIT binary patch') {
      isBinary = true
      continue
    }

    if (line.startsWith('@@ ')) {
      const m = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/)
      const oldStart = m ? Number(m[1]) : 1
      const oldLines = m ? (m[2] !== undefined ? Number(m[2]) : 1) : 0
      const newStart = m ? Number(m[3]) : 1
      const newLines = m ? (m[4] !== undefined ? Number(m[4]) : 1) : 0
      oldLine = oldStart
      newLine = newStart
      currentHunk = {
        index: hunks.length,
        header: line,
        oldStart,
        oldLines,
        newStart,
        newLines,
        rawLines: [line],
        lines: [],
      }
      hunks.push(currentHunk)
      continue
    }

    if (!currentHunk) {
      if (line.startsWith('rename from ')) {
        oldPath = line.slice('rename from '.length)
      }
      patchHeader.push(line)
      continue
    }

    // Stop if another file diff somehow starts
    if (line.startsWith('diff --git ')) {
      break
    }

    currentHunk.rawLines.push(line)

    if (line.startsWith('+')) {
      additions++
      const dl: GitDiffLine = {
        kind: 'add',
        oldLine: null,
        newLine,
        content: line.slice(1),
      }
      newLine++
      currentHunk.lines.push(dl)
    } else if (line.startsWith('-')) {
      deletions++
      const dl: GitDiffLine = {
        kind: 'del',
        oldLine,
        newLine: null,
        content: line.slice(1),
      }
      oldLine++
      currentHunk.lines.push(dl)
    } else if (line.startsWith('\\')) {
      currentHunk.lines.push({
        kind: 'meta',
        oldLine: null,
        newLine: null,
        content: line,
      })
    } else {
      currentHunk.lines.push({
        kind: 'context',
        oldLine,
        newLine,
        content: line.startsWith(' ') ? line.slice(1) : line,
      })
      oldLine++
      newLine++
    }
  }

  return {
    path: filePath,
    oldPath,
    isBinary,
    isUntracked: false,
    truncated,
    patchHeader,
    hunks,
    additions,
    deletions,
  }
}

export async function getGitFileDiff(opts: {
  repoKey: string
  filePath: string
  /** If omitted, diffs the Working Tree (either unstaged or staged). */
  commitOid?: string | null
  staged?: boolean
  untracked?: boolean
  ignoreWhitespace?: boolean
  contextLines?: number
}): Promise<GitFileDiff> {
  const localPath = await resolveSafeRepoPath(opts.repoKey)
  const relPath = assertSafeRelativeFilePath(opts.filePath)
  const ctx = Math.min(Math.max(opts.contextLines ?? DEFAULT_CONTEXT_LINES, 1), 20)

  // Synthesize diff for untracked files directly from disk
  if (!opts.commitOid && opts.untracked && !opts.staged) {
    const abs = path.join(localPath, relPath)
    try {
      const buf = await fs.readFile(abs)
      const isBinary = buf.subarray(0, 8192).includes(0)
      if (isBinary) {
        return {
          path: relPath,
          isBinary: true,
          isUntracked: true,
          truncated: false,
          patchHeader: [],
          hunks: [],
          additions: 0,
          deletions: 0,
        }
      }
      const truncated = buf.length > MAX_UNTRACKED_BYTES
      const content = buf.subarray(0, MAX_UNTRACKED_BYTES).toString('utf8')
      const rawFileLines = content.split('\n')
      if (rawFileLines.length > 0 && rawFileLines[rawFileLines.length - 1] === '') {
        rawFileLines.pop()
      }
      const hunkLines: GitDiffLine[] = rawFileLines.map((line, idx) => ({
        kind: 'add',
        oldLine: null,
        newLine: idx + 1,
        content: line,
      }))
      const header = `@@ -0,0 +1,${rawFileLines.length} @@ (new untracked file)`
      return {
        path: relPath,
        isBinary: false,
        isUntracked: true,
        truncated,
        patchHeader: [
          `diff --git a/${relPath} b/${relPath}`,
          'new file mode 100644',
          '--- /dev/null',
          `+++ b/${relPath}`,
        ],
        hunks:
          hunkLines.length > 0
            ? [
                {
                  index: 0,
                  header,
                  oldStart: 0,
                  oldLines: 0,
                  newStart: 1,
                  newLines: rawFileLines.length,
                  rawLines: [header, ...rawFileLines.map((l) => `+${l}`)],
                  lines: hunkLines,
                },
              ]
            : [],
        additions: rawFileLines.length,
        deletions: 0,
      }
    } catch {
      return {
        path: relPath,
        isBinary: false,
        isUntracked: true,
        truncated: false,
        patchHeader: [],
        hunks: [],
        additions: 0,
        deletions: 0,
      }
    }
  }

  const wsArgs = opts.ignoreWhitespace ? ['-w'] : []
  let args: string[]
  if (opts.commitOid) {
    const oid = assertSafeRefName(opts.commitOid)
    args = ['show', `--format=`, `-U${ctx}`, '-m', ...wsArgs, oid, '--', relPath]
  } else if (opts.staged) {
    args = ['diff', '--cached', `-U${ctx}`, ...wsArgs, '--', relPath]
  } else {
    args = ['diff', `-U${ctx}`, ...wsArgs, '--', relPath]
  }

  const res = await runGitOnFiles(localPath, args)
  return parseUnifiedDiff(res.stdout, relPath)
}

export async function getGitBranches(repoKey: string): Promise<GitBranchInfo[]> {
  const localPath = await resolveSafeRepoPath(repoKey)

  const [branchRes, tagRes] = await Promise.all([
    runGit(localPath, [
      'for-each-ref',
      '--sort=-committerdate',
      '--format=%(refname)%1f%(refname:short)%1f%(HEAD)%1f%(objectname:short)%1f%(upstream:short)%1f%(upstream:track)%1f%(subject)%1f%(committerdate:iso-strict)',
      'refs/heads',
      'refs/remotes',
    ]),
    runGit(localPath, [
      'for-each-ref',
      '--sort=-creatordate',
      '--count=50',
      '--format=%(refname:short)%1f%(objectname:short)%1f%(subject)%1f%(creatordate:iso-strict)',
      'refs/tags',
    ]),
  ])

  const branches: GitBranchInfo[] = []
  for (const line of branchRes.stdout.split('\n')) {
    if (!line.trim()) continue
    const [fullRef, shortName, headMark, oid, upstream, track, subject, committedAt] = line.split('\x1f')
    if (!shortName || fullRef.endsWith('/HEAD') || shortName.endsWith('/HEAD')) continue
    const kind = fullRef.startsWith('refs/remotes/') ? 'remote' : 'local'
    const aheadM = (track ?? '').match(/ahead\s+(\d+)/)
    const behindM = (track ?? '').match(/behind\s+(\d+)/)
    branches.push({
      name: shortName,
      kind,
      isCurrent: headMark?.trim() === '*',
      oid: oid ?? '',
      upstream: upstream || null,
      upstreamGone: track === '[gone]',
      ahead: aheadM ? Number(aheadM[1]) : 0,
      behind: behindM ? Number(behindM[1]) : 0,
      subject: subject ?? '',
      committedAt: committedAt ?? '',
    })
  }

  await runPool(
    branches.filter((b) => b.upstreamGone),
    4,
    async (b) => {
      b.ahead = await countUnpushedCommits(localPath, `refs/heads/${b.name}`)
    },
  )

  for (const line of tagRes.stdout.split('\n')) {
    if (!line.trim()) continue
    const [shortName, oid, subject, committedAt] = line.split('\x1f')
    if (!shortName) continue
    branches.push({
      name: shortName,
      kind: 'tag',
      isCurrent: false,
      oid: oid ?? '',
      ahead: 0,
      behind: 0,
      subject: subject ?? '',
      committedAt: committedAt ?? '',
    })
  }

  return branches
}

// ── Write Actions ────────────────────────────────────────────────────────────

export async function stageGitFiles(repoKey: string, paths: string[]): Promise<GitActionResult> {
  const localPath = await resolveSafeRepoPath(repoKey)
  const safePaths = paths.map(assertSafeRelativeFilePath)
  const args = safePaths.length === 0 ? ['add', '-A'] : ['add', '--', ...safePaths]
  return toActionResult(args, await runGitOnFiles(localPath, args))
}

export async function unstageGitFiles(repoKey: string, paths: string[]): Promise<GitActionResult> {
  const localPath = await resolveSafeRepoPath(repoKey)
  const safePaths = paths.map(assertSafeRelativeFilePath)
  const args = safePaths.length === 0 ? ['reset', 'HEAD'] : ['reset', 'HEAD', '--', ...safePaths]
  return toActionResult(args, await runGitOnFiles(localPath, args))
}

export async function discardGitFile(repoKey: string, filePath: string, untracked: boolean): Promise<GitActionResult> {
  const localPath = await resolveSafeRepoPath(repoKey)
  const safePath = assertSafeRelativeFilePath(filePath)
  if (untracked) {
    const args = ['clean', '-f', '--', safePath]
    return toActionResult(args, await runGitOnFiles(localPath, args))
  }
  const args = ['checkout', '--', safePath]
  return toActionResult(args, await runGitOnFiles(localPath, args))
}

/**
 * The patch of a hunk with the bytes git has for it. The lines the client got were decoded as
 * UTF-8, where bytes of another encoding are all U+FFFD. Null when the file's diff no longer has
 * the hunk.
 */
async function readHunkPatch(
  localPath: string,
  relPath: string,
  hunkRawLines: string[],
  staged: boolean,
): Promise<Buffer | null> {
  const args = ['diff', ...(staged ? ['--cached'] : []), `-U${DEFAULT_CONTEXT_LINES}`, '--', relPath]
  const { stdout } = await runGitOnFiles(localPath, args, 'latin1')
  const bytes = stdout.split('\n')
  const text = Buffer.from(stdout, 'latin1').toString('utf8').split('\n')
  const start = text.findIndex((_, i) => hunkRawLines.every((line, j) => text[i + j] === line))
  if (start < 0) return null
  const header = bytes.slice(
    0,
    text.findIndex((line) => line.startsWith('@@ ')),
  )
  const hunk = bytes.slice(start, start + hunkRawLines.length)
  return Buffer.from(`${[...header, ...hunk].join('\n')}\n`, 'latin1')
}

export async function applyGitHunk(opts: {
  repoKey: string
  filePath: string
  patchHeader: string[]
  hunkRawLines: string[]
  action: 'stage' | 'unstage' | 'discard'
}): Promise<GitActionResult> {
  const localPath = await resolveSafeRepoPath(opts.repoKey)
  if (opts.patchHeader.length === 0 || opts.hunkRawLines.length === 0) {
    throw new Error('Cannot apply empty hunk patch.')
  }
  const relPath = assertSafeRelativeFilePath(opts.filePath)
  let patch: string | Buffer = `${[...opts.patchHeader, ...opts.hunkRawLines].join('\n')}\n`
  const args =
    opts.action === 'stage'
      ? ['apply', '--cached', '--unidiff-zero', '-']
      : opts.action === 'unstage'
        ? ['apply', '--cached', '--reverse', '--unidiff-zero', '-']
        : ['apply', '--reverse', '--unidiff-zero', '-']
  if (patch.includes('\uFFFD')) {
    const exact = await readHunkPatch(localPath, relPath, opts.hunkRawLines, opts.action === 'unstage')
    if (!exact) return refusedAction(args, `The diff of ${relPath} has changed since it was shown. Nothing was done.`)
    patch = exact
  }
  const res = await runGitWithStdin(localPath, args, patch)
  return toActionResult(args, res)
}

export async function commitGitChanges(opts: {
  repoKey: string
  message: string
  amend?: boolean
}): Promise<GitActionResult> {
  const localPath = await resolveSafeRepoPath(opts.repoKey)
  const msg = opts.message.trim()
  if (!msg) {
    throw new Error('Commit message cannot be empty.')
  }
  const args = opts.amend ? ['commit', '--amend', '-m', msg] : ['commit', '-m', msg]
  // Pre-commit hooks (prek/pytest/ruff) may take up to 2 minutes
  const res = await runGit(localPath, args, 120_000)
  return toActionResult(args, res)
}

export async function runGitRemoteOp(opts: {
  repoKey: string
  op: 'fetch' | 'pull' | 'push'
  setUpstream?: boolean
}): Promise<GitActionResult> {
  const localPath = await resolveSafeRepoPath(opts.repoKey)
  let args: string[]
  if (opts.op === 'fetch') {
    args = ['fetch', '--all', '--prune']
  } else if (opts.op === 'pull') {
    args = ['pull', '--ff-only']
  } else if (opts.setUpstream) {
    const brRes = await runGit(localPath, ['symbolic-ref', '--short', 'HEAD'])
    const branch = brRes.stdout.trim()
    args = branch ? ['push', '-u', 'origin', branch] : ['push']
  } else {
    args = ['push']
  }
  const res = await runGit(localPath, args, 60_000)
  return toActionResult(args, res)
}

function assertSafeStashRef(ref: string): string {
  const trimmed = ref.trim()
  if (!/^stash@\{\d+\}$/.test(trimmed)) {
    throw new Error(`Invalid stash ref: "${ref}"`)
  }
  return trimmed
}

export async function getGitStashes(repoKey: string, limit = 100): Promise<GitStashEntry[]> {
  const localPath = await resolveSafeRepoPath(repoKey)
  const cap = Math.min(Math.max(limit, 10), 500)
  const res = await runGit(localPath, [
    'stash',
    'list',
    `-n`,
    String(cap),
    '--pretty=format:%gd%x1f%H%x1f%h%x1f%gs%x1f%aI',
  ])
  if (res.exitCode !== 0) return []
  const out: GitStashEntry[] = []
  for (const line of res.stdout.split('\n')) {
    if (!line.trim()) continue
    const [ref, oid, shortOid, message, createdAt] = line.split('\x1f')
    if (!ref || !oid) continue
    out.push({
      ref: ref.trim(),
      oid: oid.trim(),
      shortOid: (shortOid ?? oid.slice(0, 7)).trim(),
      message: (message ?? '').trim(),
      createdAt: (createdAt ?? '').trim(),
    })
  }
  return out
}

export async function getGitStashDetail(repoKey: string, stashRef: string): Promise<GitStashDetail> {
  const localPath = await resolveSafeRepoPath(repoKey)
  const ref = assertSafeStashRef(stashRef)

  const [msgRes, statusRes, numstatRes] = await Promise.all([
    runGit(localPath, ['show', '-s', '--pretty=format:%gs', ref]),
    runGit(localPath, ['stash', 'show', '--include-untracked', '--name-status', ref]),
    runGit(localPath, ['stash', 'show', '--include-untracked', '--numstat', ref]),
  ])

  const statsMap = new Map<string, { additions: number | null; deletions: number | null }>()
  for (const line of numstatRes.stdout.split('\n')) {
    if (!line.trim()) continue
    const [addStr, delStr, ...rest] = line.split('\t')
    const filePath = rest.join('\t').trim()
    if (!filePath) continue
    statsMap.set(filePath, {
      additions: addStr === '-' ? null : Number(addStr),
      deletions: delStr === '-' ? null : Number(delStr),
    })
  }

  const files: GitChangedFile[] = []
  const seen = new Set<string>()
  for (const line of statusRes.stdout.split('\n')) {
    if (!line.trim()) continue
    const parts = line.split('\t')
    const code = normalizeStatusCode((parts[0] ?? 'M')[0] ?? 'M')
    const effectiveCode: GitFileStatusCode = code === ' ' ? 'M' : code
    const filePath = (parts[2] ?? parts[1] ?? '').trim()
    if (!filePath || seen.has(filePath)) continue
    seen.add(filePath)
    const st = statsMap.get(filePath)
    files.push({
      path: filePath,
      oldPath: parts[2] ? parts[1] : undefined,
      indexStatus: effectiveCode,
      worktreeStatus: ' ',
      status: effectiveCode,
      staged: false,
      unstaged: false,
      untracked: false,
      additions: st?.additions ?? null,
      deletions: st?.deletions ?? null,
    })
  }

  return {
    ref,
    message: msgRes.stdout.trim() || ref,
    files,
  }
}

export async function getGitStashFileDiff(opts: {
  repoKey: string
  stashRef: string
  filePath: string
  ignoreWhitespace?: boolean
}): Promise<GitFileDiff> {
  const localPath = await resolveSafeRepoPath(opts.repoKey)
  const ref = assertSafeStashRef(opts.stashRef)
  const relPath = assertSafeRelativeFilePath(opts.filePath)
  const wsArgs = opts.ignoreWhitespace ? ['-w'] : []
  // First try diffing against base commit (tracked changes); fall back to 3rd parent (untracked files)
  let res = await runGitOnFiles(localPath, ['diff', '-U4', ...wsArgs, `${ref}^1`, ref, '--', relPath])
  if (!res.stdout.trim()) {
    res = await runGitOnFiles(localPath, ['show', '--format=', '-U4', ...wsArgs, `${ref}^3`, '--', relPath])
  }
  return parseUnifiedDiff(res.stdout, relPath)
}

export async function createGitStash(opts: {
  repoKey: string
  message?: string
  includeUntracked?: boolean
}): Promise<GitActionResult> {
  const localPath = await resolveSafeRepoPath(opts.repoKey)
  const args = ['stash', 'push']
  if (opts.includeUntracked) args.push('-u')
  if (opts.message?.trim()) {
    args.push('-m', opts.message.trim())
  }
  return toActionResult(args, await runGit(localPath, args))
}

export async function applyGitStash(opts: {
  repoKey: string
  stashRef: string
  /** The stash shown at `stashRef`: positions move when another one is made or dropped. */
  oid: string
  action: 'apply' | 'pop' | 'drop'
}): Promise<GitActionResult> {
  const localPath = await resolveSafeRepoPath(opts.repoKey)
  const ref = assertSafeStashRef(opts.stashRef)
  const args = ['stash', opts.action, ref]
  const current = await runGit(localPath, ['rev-parse', '--verify', '--quiet', ref])
  if (current.stdout.trim() !== opts.oid) {
    return refusedAction(args, `The stash list has changed: ${ref} is no longer the stash shown. Nothing was done.`)
  }
  return toActionResult(args, await runGit(localPath, args))
}

/**
 * Generates a clean conventional-commit draft directly from the staged diff
 * (`git diff --cached --name-status` + `--numstat`) with zero external API calls.
 */
export async function draftGitCommitMessage(repoKey: string): Promise<{ message: string }> {
  const localPath = await resolveSafeRepoPath(repoKey)
  const [statusRes, numstatRes] = await Promise.all([
    runGit(localPath, ['diff', '--cached', '--name-status']),
    runGit(localPath, ['diff', '--cached', '--numstat']),
  ])

  const files: Array<{ status: string; path: string }> = []
  for (const line of statusRes.stdout.split('\n')) {
    if (!line.trim()) continue
    const parts = line.split('\t')
    const status = (parts[0] ?? 'M')[0] ?? 'M'
    const filePath = (parts[2] ?? parts[1] ?? '').trim()
    if (filePath) files.push({ status, path: filePath })
  }

  if (files.length === 0) {
    return { message: '' }
  }

  let totalAdd = 0
  let totalDel = 0
  for (const line of numstatRes.stdout.split('\n')) {
    const [a, d] = line.split('\t')
    if (a && a !== '-') totalAdd += Number(a) || 0
    if (d && d !== '-') totalDel += Number(d) || 0
  }

  const allDocs = files.every((f) => /\.(md|mdx|rst|txt)$/i.test(f.path) || f.path.startsWith('docs/'))
  const allTests = files.every(
    (f) => /(^|\/)(test|tests|__tests__)\//.test(f.path) || /\.(test|spec)\.[a-z]+$/i.test(f.path),
  )
  const allConfig = files.every((f) =>
    /^(package\.json|bun\.lock|pyproject\.toml|uv\.lock|Cargo\.toml|Cargo\.lock|tsconfig\.json|\.github\/)/.test(
      f.path,
    ),
  )
  const allAdded = files.every((f) => f.status === 'A')

  const type = allDocs
    ? 'docs'
    : allTests
      ? 'test'
      : allConfig
        ? 'chore'
        : allAdded
          ? 'feat'
          : totalDel > totalAdd * 1.5
            ? 'refactor'
            : 'feat'

  // Pick a concise scope from the most common top/second directory segment
  const scopeCounts = new Map<string, number>()
  for (const f of files) {
    const segs = f.path.split('/')
    const scope =
      segs.length >= 3 && (segs[0] === 'src' || segs[0] === 'packages' || segs[0] === 'crates')
        ? segs[1]!
        : segs.length >= 2
          ? segs[0]!
          : ''
    if (scope && !scope.startsWith('.')) {
      scopeCounts.set(scope, (scopeCounts.get(scope) ?? 0) + 1)
    }
  }
  const topScope = [...scopeCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0]
  const scopePart = topScope ? `(${topScope})` : ''

  const basenames = files.slice(0, 3).map((f) => path.basename(f.path))
  const subjectVerb = allAdded ? 'add' : files.every((f) => f.status === 'D') ? 'remove' : 'update'
  const subjectTarget =
    files.length === 1
      ? basenames[0]
      : files.length <= 3
        ? basenames.join(', ')
        : `${basenames.slice(0, 2).join(', ')} and ${files.length - 2} more files`

  const subject = `${type}${scopePart}: ${subjectVerb} ${subjectTarget}`
  if (files.length === 1) {
    return { message: subject }
  }
  const bullets = files.slice(0, 10).map((f) => `- ${f.status} ${f.path}`)
  if (files.length > 10) bullets.push(`- ...and ${files.length - 10} more files`)
  return { message: `${subject}\n\n${bullets.join('\n')}` }
}

export async function checkoutGitBranch(opts: {
  repoKey: string
  branch: string
  create?: boolean
  startPoint?: string
}): Promise<GitActionResult> {
  const localPath = await resolveSafeRepoPath(opts.repoKey)
  const name = assertSafeRefName(opts.branch)
  const args = opts.create
    ? opts.startPoint
      ? ['checkout', '-b', name, assertSafeRefName(opts.startPoint)]
      : ['checkout', '-b', name]
    : ['checkout', name]
  return toActionResult(args, await runGit(localPath, args))
}

export async function deleteGitBranch(opts: {
  repoKey: string
  branch: string
  force?: boolean
}): Promise<GitActionResult> {
  const localPath = await resolveSafeRepoPath(opts.repoKey)
  const name = assertSafeRefName(opts.branch)
  const args = ['branch', opts.force ? '-D' : '-d', name]
  return toActionResult(args, await runGit(localPath, args))
}
