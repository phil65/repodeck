import { open as githarborOpen, openOwner as githarborOpenOwner } from 'githarbor-rs'
import { parseOwnerUrlMeta } from './accounts'
import { readCache, writeCache } from './cache'
import { DETAIL_TTL_MS } from './config'
import { runPool } from './workspace'
import type { JsClientOptions, JsIssue, JsRepoSummary } from 'githarbor-rs'
import type {
  CiState,
  CommitSummary,
  ForgeAccountConfig,
  ForgeKind,
  IssueSummary,
  PullRequestSummary,
  ReleaseInfo,
  RepoDetail,
  WorkflowRunDetail,
  WorkflowSuiteInfo,
} from '../lib/types'

export interface NormalizedForgeRepo {
  forge: ForgeKind
  accountId: string
  accountLabel: string
  host: string
  /** Canonical lowercase "host/owner/name" for matching local git checkouts */
  canonicalKey: string
  name: string
  fullName: string
  owner: string
  url: string
  description: string | null
  isPrivate: boolean
  isArchived: boolean
  pushedAt: string | null
  primaryLanguage: { name: string; color: string | null } | null
  languages: Array<{ name: string; color: string | null }>
  topics: string[]
  defaultBranch: string | null
  headCommit: CommitSummary | null
  ciState: CiState
  workflows: WorkflowSuiteInfo[]
  latestRelease: ReleaseInfo | null
  unreleasedCommits: number | null
  unreleasedCapped: boolean
  openPrCount: number
  openPrs: Omit<PullRequestSummary, 'repoKey'>[]
  openIssueCount: number
  openIssues: Omit<IssueSummary, 'repoKey'>[]
}

export interface AccountSyncResult {
  accountId: string
  label: string
  url: string
  forge: ForgeKind
  host: string
  owner: string
  enabled: boolean
  repos: NormalizedForgeRepo[]
  error: string | null
}

function normalizeForgeKind(raw: string): ForgeKind {
  switch (raw.toLowerCase()) {
    case 'gitlab':
      return 'gitlab'
    case 'gitea':
    case 'forgejo':
    case 'codeberg':
      return 'gitea'
    case 'gitly':
      return 'gitly'
    case 'gitcafe':
      return 'gitcafe'
    default:
      return 'github'
  }
}

function mapCiState(raw: string | null | undefined): CiState {
  switch (raw?.toLowerCase()) {
    case 'success':
      return 'SUCCESS'
    case 'failure':
      return 'FAILURE'
    case 'pending':
      return 'PENDING'
    case 'error':
      return 'ERROR'
    default:
      return 'NONE'
  }
}

function isBotAuthor(login: string): boolean {
  const lower = login.toLowerCase()
  return lower.endsWith('[bot]') || lower === 'dependabot' || lower === 'renovate' || lower === 'github-actions'
}

function buildClientOpts(account?: ForgeAccountConfig): JsClientOptions {
  const opts: JsClientOptions = {
    cliCredentials: true,
  }
  if (account?.forge) opts.forge = account.forge
  if (account?.baseUrl) opts.baseUrl = account.baseUrl
  if (account?.tokenEnv) {
    const val = process.env[account.tokenEnv]?.trim()
    if (val) opts.token = val
  }
  return opts
}

