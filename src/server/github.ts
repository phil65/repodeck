import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readCache, writeCache } from './cache'
import { DETAIL_TTL_MS } from './config'
import type {
  CiState,
  CommitSummary,
  IssueSummary,
  PullRequestSummary,
  RateLimitInfo,
  ReleaseInfo,
  RepoDetail,
  WorkflowRunDetail,
  WorkflowSuiteInfo,
} from '../lib/types'

const execFileAsync = promisify(execFile)

let cachedToken: string | null = null

export async function getGithubToken(): Promise<string> {
  if (cachedToken) return cachedToken
  const envToken = process.env.GITHUB_TOKEN || process.env.GH_TOKEN
  if (envToken) {
    cachedToken = envToken.trim()
    return cachedToken
  }
  try {
    const { stdout } = await execFileAsync('gh', ['auth', 'token'], { timeout: 5000 })
    const token = stdout.trim()
    if (!token) throw new Error('gh auth token returned empty output')
    cachedToken = token
    return token
  } catch (err) {
    throw new Error(
      `Unable to resolve GitHub token. Set GITHUB_TOKEN/GH_TOKEN or authenticate with 'gh auth login'. (${err instanceof Error ? err.message : String(err)})`,
    )
  }
}

const REPOS_QUERY = `
query ViewerRepos($cursor: String) {
  rateLimit {
    limit
    cost
    remaining
    resetAt
  }
  viewer {
    login
    repositories(
      first: 20
      after: $cursor
      ownerAffiliations: OWNER
      isFork: false
      orderBy: { field: PUSHED_AT, direction: DESC }
    ) {
      pageInfo {
        hasNextPage
        endCursor
      }
      nodes {
        name
        nameWithOwner
        owner { login }
        url
        description
        isPrivate
        isArchived
        pushedAt
        primaryLanguage { name color }
        languages(first: 6, orderBy: { field: SIZE, direction: DESC }) {
          nodes { name color }
        }
        repositoryTopics(first: 12) {
          nodes { topic { name } }
        }
        latestRelease {
          tagName
          name
          publishedAt
          url
          isPrerelease
          tagCommit {
            oid
            committedDate
          }
        }
        openIssues: issues(first: 8, states: OPEN, orderBy: { field: UPDATED_AT, direction: DESC }) {
          totalCount
          nodes {
            number
            title
            url
            updatedAt
            author { login }
            labels(first: 5) {
              nodes { name color }
            }
          }
        }
        pullRequests(first: 10, states: OPEN, orderBy: { field: UPDATED_AT, direction: DESC }) {
          totalCount
          nodes {
            number
            title
            url
            isDraft
            updatedAt
            author { login }
            reviewDecision
            commits(last: 1) {
              nodes {
                commit {
                  statusCheckRollup { state }
                }
              }
            }
          }
        }
        defaultBranchRef {
          name
          target {
            ... on Commit {
              oid
              committedDate
              messageHeadline
              url
              author { name }
              statusCheckRollup { state }
              history(first: 20) {
                nodes { oid }
              }
              checkSuites(last: 10) {
                nodes {
                  status
                  conclusion
                  updatedAt
                  workflowRun {
                    databaseId
                    runNumber
                    url
                    workflow { name }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}
`

export interface GithubRepoSnapshot {
  name: string
  fullName: string
  fullNameLower: string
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

export interface GithubSnapshotResult {
  login: string
  rateLimit: RateLimitInfo | null
  repos: GithubRepoSnapshot[]
}

function normalizeCiState(raw: string | null | undefined): CiState {
  switch (raw) {
    case 'SUCCESS':
      return 'SUCCESS'
    case 'FAILURE':
      return 'FAILURE'
    case 'PENDING':
      return 'PENDING'
    case 'ERROR':
      return 'ERROR'
    case 'EXPECTED':
      return 'EXPECTED'
    default:
      return 'NONE'
  }
}

function isBotAuthor(login: string): boolean {
  const lower = login.toLowerCase()
  return (
    lower.endsWith('[bot]') ||
    lower === 'dependabot' ||
    lower === 'renovate' ||
    lower === 'github-actions'
  )
}

export async function fetchGithubSnapshot(): Promise<GithubSnapshotResult> {
  const token = await getGithubToken()
  const allRepos: GithubRepoSnapshot[] = []
  let cursor: string | null = null
  let login = ''
  let totalCost = 0
  let lastRateLimit: RateLimitInfo | null = null

  // Paginate up to 10 pages (200 repos) with automatic retry on transient 502/503/504
  for (let page = 0; page < 10; page++) {
    let res: Response | null = null
    for (let attempt = 0; attempt < 3; attempt++) {
      res = await fetch('https://api.github.com/graphql', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'User-Agent': 'repodeck',
        },
        body: JSON.stringify({
          query: REPOS_QUERY,
          variables: { cursor },
        }),
      })
      if (res.ok || (res.status !== 502 && res.status !== 503 && res.status !== 504)) {
        break
      }
      await new Promise((r) => setTimeout(r, 400 * (attempt + 1)))
    }

