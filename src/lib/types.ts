import { z } from 'zod'

export type ForgeKind = 'github' | 'gitlab' | 'gitea' | 'gitly' | 'gitcafe'

export type TechTag = 'python' | 'rust' | 'ts' | 'py+rs' | 'rs+ts' | 'blood' | 'other'

export type CiState = 'SUCCESS' | 'FAILURE' | 'PENDING' | 'ERROR' | 'EXPECTED' | 'NONE'

export interface ForgeAccountConfig {
  id: string
  label: string
  url: string
  forge?: ForgeKind
  baseUrl?: string
  /** Optional environment variable name holding the token (never stores secrets on disk) */
  tokenEnv?: string
  enabled: boolean
}

export interface ForgeAccountStatus {
  id: string
  label: string
  url: string
  forge: ForgeKind
  host: string
  owner: string
  enabled: boolean
  repoCount: number
  error: string | null
  tokenEnv?: string
  baseUrl?: string
}

export interface WorkflowSuiteInfo {
  id: number
  workflowName: string
  runNumber: number
  status: string
  conclusion: string | null
  url: string
  updatedAt: string
  /** When the run started (GitHub `run_started_at`), if the forge says */
  startedAt?: string | null
  /** When the run finished, if the forge says */
  completedAt?: string | null
  /** The branch the run ran on */
  branch?: string | null
}

export interface PullRequestSummary {
  repoFullName: string
  repoKey: string
  number: number
  title: string
  url: string
  isDraft: boolean
  isBot: boolean
  updatedAt: string
  author: string
  reviewDecision: string | null
  ciState: CiState
}

export interface IssueSummary {
  repoFullName: string
  repoKey: string
  number: number
  title: string
  url: string
  updatedAt: string
  author: string
  labels: Array<{ name: string; color: string }>
}

export interface ReleaseInfo {
  tagName: string
  name: string | null
  publishedAt: string
  url: string
  isPrerelease: boolean
  commitOid: string | null
  committedDate: string | null
}

export interface LocalGitInfo {
  folderName: string
  localPath: string
  branch: string
  isDetached: boolean
  /** Null when `git status` failed: `statusError` says why, and branch, ahead and behind are not known */
  dirtyCount: number | null
  statusError?: string
  ahead: number
  behind: number
  hasUpstream: boolean
  /** The upstream was deleted on the server; `ahead` counts the commits that are on no remote branch then */
  upstreamGone?: boolean
  isRetired: boolean
}

export interface CommitSummary {
  oid: string
  shortOid: string
  headline: string
  committedDate: string
  author: string
  url: string
}

export interface AgentSetupFile {
  /** Path relative to the repo root */
  path: string
  lines: number
  /** Repo-relative target when the file is a symlink */
  linkTo: string | null
}

export interface AgentSkill {
  name: string
  description: string | null
  /** Repo-relative path of its SKILL.md */
  path: string
  /** Folders it was found in: `.agents/skills`, `.claude/skills`, or `skills` (published) */
  locations: string[]
}

export interface AgentMcpServer {
  name: string
  transport: string
  /** Command name or URL host; never args, env, headers or paths, which can hold secrets */
  target: string | null
}

/** Files that set a repo up for coding agents, by conventions most agents share. */
export interface AgentSetup {
  instructions: AgentSetupFile[]
  skills: AgentSkill[]
  mcpServers: AgentMcpServer[]
  plans: AgentSetupFile[]
  /** Places where agents would see nothing, or different things */
  warnings: string[]
}

/** The MCP server a repo provides, from its `server.json` (MCP Registry format) */
export interface PublishedMcpServer {
  /** Null if the file can't be read, see `problem` */
  name: string | null
  title: string | null
  description: string | null
  version: string | null
  /** Where it comes from: `npm: app`, or the host of a remote server; never arguments or URL paths */
  endpoints: Array<{ transport: string; target: string | null }>
  /** The file can't be read, or its version is not the package's */
  problem: string | null
}