function mapSummary(s: JsRepoSummary, account: ForgeAccountConfig, host: string): NormalizedForgeRepo {
  const forge = normalizeForgeKind(s.forge)
  const fullName = s.info.fullName
  const canonicalKey = `${host}/${fullName}`.toLowerCase()

  const headCommit: CommitSummary | null = s.headCommit
    ? {
        oid: s.headCommit.sha,
        shortOid: s.headCommit.sha.slice(0, 7),
        headline: s.headCommit.headline,
        committedDate: s.headCommit.committedAt ?? '',
        author: s.headCommit.author ?? '',
        url: s.headCommit.url ?? `${s.info.htmlUrl}/commit/${s.headCommit.sha}`,
      }
    : null

  const latestRelease: ReleaseInfo | null = s.latestRelease
    ? {
        tagName: s.latestRelease.tagName,
        name: s.latestRelease.name ?? null,
        publishedAt: s.latestRelease.publishedAt ?? '',
        url: s.latestRelease.url ?? `${s.info.htmlUrl}/releases/tag/${s.latestRelease.tagName}`,
        isPrerelease: s.latestRelease.prerelease,
        commitOid: s.latestRelease.commitSha ?? null,
        committedDate: s.latestRelease.publishedAt ?? null,
      }
    : null

  const workflows: WorkflowSuiteInfo[] = s.workflows.map((wf) => ({
    id: Number.parseInt(wf.id, 10) || 0,
    workflowName: wf.name,
    runNumber: wf.runNumber ?? 0,
    status: wf.status.toUpperCase(),
    conclusion: wf.conclusion ? wf.conclusion.toUpperCase() : null,
    url: wf.url ?? `${s.info.htmlUrl}/actions`,
    updatedAt: wf.updatedAt ?? wf.createdAt ?? '',
    startedAt: wf.startedAt ?? wf.createdAt ?? null,
    completedAt: wf.completedAt ?? null,
    branch: wf.branch ?? null,
  }))

  const openPrs: Omit<PullRequestSummary, 'repoKey'>[] = s.openPrs.map((pr) => {
    const author = pr.author ?? 'ghost'
    return {
      repoFullName: fullName,
      number: pr.number,
      title: pr.title,
      url: pr.url ?? s.info.htmlUrl,
      isDraft: pr.draft,
      isBot: isBotAuthor(author),
      updatedAt: pr.updatedAt ?? '',
      author,
      reviewDecision: pr.reviewDecision ?? null,
      ciState: mapCiState(pr.ciState),
    }
  })

  const openIssues: Omit<IssueSummary, 'repoKey'>[] = s.openIssues.map((iss) => ({
    repoFullName: fullName,
    number: iss.number,
    title: iss.title,
    url: iss.url ?? s.info.htmlUrl,
    updatedAt: iss.updatedAt ?? '',
    author: iss.author ?? 'ghost',
    labels: iss.labels.map((l) => ({ name: l.name, color: l.color })),
  }))

  return {
    forge,
    accountId: account.id,
    accountLabel: account.label,
    host,
    canonicalKey,
    name: s.info.name,
    fullName,
    owner: s.info.owner,
    url: s.info.htmlUrl,
    description: s.info.description ?? null,
    isPrivate: s.info.private,
    isArchived: s.info.archived,
    pushedAt: s.info.pushedAt ?? s.info.updatedAt ?? null,
    primaryLanguage: s.info.language ? { name: s.info.language, color: null } : null,
    languages: s.languages.map((name) => ({ name, color: null })),
    topics: s.info.topics,
    defaultBranch: s.info.defaultBranch || null,
    headCommit,
    ciState: mapCiState(s.ciState),
    workflows,
    latestRelease,
    unreleasedCommits: s.unreleasedCommits ?? null,
    unreleasedCapped: s.unreleasedCapped,
    openPrCount: s.openPrCount,
    openPrs,
    openIssueCount: s.openIssueCount,
    openIssues,
  }
}

/** The most issues of one repo the snapshot holds */
const MAX_ISSUES_PER_REPO = 500

/**
 * The repo with all its open issues when the summary had only the newest ones: a filter such as
 * "by others" would miss the older ones. A failed read keeps the short list, `openIssueCount` tells.
 */
export async function withAllIssues(
  repo: NormalizedForgeRepo,
  listIssues: () => Promise<JsIssue[]>,
): Promise<NormalizedForgeRepo> {
  if (repo.openIssues.length >= Math.min(repo.openIssueCount, MAX_ISSUES_PER_REPO)) return repo
  let all: JsIssue[]
  try {
    all = await listIssues()
  } catch {
    return repo
  }
  if (all.length <= repo.openIssues.length) return repo
  const openIssues = all.map((iss) => ({
    repoFullName: repo.fullName,
    number: iss.number,
    title: iss.title,
    url: iss.url ?? repo.url,
    updatedAt: iss.updatedAt ?? '',
    author: iss.author?.username ?? 'ghost',
    labels: iss.labels.map((l) => ({ name: l.name, color: l.color })),
  }))
  openIssues.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  return { ...repo, openIssues }
}

/**
 * The name a repo has on the forge now: its old URL still works after a rename or a transfer.
 * Null when the forge doesn't answer for it.
 */
export async function currentFullName(account: ForgeAccountConfig, fullName: string): Promise<string | null> {
  try {
    const { origin } = new URL(account.url)
    const info = await githarborOpen(`${origin}/${fullName}`, buildClientOpts(account)).getInfo()
    return info.fullName
  } catch {
    return null
  }
}

const REST_FULL_REFRESH_MS = 30 * 60 * 1000