    if (!res || !res.ok) {
      const text = res ? await res.text() : 'no response'
      throw new Error(`GitHub GraphQL error ${res?.status ?? 0}: ${text.slice(0, 300)}`)
    }

    const json = (await res.json()) as { data?: any; errors?: Array<{ message: string }> }
    if (json.errors?.length && !json.data) {
      throw new Error(`GitHub GraphQL failed: ${json.errors.map((e) => e.message).join('; ')}`)
    }

    const rl = json.data?.rateLimit
    if (rl) {
      totalCost += rl.cost ?? 0
      lastRateLimit = {
        limit: rl.limit,
        remaining: rl.remaining,
        cost: totalCost,
        resetAt: rl.resetAt,
      }
    }

    const viewer = json.data?.viewer
    if (!viewer) break
    login = viewer.login ?? login

    const nodes = (viewer.repositories?.nodes ?? []) as Array<any>
    for (const node of nodes) {
      if (!node) continue
      const fullName: string = node.nameWithOwner
      const defaultRef = node.defaultBranchRef
      const target = defaultRef?.target

      const headCommit: CommitSummary | null = target?.oid
        ? {
            oid: target.oid,
            shortOid: String(target.oid).slice(0, 7),
            headline: target.messageHeadline ?? '',
            committedDate: target.committedDate ?? '',
            author: target.author?.name ?? '',
            url: target.url ?? `${node.url}/commit/${target.oid}`,
          }
        : null

      const latestRelease: ReleaseInfo | null = node.latestRelease
        ? {
            tagName: node.latestRelease.tagName,
            name: node.latestRelease.name ?? null,
            publishedAt: node.latestRelease.publishedAt,
            url: node.latestRelease.url,
            isPrerelease: Boolean(node.latestRelease.isPrerelease),
            commitOid: node.latestRelease.tagCommit?.oid ?? null,
            committedDate: node.latestRelease.tagCommit?.committedDate ?? null,
          }
        : null

      // Compute unreleased commit count from the recent history window
      let unreleasedCommits: number | null = null
      let unreleasedCapped = false
      if (latestRelease?.commitOid && headCommit) {
        if (latestRelease.commitOid === headCommit.oid) {
          unreleasedCommits = 0
        } else {
          const histOids: string[] = (target?.history?.nodes ?? [])
            .map((h: any) => h?.oid)
            .filter(Boolean)
          const idx = histOids.indexOf(latestRelease.commitOid)
          if (idx !== -1) {
            unreleasedCommits = idx
          } else if (histOids.length > 0) {
            unreleasedCommits = histOids.length
            unreleasedCapped = true
          }
        }
      }

      // Extract latest run per GitHub Actions workflow on default branch HEAD
      const workflowMap = new Map<string, WorkflowSuiteInfo>()
      for (const cs of (target?.checkSuites?.nodes ?? []) as Array<any>) {
        if (!cs?.workflowRun?.workflow?.name) continue
        const wfName: string = cs.workflowRun.workflow.name
        const info: WorkflowSuiteInfo = {
          id: cs.workflowRun.databaseId,
          workflowName: wfName,
          runNumber: cs.workflowRun.runNumber,
          status: cs.status,
          conclusion: cs.conclusion ?? null,
          url: cs.workflowRun.url,
          updatedAt: cs.updatedAt,
        }
        const existing = workflowMap.get(wfName)
        if (!existing || info.updatedAt > existing.updatedAt) {
          workflowMap.set(wfName, info)
        }
      }
      const workflows = [...workflowMap.values()].sort((a, b) =>
        a.workflowName.localeCompare(b.workflowName),
      )

      // Prefer workflow-level conclusions over raw statusCheckRollup when Actions
      // workflows exist: statusCheckRollup marks the commit FAILURE even when an
      // allowed-to-fail (continue-on-error) matrix job (e.g. Python pre-release) fails,
      // whereas the workflow conclusion reflects true CI pass/fail.
      let ciState: CiState = 'NONE'
      if (workflows.length > 0) {
        if (
          workflows.some(
            (w) =>
              w.conclusion === 'FAILURE' ||
              w.conclusion === 'TIMED_OUT' ||
              w.conclusion === 'STARTUP_FAILURE',
          )
        ) {
          ciState = 'FAILURE'
        } else if (
          workflows.some(
            (w) =>
              w.status === 'IN_PROGRESS' ||
              w.status === 'QUEUED' ||
              w.status === 'WAITING' ||
              w.status === 'PENDING',
          )
        ) {
          ciState = 'PENDING'
        } else if (
          workflows.every(
            (w) =>
              w.conclusion === 'SUCCESS' ||
              w.conclusion === 'SKIPPED' ||
              w.conclusion === 'NEUTRAL',
          )
        ) {
          ciState = 'SUCCESS'
        } else {
          ciState = normalizeCiState(target?.statusCheckRollup?.state)
        }
      } else {
        ciState = normalizeCiState(target?.statusCheckRollup?.state)
      }

      const openPrs: Omit<PullRequestSummary, 'repoKey'>[] = (node.pullRequests?.nodes ?? [])
        .filter(Boolean)
        .map((pr: any) => {
          const author = pr.author?.login ?? 'ghost'
          return {
            repoFullName: fullName,
            number: pr.number,
            title: pr.title,
            url: pr.url,
            isDraft: Boolean(pr.isDraft),
            isBot: isBotAuthor(author),
            updatedAt: pr.updatedAt,
            author,
            reviewDecision: pr.reviewDecision ?? null,
            ciState: normalizeCiState(pr.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state),
          }
        })

      const openIssues: Omit<IssueSummary, 'repoKey'>[] = (node.openIssues?.nodes ?? [])
        .filter(Boolean)
        .map((iss: any) => ({
          repoFullName: fullName,
          number: iss.number,
          title: iss.title,
          url: iss.url,
          updatedAt: iss.updatedAt,
          author: iss.author?.login ?? 'ghost',
          labels: (iss.labels?.nodes ?? []).map((l: any) => ({
            name: l.name,
            color: l.color,
          })),
        }))

      allRepos.push({
        name: node.name,
        fullName,
        fullNameLower: fullName.toLowerCase(),
        owner: node.owner?.login ?? login,
        url: node.url,
        description: node.description ?? null,
        isPrivate: Boolean(node.isPrivate),
        isArchived: Boolean(node.isArchived),
        pushedAt: node.pushedAt ?? null,
        primaryLanguage: node.primaryLanguage ?? null,
        languages: node.languages?.nodes ?? [],
        topics: (node.repositoryTopics?.nodes ?? [])
          .map((t: any) => t?.topic?.name)
          .filter(Boolean),
        defaultBranch: defaultRef?.name ?? null,
        headCommit,
        ciState,
        workflows,
        latestRelease,
        unreleasedCommits,
        unreleasedCapped,
        openPrCount: node.pullRequests?.totalCount ?? openPrs.length,
        openPrs,
        openIssueCount: node.openIssues?.totalCount ?? openIssues.length,
        openIssues,
      })
    }