export interface RepoRecord {
  /** Canonical lowercase key: `owner/repo` (or `host/owner/repo` on cross-host collision) */
  key: string
  /** Forge provider kind */
  forge: ForgeKind
  /** Configured account ID this repo belongs to */
  accountId: string
  accountLabel: string
  /** Forge host, e.g. github.com, codeberg.org, gitlab.com */
  host: string
  /** Owner/name on the forge (original casing) */
  fullName: string
  name: string
  owner: string
  url: string
  description: string | null
  isPrivate: boolean
  isArchived: boolean
  /** Hidden by hand in RepoDeck (`hidden-repos.json`); set when a snapshot is read */
  isHidden: boolean
  pushedAt: string | null
  primaryLanguage: { name: string; color: string | null } | null
  languages: Array<{ name: string; color: string | null }>
  topics: string[]

  /** Derived classification */
  tech: TechTag
  manifests: Array<'pyproject' | 'cargo' | 'package.json' | 'blood'>
  stacks: string[]

  /** Dependency edges (keys of other RepoRecords) */
  requiredDeps: string[]
  optionalDeps: string[]
  usedBy: string[]
  optionalUsedBy: string[]

  /** GitHub live activity */
  defaultBranch: string | null
  headCommit: CommitSummary | null
  ciState: CiState
  workflows: WorkflowSuiteInfo[]
  latestRelease: ReleaseInfo | null
  /** Number of commits on default branch since latestRelease tag (null if no release) */
  unreleasedCommits: number | null
  unreleasedCapped: boolean
  openPrCount: number
  openPrs: PullRequestSummary[]
  openIssueCount: number
  openIssues: IssueSummary[]

  /** Local workspace state (null if not cloned in workspace root) */
  local: LocalGitInfo | null
  /** Null if not cloned in workspace root */
  agentSetup: AgentSetup | null
  /** Null if the repo has no MCP `server.json`, or is not cloned in workspace root */
  publishedMcp: PublishedMcpServer | null
}

export interface StackSummary {
  id: string
  label: string
  rootKey: string | null
  repoKeys: string[]
}

export interface RateLimitInfo {
  limit: number
  remaining: number
  cost: number
  resetAt: string
}

export interface WorkspaceFolderConfig {
  id: string
  label: string
  path: string
  enabled: boolean
}

export interface WorkspaceFolderStatus extends WorkspaceFolderConfig {
  exists: boolean
  gitRepoCount: number
}

export interface DashboardSnapshot {
  generatedAt: string
  workspaceRoot: string
  workspaceFolders: WorkspaceFolderStatus[]
  isServerMirror: boolean
  githubUser: string | null
  githubError: string | null
  accounts: ForgeAccountStatus[]
  rateLimit: RateLimitInfo | null
  fromCache: boolean
  stacks: StackSummary[]
  repos: RepoRecord[]
}

export interface WorkflowRunDetail {
  id: number
  name: string
  runNumber: number
  event: string
  status: string
  conclusion: string | null
  headBranch: string
  headSha: string
  url: string
  createdAt: string
  updatedAt: string
  displayTitle: string
}

export interface RepoDetail {
  fullName: string
  workflowRuns: WorkflowRunDetail[]
  unreleasedCommits: CommitSummary[]
  /** Null when the comparison failed */
  unreleasedTotal: number | null
  recentReleases: ReleaseInfo[]
  /** Why a part could not be read; its list is empty then */
  errors: { workflowRuns?: string; unreleased?: string; releases?: string }
  fetchedAt: string
}

export const dashboardViewSchema = z.enum([
  'overview',
  'activity',
  'git',
  'quota',
  'graph',
  'deps',
  'watchers',
  'prs',
  'ci',
  'releases',
  'issues',
  'evals',
])
export type DashboardView = z.infer<typeof dashboardViewSchema>

export type ActivityEventKind =
  | 'commit'
  | 'release'
  | 'pr'
  | 'issue'
  | 'comment'
  | 'ci'
  | 'branch'
  | 'agent_run'
  | 'social'
  /** A Claude Code session (local instance only) */
  | 'session'
  /** An eval job started from the Evals tab (local instance only) */
  | 'eval'
  /** A worktree's last change (local instance only) */
  | 'worktree'