export async function syncForgeAccount(
  account: ForgeAccountConfig,
  opts?: { force?: boolean },
): Promise<AccountSyncResult> {
  const meta = parseOwnerUrlMeta(account.url)
  const forge = account.forge ?? meta.inferredForge

  if (!account.enabled) {
    return {
      accountId: account.id,
      label: account.label,
      url: account.url,
      forge,
      host: meta.host,
      owner: meta.owner,
      enabled: false,
      repos: [],
      error: null,
    }
  }

  // Load previous cached repos for this account to feed REST dirty-gate (`knownUpdatedAt`).
  // On forced refresh or when the last full read is too long ago, skip `knownUpdatedAt` so CI/PR/issue
  // changes that don't move `pushedAt` are refreshed. Also always exclude repos with PENDING CI.
  // The time of the full read has its own cache file: every sync saves the account's.
  const acctCacheKey = `forge_acct_${account.id}`
  const prevCached = await readCache<NormalizedForgeRepo[]>(acctCacheKey)
  const prevByFullLower = new Map<string, NormalizedForgeRepo>()
  const knownUpdatedAt: Record<string, string> = {}
  const fullReadCacheKey = `forge_full_read_${account.id}`
  const lastFullRead = await readCache(fullReadCacheKey, REST_FULL_REFRESH_MS)
  const allowDirtyGate = !opts?.force && Boolean(lastFullRead?.isFresh)

  for (const r of prevCached?.data ?? []) {
    const key = r.fullName.toLowerCase()
    prevByFullLower.set(key, r)
    const ciInFlight = r.ciState === 'PENDING' || r.ciState === 'EXPECTED'
    if (allowDirtyGate && r.pushedAt && !ciInFlight) {
      knownUpdatedAt[key] = r.pushedAt
    }
  }

  try {
    const owner = githarborOpenOwner(account.url, buildClientOpts(account))
    const summaries = await owner.listRepositorySummaries({
      excludeForks: true,
      includeArchived: true,
      // 25 is the most githarbor-rs reads per repo here; the counts tell when there are more.
      maxPrsPerRepo: 25,
      maxIssuesPerRepo: 25,
      maxWorkflowsPerRepo: 10,
      knownUpdatedAt: Object.keys(knownUpdatedAt).length > 0 ? knownUpdatedAt : undefined,
      concurrency: 6,
    })

    const merged: NormalizedForgeRepo[] = await runPool(summaries, 6, (s) => {
      const prev = s.unchanged ? prevByFullLower.get(s.info.fullName.toLowerCase()) : undefined
      // Also for an unchanged repo: its last full read can have failed.
      return withAllIssues(prev ?? mapSummary(s, account, meta.host), () =>
        githarborOpen(s.info.htmlUrl, buildClientOpts(account)).listIssues({
          state: 'open',
          limit: MAX_ISSUES_PER_REPO,
        }),
      )
    })

    await writeCache(acctCacheKey, merged)
    if (!allowDirtyGate) await writeCache(fullReadCacheKey, { repos: merged.length })

    return {
      accountId: account.id,
      label: account.label,
      url: account.url,
      forge: normalizeForgeKind(owner.forge),
      host: meta.host,
      owner: owner.name,
      enabled: true,
      repos: merged,
      error: null,
    }
  } catch (err) {
    return {
      accountId: account.id,
      label: account.label,
      url: account.url,
      forge,
      host: meta.host,
      owner: meta.owner,
      enabled: true,
      repos: prevCached?.data ?? [],
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

export async function fetchForgeRepoDetail(params: {
  repoUrl: string
  fullName: string
  defaultBranch: string | null
  latestReleaseTag: string | null
  account?: ForgeAccountConfig
  force?: boolean
}): Promise<RepoDetail> {
  const detailKey = `forge_detail_v2_${params.repoUrl}`
  if (!params.force) {
    const cached = await readCache<RepoDetail>(detailKey, DETAIL_TTL_MS)
    if (cached?.isFresh) return cached.data
  }

  const repo = githarborOpen(params.repoUrl, buildClientOpts(params.account))

  const errors: RepoDetail['errors'] = {}
  const failed = (part: keyof RepoDetail['errors']) => (err: unknown) => {
    errors[part] = err instanceof Error ? err.message : String(err)
    return null
  }
  // A forge without workflows or releases has none, which is no error
  const { workflows: hasWorkflows, releases: hasReleases } = repo.capabilities
  const [runsRaw, releasesRaw, compareRaw] = await Promise.all([
    hasWorkflows ? repo.listWorkflowRuns({ limit: 15 }).catch(failed('workflowRuns')) : null,
    hasReleases
      ? repo.listReleases({ limit: 8, includePrereleases: true, includeDrafts: false }).catch(failed('releases'))
      : null,
    params.latestReleaseTag && params.defaultBranch
      ? repo.compareBranches(params.latestReleaseTag, params.defaultBranch).catch(failed('unreleased'))
      : null,
  ])

  const workflowRuns: WorkflowRunDetail[] = (runsRaw ?? []).map((r) => ({
    id: Number.parseInt(r.id, 10) || 0,
    name: r.name,
    runNumber: r.runNumber ?? 0,
    event: '',
    status: r.status,
    conclusion: r.conclusion ?? null,
    headBranch: r.branch ?? '',
    headSha: (r.commitSha ?? '').slice(0, 7),
    url: r.url ?? params.repoUrl,
    createdAt: r.createdAt ?? r.updatedAt ?? '',
    updatedAt: r.updatedAt ?? r.createdAt ?? '',
    displayTitle: r.name,
  }))

  const recentReleases: ReleaseInfo[] = (releasesRaw ?? []).map((rel) => ({
    tagName: rel.tagName,
    name: rel.name || null,
    publishedAt: rel.publishedAt ?? rel.createdAt ?? '',
    url: rel.url ?? `${params.repoUrl}/releases/tag/${rel.tagName}`,
    isPrerelease: rel.prerelease,
    commitOid: rel.targetCommitish ?? null,
    committedDate: rel.publishedAt ?? null,
  }))

  const unreleasedCommits: CommitSummary[] = (compareRaw?.commits ?? [])
    .slice()
    .reverse()
    .slice(0, 30)
    .map((c) => ({
      oid: c.sha,
      shortOid: c.sha.slice(0, 7),
      headline: c.message.split('\n')[0] ?? '',
      committedDate: c.createdAt ?? '',
      author: c.author?.username ?? c.author?.name ?? '',
      url: c.url ?? `${params.repoUrl}/commit/${c.sha}`,
    }))

  const detail: RepoDetail = {
    fullName: params.fullName,
    workflowRuns,
    unreleasedCommits,
    unreleasedTotal: errors.unreleased ? null : (compareRaw?.aheadBy ?? unreleasedCommits.length),
    recentReleases,
    errors,
    fetchedAt: new Date().toISOString(),
  }

  // What could not be read is asked for again next time
  if (Object.keys(errors).length === 0) await writeCache(detailKey, detail)
  return detail
}

const MAX_ITEM_COMMENTS = 30

/** One issue or PR with its text and latest comments, read live. */
export async function fetchForgeItem(params: {
  repoUrl: string
  kind: 'issue' | 'pr'
  number: number
  account?: ForgeAccountConfig
  includeComments?: boolean
}) {
  const { kind, number } = params
  const repo = githarborOpen(params.repoUrl, buildClientOpts(params.account))
  const loadComments = async () => {
    if (params.includeComments === false) return {}
    try {
      const all = kind === 'pr' ? await repo.listPrComments(number) : await repo.listIssueComments(number)
      all.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      return {
        commentsTotal: all.length,
        comments: all.slice(-MAX_ITEM_COMMENTS).map((c) => ({
          author: c.author.username,
          createdAt: c.createdAt,
          body: c.body,
          url: c.url ?? null,
        })),
      }
    } catch (err) {
      return { commentsError: err instanceof Error ? err.message : String(err) }
    }
  }
  const loadItem = async () => {
    if (kind === 'issue') return { item: await repo.getIssue(number), pr: {} }
    const p = await repo.getPullRequest(number)
    return {
      item: p,
      pr: {
        isDraft: p.draft,
        sourceBranch: p.sourceBranch,
        targetBranch: p.targetBranch,
        mergeable: p.mergeable ?? null,
        mergedAt: p.mergedAt ?? null,
        additions: p.additions ?? null,
        deletions: p.deletions ?? null,
        changedFiles: p.changedFiles ?? null,
      },
    }
  }

  const [{ item, pr }, comments] = await Promise.all([loadItem(), loadComments()])
  return {
    kind,
    number: item.number,
    title: item.title,
    state: item.state,
    author: item.author?.username ?? 'ghost',
    assignees: item.assignees.map((u) => u.username),
    labels: item.labels.map((l) => l.name),
    createdAt: item.createdAt ?? null,
    updatedAt: item.updatedAt ?? null,
    closedAt: item.closedAt ?? null,
    url: item.url ?? null,
    ...pr,
    body: item.body,
    ...comments,
  }
}

export async function rerunForgeWorkflow(params: {
  repoUrl: string
  runId: number
  account?: ForgeAccountConfig
}): Promise<{ ok: boolean; message: string }> {
  try {
    const repo = githarborOpen(params.repoUrl, buildClientOpts(params.account))
    await repo
      .rerunWorkflowRun(String(params.runId), true)
      .catch(() => repo.rerunWorkflowRun(String(params.runId), false))
    return { ok: true, message: 'Workflow re-run requested' }
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : String(err),
    }
  }
}