    const pageInfo = viewer.repositories?.pageInfo
    if (!pageInfo?.hasNextPage || !pageInfo?.endCursor) break
    cursor = pageInfo.endCursor
  }

  return {
    login,
    rateLimit: lastRateLimit,
    repos: allRepos,
  }
}

async function fetchGithubRestWithEtag<T>(endpoint: string, cacheKey: string): Promise<T | null> {
  const token = await getGithubToken()
  const cached = await readCache<T>(cacheKey)
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'repodeck',
  }
  if (cached?.etag) {
    headers['If-None-Match'] = cached.etag
  }

  const res = await fetch(`https://api.github.com${endpoint}`, { headers })
  if (res.status === 304 && cached) {
    return cached.data
  }
  if (!res.ok) {
    return cached?.data ?? null
  }
  const data = (await res.json()) as T
  const etag = res.headers.get('etag') ?? undefined
  await writeCache(cacheKey, data, etag)
  return data
}

export async function fetchRepoDetail(params: {
  fullName: string
  defaultBranch: string | null
  latestReleaseTag: string | null
  force?: boolean
}): Promise<RepoDetail> {
  const detailKey = `detail_${params.fullName}`
  if (!params.force) {
    const cached = await readCache<RepoDetail>(detailKey, DETAIL_TTL_MS)
    if (cached?.isFresh) return cached.data
  }

  const [runsResp, releasesResp, compareResp] = await Promise.all([
    fetchGithubRestWithEtag<{ workflow_runs: Array<any> }>(
      `/repos/${params.fullName}/actions/runs?per_page=15`,
      `rest_runs_${params.fullName}`,
    ),
    fetchGithubRestWithEtag<Array<any>>(
      `/repos/${params.fullName}/releases?per_page=8`,
      `rest_releases_${params.fullName}`,
    ),
    params.latestReleaseTag && params.defaultBranch
      ? fetchGithubRestWithEtag<{ total_commits?: number; commits?: Array<any> }>(
          `/repos/${params.fullName}/compare/${encodeURIComponent(params.latestReleaseTag)}...${encodeURIComponent(params.defaultBranch)}`,
          `rest_compare_${params.fullName}_${params.latestReleaseTag}`,
        )
      : Promise.resolve(null),
  ])

  const workflowRuns: WorkflowRunDetail[] = (runsResp?.workflow_runs ?? []).map((r) => ({
    id: r.id,
    name: r.name ?? 'Workflow',
    runNumber: r.run_number,
    event: r.event ?? '',
    status: r.status ?? '',
    conclusion: r.conclusion ?? null,
    headBranch: r.head_branch ?? '',
    headSha: String(r.head_sha ?? '').slice(0, 7),
    url: r.html_url,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    displayTitle: r.display_title ?? r.name ?? '',
  }))

  const recentReleases: ReleaseInfo[] = (releasesResp ?? []).map((rel) => ({
    tagName: rel.tag_name,
    name: rel.name ?? null,
    publishedAt: rel.published_at ?? rel.created_at,
    url: rel.html_url,
    isPrerelease: Boolean(rel.prerelease),
    commitOid: null,
    committedDate: null,
  }))

  const rawCommits = (compareResp?.commits ?? []).slice().reverse().slice(0, 30)
  const unreleasedCommits: CommitSummary[] = rawCommits.map((c) => ({
    oid: c.sha,
    shortOid: String(c.sha).slice(0, 7),
    headline: String(c.commit?.message ?? '').split('\n')[0] ?? '',
    committedDate: c.commit?.author?.date ?? c.commit?.committer?.date ?? '',
    author: c.author?.login ?? c.commit?.author?.name ?? '',
    url: c.html_url,
  }))

  const detail: RepoDetail = {
    fullName: params.fullName,
    workflowRuns,
    unreleasedCommits,
    unreleasedTotal: compareResp?.total_commits ?? unreleasedCommits.length,
    recentReleases,
    fetchedAt: new Date().toISOString(),
  }

  await writeCache(detailKey, detail)
  return detail
}

export async function rerunWorkflowRun(fullName: string, runId: number): Promise<{ ok: boolean; message: string }> {
  const token = await getGithubToken()
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'repodeck',
  }

  // Prefer re-running failed jobs; fall back to full rerun if GitHub rejects (e.g. non-failed run)
  let res = await fetch(
    `https://api.github.com/repos/${fullName}/actions/runs/${runId}/rerun-failed-jobs`,
    { method: 'POST', headers },
  )
  if (res.status === 403 || res.status === 422) {
    res = await fetch(`https://api.github.com/repos/${fullName}/actions/runs/${runId}/rerun`, {
      method: 'POST',
      headers,
    })
  }
  if (!res.ok) {
    const body = await res.text()
    return { ok: false, message: `GitHub API ${res.status}: ${body.slice(0, 200)}` }
  }
  return { ok: true, message: 'Workflow re-run requested' }
}