/** For items with a duration: `running`/`queued` items have no `endTimestamp` yet. */
export type ActivityRunStatus = 'running' | 'queued' | 'done'

export interface ActivityCommitItem {
  sha: string
  message: string
  url: string
}

export interface ActivityItem {
  id: string
  kind: ActivityEventKind
  timestamp: string
  repoKey: string | null
  repoFullName: string
  accountId: string | null
  actor: string
  isBot: boolean
  action: string
  title: string
  subtitle?: string | null
  url: string | null
  ref?: string | null
  tone?: 'neutral' | 'success' | 'warning' | 'danger' | 'info' | 'violet'
  commits?: ActivityCommitItem[]
  runId?: string
  /** Items with a duration (CI runs, sessions, agent runs, evals) start here; `timestamp` is their last change */
  startTimestamp?: string | null
  /** End of the duration; null while it is still going */
  endTimestamp?: string | null
  status?: ActivityRunStatus
  /** Folder name of the worktree the item happened in (local items) */
  worktree?: string | null
  source: 'github_events' | 'github_runs' | 'snapshot' | 'agent_runs' | 'local'
}

export interface LocalWorktreeInfo {
  repoKey: string
  /** Folder name of the worktree */
  name: string
  /** Home-relative path (`~/...`) */
  path: string
  branch: string | null
  head: string | null
  lastChangedAt: string | null
}

/** Local-only activity (Claude Code sessions, worktrees, eval jobs); never built in mirror mode. */
export interface LocalActivitySnapshot {
  generatedAt: string
  items: ActivityItem[]
  worktrees: LocalWorktreeInfo[]
  sessionsScanned: number
  errors: string[]
}

export interface ActivitySnapshot {
  generatedAt: string
  fromCache: boolean
  events: ActivityItem[]
  githubEventsCount: number
  githubError: string | null
  /** Repos whose CI runs of the last 7 days are not all in `events` */
  missingRuns: MissingRuns[]
}

export interface MissingRuns {
  repoKey: string
  /** Runs created before this time are missing; null when none could be loaded */
  before: string | null
}

export const focusDirectionSchema = z.enum(['both', 'upstream', 'downstream'])
export type FocusDirection = z.infer<typeof focusDirectionSchema>

export const attentionFilterSchema = z.enum([
  'failing',
  'unreleased',
  'outdated',
  'prs',
  'issues',
  'dirty',
  'behind',
  'agents',
  'mcp',
])
export type AttentionFilter = z.infer<typeof attentionFilterSchema>

export const dashboardSearchSchema = z.object({
  view: dashboardViewSchema.optional().catch(undefined),
  account: z.string().optional().catch(undefined),
  forge: z.string().optional().catch(undefined),
  stack: z.string().optional().catch(undefined),
  tech: z.string().optional().catch(undefined),
  focus: z.string().optional().catch(undefined),
  dir: focusDirectionSchema.optional().catch(undefined),
  attention: z.string().optional().catch(undefined),
  scope: z.enum(['workspace', 'all']).optional().catch(undefined),
  archived: z.boolean().optional().catch(undefined),
  bots: z.boolean().optional().catch(undefined),
  /** PRs and Issues view: only items by the user, or only by others */
  author: z.enum(['me', 'others']).optional().catch(undefined),
  q: z.string().optional().catch(undefined),
  repo: z.string().optional().catch(undefined),
  gitRepo: z.string().optional().catch(undefined),
  /** Deps view: the Bump view instead of the list of outdated packages, and its repo */
  deps: z.enum(['bump']).optional().catch(undefined),
  bumpRepo: z.string().optional().catch(undefined),
  /** Evals view: `repoKey::file` of the experiment, `task::server::variant::repeat` of the open run */
  exp: z.string().optional().catch(undefined),
  run: z.string().optional().catch(undefined),
})

export type DashboardSearch = z.infer<typeof dashboardSearchSchema>
