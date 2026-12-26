export type GitRefKind = 'head' | 'local' | 'remote' | 'tag'

export interface GitRef {
  name: string
  kind: GitRefKind
  isCurrent?: boolean
}

export interface GitCommitNode {
  oid: string
  shortOid: string
  parents: string[]
  subject: string
  body: string
  authorName: string
  authorEmail: string
  committedAt: string
  refs: GitRef[]
}

export type GitFileStatusCode = 'M' | 'A' | 'D' | 'R' | 'C' | 'U' | 'T' | '?'

export interface GitChangedFile {
  path: string
  oldPath?: string
  indexStatus: GitFileStatusCode | ' '
  worktreeStatus: GitFileStatusCode | ' '
  status: GitFileStatusCode
  staged: boolean
  unstaged: boolean
  untracked: boolean
  additions?: number | null
  deletions?: number | null
}

export interface GitBranchInfo {
  name: string
  kind: 'local' | 'remote' | 'tag'
  isCurrent: boolean
  oid: string
  upstream?: string | null
  /** The upstream was deleted on the server; `ahead` counts the commits that are on no remote branch then */
  upstreamGone?: boolean
  ahead: number
  behind: number
  subject?: string
  committedAt?: string
}

export interface GitRepoState {
  repoKey: string
  localPath: string
  branch: string
  isDetached: boolean
  upstream: string | null
  /** The upstream was deleted on the server; `ahead` counts the commits that are on no remote branch then */
  upstreamGone: boolean
  ahead: number
  behind: number
  workingFiles: GitChangedFile[]
  stagedCount: number
  unstagedCount: number
  untrackedCount: number
  commits: GitCommitNode[]
  hasMoreCommits: boolean
  lastCommitMessage: string | null
}

export interface GitCommitDetail {
  oid: string
  shortOid: string
  parents: string[]
  subject: string
  body: string
  authorName: string
  authorEmail: string
  committedAt: string
  files: GitChangedFile[]
}

export interface GitDiffLine {
  kind: 'context' | 'add' | 'del' | 'meta'
  oldLine: number | null
  newLine: number | null
  content: string
}

export interface GitDiffHunk {
  index: number
  header: string
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  /** Raw unified diff lines starting with the @@ header (for hunk-level git apply) */
  rawLines: string[]
  lines: GitDiffLine[]
}

export interface GitFileDiff {
  path: string
  oldPath?: string
  isBinary: boolean
  isUntracked: boolean
  truncated: boolean
  /** Unified patch header lines (`diff --git ...`, `--- ...`, `+++ ...`) */
  patchHeader: string[]
  hunks: GitDiffHunk[]
  additions: number
  deletions: number
}

export interface GitActionResult {
  ok: boolean
  command: string
  stdout: string
  stderr: string
  exitCode: number
  durationMs: number
  ranAt: string
}

export interface GitStashEntry {
  ref: string
  oid: string
  shortOid: string
  message: string
  createdAt: string
}

export interface GitStashDetail {
  ref: string
  message: string
  files: GitChangedFile[]
}
