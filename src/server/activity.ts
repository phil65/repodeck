import { loadAccounts, parseOwnerUrlMeta } from './accounts'
import { readCache, writeCache } from './cache'
import { collectDashboardSnapshot } from './collector'
import { getGithubToken } from './github'
import { loadAgentRuns } from './runners'
import { runPool } from './workspace'
import type { ActivityCommitItem, ActivityItem, ActivitySnapshot, MissingRuns, RepoRecord } from '../lib/types'

const EVENTS_TTL_MS = 3 * 60 * 1000 // 3 minutes
const ZERO_SHA = '0000000000000000000000000000000000000000'

interface RawGithubEvent {
  id: string
  type: string
  created_at: string
  actor?: { login?: string; display_login?: string }
  repo?: { name?: string; url?: string }
  payload?: Record<string, any>
}

function isBotLogin(login: string): boolean {
  const l = login.toLowerCase()
  return (
    l.endsWith('[bot]') ||
    l.includes('dependabot') ||
    l.includes('renovate') ||
    l === 'github-actions' ||
    l === 'pre-commit-ci'
  )
}

function resolveAccountToken(tokenEnv?: string): string | null {
  if (tokenEnv) {
    const val = process.env[tokenEnv]?.trim()
    if (val) return val
  }
  return null
}

async function fetchGithubUserEventsPage(
  owner: string,
  page: number,
  token: string | null,
  force: boolean,
): Promise<{ events: RawGithubEvent[]; fromCache: boolean; error: string | null }> {
  const cacheKey = `github_events_v1_${owner.toLowerCase()}_p${page}`
  const cached = await readCache<RawGithubEvent[]>(cacheKey, EVENTS_TTL_MS)
  if (!force && cached?.isFresh) {
    return { events: cached.data, fromCache: true, error: null }
  }

  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'repodeck',
    'X-GitHub-Api-Version': '2022-11-28',
  }
  if (token) {
    headers.Authorization = `Bearer ${token}`
  }
  if (cached?.etag) {
    headers['If-None-Match'] = cached.etag
  }

  try {
    const res = await fetch(
      `https://api.github.com/users/${encodeURIComponent(owner)}/events?per_page=100&page=${page}`,
      { headers, signal: AbortSignal.timeout(12_000) },
    )

    if (res.status === 304 && cached) {
      await writeCache(cacheKey, cached.data, cached.etag)
      return { events: cached.data, fromCache: true, error: null }
    }

    if (!res.ok) {
      const msg = `GitHub events HTTP ${res.status} for @${owner}`
      if (cached) {
        return { events: cached.data, fromCache: true, error: msg }
      }
      return { events: [], fromCache: false, error: msg }
    }

    const data = (await res.json()) as RawGithubEvent[]
    const list = Array.isArray(data) ? data : []
    const etag = res.headers.get('etag') ?? undefined
    await writeCache(cacheKey, list, etag)
    return { events: list, fromCache: false, error: null }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (cached) {
      return { events: cached.data, fromCache: true, error: msg }
    }
    return { events: [], fromCache: false, error: msg }
  }
}

const RUNS_TTL_MS = 3 * 60 * 1000
const RUNS_RANGE_MS = 7 * 24 * 60 * 60 * 1000
/** Repos whose recent workflow runs are fetched (most recently pushed first) */
const MAX_RUN_REPOS = 30

/** Pages of 100 runs read per repo; a repo with more is listed in `missingRuns` */
const MAX_RUN_PAGES = 5
const RUNS_PER_PAGE = 100
/** Events of the last 7 days are all kept, older ones (open issues, releases) up to this number */
const MAX_EVENTS = 1200

interface RunList {
  runs: RawWorkflowRun[]
  /** Whether these are all runs of the last 7 days */
  complete: boolean
}

/** The fields that are read; GitHub sends 12 KB per run, most of it about the repo. */
interface RawWorkflowRun {
  id: number
  name?: string | null
  display_title?: string | null
  run_number?: number
  event?: string
  status?: string | null
  conclusion?: string | null
  head_branch?: string | null
  html_url?: string
  created_at?: string
  updated_at?: string
  run_started_at?: string | null
}

function slimRun(run: RawWorkflowRun): RawWorkflowRun {
  const { id, name, display_title, run_number, event, status, conclusion } = run
  const { head_branch, html_url, created_at, updated_at, run_started_at } = run
  return {
    id,
    name,
    display_title,
    run_number,
    event,
    status,
    conclusion,
    head_branch,
    html_url,
    created_at,
    updated_at,
    run_started_at,
  }
}

/**
 * The last 7 days of a GitHub repo's workflow runs, newest first, up to `MAX_RUN_PAGES` pages.
 * Cached like the events feed, with the ETag of the first page: an unchanged list costs a 304.
 */
async function fetchGithubWorkflowRuns(
  fullName: string,
  token: string | null,
  force: boolean,
): Promise<{ list: RunList | null; error: string | null }> {
  const cacheKey = `github_runs_v3_${fullName.toLowerCase().replace(/[^a-z0-9._-]+/g, '_')}`
  const cached = await readCache<RunList>(cacheKey, RUNS_TTL_MS)
  if (!force && cached?.isFresh) return { list: cached.data, error: null }

  const since = new Date(Date.now() - RUNS_RANGE_MS).toISOString().slice(0, 10)
  const readPage = async (page: number, etag?: string) => {
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'repodeck',
      'X-GitHub-Api-Version': '2022-11-28',
    }
    if (token) headers.Authorization = `Bearer ${token}`
    if (etag) headers['If-None-Match'] = etag
    const res = await fetch(
      `https://api.github.com/repos/${fullName}/actions/runs?per_page=${RUNS_PER_PAGE}&page=${page}&created=%3E%3D${since}`,
      { headers, signal: AbortSignal.timeout(12_000) },
    )
    if (res.status === 304) return null
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const body = (await res.json()) as { total_count?: number; workflow_runs?: RawWorkflowRun[] }
    const runs = Array.isArray(body.workflow_runs) ? body.workflow_runs.map(slimRun) : []
    return { runs, total: body.total_count ?? runs.length, etag: res.headers.get('etag') ?? undefined }
  }

  let list: RunList | null = null
  try {
    // The ETag is for the first page only: later ones are read again while a run on them goes on
    const settled = !cached?.data.runs.slice(RUNS_PER_PAGE).some((r) => r.status !== 'completed')
    const first = await readPage(1, settled ? cached?.etag : undefined)
    if (!first) {
      if (!cached) throw new Error('HTTP 304')
      await writeCache(cacheKey, cached.data, cached.etag)
      return { list: cached.data, error: null }
    }
    list = { runs: first.runs, complete: false }
    const pages = Math.ceil(first.total / RUNS_PER_PAGE)
    const known = new Set(list.runs.map((r) => r.id))
    for (let page = 2; page <= Math.min(MAX_RUN_PAGES, pages); page++) {
      const next = (await readPage(page))?.runs ?? []
      // A run that started meanwhile moves the last one of a page to the next page
      list.runs.push(...next.filter((r) => !known.has(r.id)))
      for (const r of next) known.add(r.id)
    }
    list.complete = pages <= MAX_RUN_PAGES
    await writeCache(cacheKey, list, first.etag)
    return { list, error: null }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { list: list ?? cached?.data ?? null, error: `GitHub workflow runs for ${fullName}: ${msg}` }
  }
}

/** What is missing in `list`: the runs before the oldest one it has. Null when it has all. */
function missingRunsOf(repoKey: string, list: RunList | null): MissingRuns | null {
  if (!list) return { repoKey, before: null }
  if (list.complete) return null
  return { repoKey, before: list.runs.at(-1)?.created_at ?? null }
}

/** Statuses of a run that is not finished: GitHub Actions, GitLab, Gitea / Forgejo */
const ACTIVE_CI_STATUSES = new Set([
  'in_progress',
  'running',
  'queued',
  'waiting',
  'requested',
  'pending',
  'created',
  'preparing',
  'waiting_for_resource',
  'scheduled',
  'blocked',
])
const QUEUED_CI_STATUSES = new Set([
  'queued',
  'waiting',
  'requested',
  'pending',
  'created',
  'preparing',
  'waiting_for_resource',
  'scheduled',
  'blocked',
])

/** Tone, status and duration of a CI run from its status/conclusion and times. */
export function ciRunTiming(input: {
  status: string
  conclusion: string | null
  startedAt: string | null
  updatedAt: string
  completedAt: string | null
}): Pick<ActivityItem, 'tone' | 'status' | 'startTimestamp' | 'endTimestamp' | 'action'> {
  const status = input.status.toLowerCase()
  const conclusion = input.conclusion?.toLowerCase() ?? null
  const active = !conclusion && ACTIVE_CI_STATUSES.has(status)
  const tone =
    conclusion === 'failure' || conclusion === 'timed_out' || conclusion === 'startup_failure'
      ? 'danger'
      : conclusion === 'success'
        ? 'success'
        : active
          ? 'warning'
          : 'neutral'
  return {
    tone,
    action: conclusion ? `workflow ${conclusion}` : `workflow ${status}`,
    status: active ? (QUEUED_CI_STATUSES.has(status) ? 'queued' : 'running') : 'done',
    startTimestamp: input.startedAt || null,
    endTimestamp: active ? null : input.completedAt || input.updatedAt,
  }
}

function normalizeGithubEvent(
  ev: RawGithubEvent,
  repoByFullName: Map<string, RepoRecord>,
  fallbackAccountId: string,
): ActivityItem | null {
  const repoFullName = ev.repo?.name
  if (!repoFullName || !ev.created_at) return null

  const matchedRepo = repoByFullName.get(repoFullName.toLowerCase()) ?? null
  const repoKey = matchedRepo?.key ?? null
  const accountId = matchedRepo?.accountId ?? fallbackAccountId
  const actor = ev.actor?.login || ev.actor?.display_login || 'unknown'
  const isBot = isBotLogin(actor)
  const payload = ev.payload ?? {}
  const repoHtmlUrl = `https://github.com/${repoFullName}`

  switch (ev.type) {
    case 'PushEvent': {
      const ref = typeof payload.ref === 'string' ? payload.ref.replace(/^refs\/heads\//, '') : 'main'
      const rawCommits = Array.isArray(payload.commits) ? payload.commits : []
      const commits: ActivityCommitItem[] = rawCommits
        .filter((c: any) => c && typeof c.sha === 'string')
        .map((c: any) => ({
          sha: c.sha.slice(0, 7),
          message: String(c.message ?? '').split('\n')[0] || '(no message)',
          url: `${repoHtmlUrl}/commit/${c.sha}`,
        }))
      const count =
        typeof payload.size === 'number' && payload.size > 0
          ? payload.size
          : typeof payload.distinct_size === 'number' && payload.distinct_size > 0
            ? payload.distinct_size
            : commits.length
      const headSha = typeof payload.head === 'string' ? payload.head : null
      const beforeSha = typeof payload.before === 'string' ? payload.before : null
      const url =
        beforeSha && headSha && beforeSha !== ZERO_SHA && count !== 1
          ? `${repoHtmlUrl}/compare/${beforeSha.slice(0, 7)}...${headSha.slice(0, 7)}`
          : headSha
            ? `${repoHtmlUrl}/commit/${headSha}`
            : `${repoHtmlUrl}/commits/${encodeURIComponent(ref)}`

      const firstMsg =
        commits[0]?.message ??
        (headSha &&
        matchedRepo?.headCommit &&
        (matchedRepo.headCommit.oid === headSha || headSha.startsWith(matchedRepo.headCommit.shortOid))
          ? matchedRepo.headCommit.headline
          : undefined)
      const action = count > 0 ? `pushed ${count} commit${count === 1 ? '' : 's'}` : 'pushed commits'
      const title = firstMsg ?? (headSha ? `Updated ${ref} to ${headSha.slice(0, 7)}` : `Pushed to ${ref}`)

      return {
        id: `gh:${ev.id}`,
        kind: 'commit',
        timestamp: ev.created_at,
        repoKey,
        repoFullName,
        accountId,
        actor,
        isBot,
        action,
        title,
        subtitle: commits.length > 1 ? `+${commits.length - 1} more in push` : null,
        url,
        ref,
        tone: 'info',
        commits:
          commits.length > 0
            ? commits.slice(0, 8)
            : headSha && firstMsg
              ? [{ sha: headSha.slice(0, 7), message: firstMsg, url: `${repoHtmlUrl}/commit/${headSha}` }]
              : undefined,
        source: 'github_events',
      }
    }

    case 'ReleaseEvent': {
      const rel = payload.release
      if (!rel?.tag_name) return null
      const relAction = payload.action || 'published'
      return {
        id: `gh:${ev.id}`,
        kind: 'release',
        timestamp: ev.created_at,
        repoKey,
        repoFullName,
        accountId,
        actor,
        isBot,
        action: `${relAction} release`,
        title: rel.name && rel.name !== rel.tag_name ? `${rel.tag_name} — ${rel.name}` : rel.tag_name,
        subtitle: rel.prerelease ? 'prerelease' : null,
        url: rel.html_url || `${repoHtmlUrl}/releases/tag/${encodeURIComponent(rel.tag_name)}`,
        ref: rel.tag_name,
        tone: 'success',
        source: 'github_events',
      }
    }

    case 'PullRequestEvent': {
      const pr = payload.pull_request
      const num = payload.number ?? pr?.number
      if (!num) return null
      const rawAction = String(payload.action || 'updated')
      const merged = rawAction === 'merged' || (rawAction === 'closed' && Boolean(pr?.merged))
      const actionLabel = merged ? `merged PR #${num}` : `${rawAction} PR #${num}`
      const snapPr = matchedRepo?.openPrs.find((p) => p.number === num)
      const resolvedTitle = pr?.title || snapPr?.title || `Pull Request #${num}`
      return {
        id: `gh:${ev.id}`,
        kind: 'pr',
        timestamp: ev.created_at,
        repoKey,
        repoFullName,
        accountId,
        actor,
        isBot,
        action: actionLabel,
        title: resolvedTitle,
        subtitle: pr?.draft || snapPr?.isDraft ? 'draft' : null,
        url: pr?.html_url || snapPr?.url || `${repoHtmlUrl}/pull/${num}`,
        ref: pr?.head?.ref ?? null,
        tone: merged ? 'violet' : rawAction === 'closed' ? 'neutral' : 'info',
        source: 'github_events',
      }
    }

    case 'IssuesEvent': {
      const iss = payload.issue
      if (!iss?.number) return null
      const rawAction = String(payload.action || 'updated')
      return {
        id: `gh:${ev.id}`,
        kind: 'issue',
        timestamp: ev.created_at,
        repoKey,
        repoFullName,
        accountId,
        actor,
        isBot,
        action: `${rawAction} issue #${iss.number}`,
        title: iss.title || `Issue #${iss.number}`,
        url: iss.html_url || `${repoHtmlUrl}/issues/${iss.number}`,
        tone: rawAction === 'closed' ? 'success' : 'warning',
        source: 'github_events',
      }
    }

    case 'IssueCommentEvent': {
      const iss = payload.issue
      const comment = payload.comment
      if (!iss?.number) return null
      const isPr = Boolean(iss.pull_request)
      const bodyPreview = String(comment?.body ?? '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 140)
      return {
        id: `gh:${ev.id}`,
        kind: 'comment',
        timestamp: ev.created_at,
        repoKey,
        repoFullName,
        accountId,
        actor,
        isBot,
        action: `commented on ${isPr ? 'PR' : 'issue'} #${iss.number}`,
        title: iss.title || `${isPr ? 'PR' : 'Issue'} #${iss.number}`,
        subtitle: bodyPreview || null,
        url: comment?.html_url || iss.html_url || `${repoHtmlUrl}/issues/${iss.number}`,
        tone: 'neutral',
        source: 'github_events',
      }
    }

    case 'PullRequestReviewEvent': {
      const pr = payload.pull_request
      const review = payload.review
      if (!pr?.number) return null
      const state = String(review?.state || 'reviewed').toLowerCase()
      const verb =
        state === 'approved' ? 'approved' : state === 'changes_requested' ? 'requested changes on' : 'reviewed'
      return {
        id: `gh:${ev.id}`,
        kind: 'comment',
        timestamp: ev.created_at,
        repoKey,
        repoFullName,
        accountId,
        actor,
        isBot,
        action: `${verb} PR #${pr.number}`,
        title: pr.title || `PR #${pr.number}`,
        subtitle: review?.body ? String(review.body).replace(/\s+/g, ' ').trim().slice(0, 140) : null,
        url: review?.html_url || pr.html_url || `${repoHtmlUrl}/pull/${pr.number}`,
        tone: state === 'approved' ? 'success' : state === 'changes_requested' ? 'danger' : 'neutral',
        source: 'github_events',
      }
    }

    case 'PullRequestReviewCommentEvent': {
      const pr = payload.pull_request
      const comment = payload.comment
      if (!pr?.number) return null
      return {
        id: `gh:${ev.id}`,
        kind: 'comment',
        timestamp: ev.created_at,
        repoKey,
        repoFullName,
        accountId,
        actor,
        isBot,
        action: `review comment on PR #${pr.number}`,
        title: pr.title || `PR #${pr.number}`,
        subtitle: comment?.body ? String(comment.body).replace(/\s+/g, ' ').trim().slice(0, 140) : null,
        url: comment?.html_url || pr.html_url || `${repoHtmlUrl}/pull/${pr.number}`,
        ref: comment?.path ?? null,
        tone: 'neutral',
        source: 'github_events',
      }
    }

    case 'CreateEvent': {
      const refType = String(payload.ref_type || 'branch')
      const ref = payload.ref ? String(payload.ref) : null
      return {
        id: `gh:${ev.id}`,
        kind: 'branch',
        timestamp: ev.created_at,
        repoKey,
        repoFullName,
        accountId,
        actor,
        isBot,
        action: `created ${refType}`,
        title: ref ? `${refType} ${ref}` : `Created repository ${repoFullName}`,
        url:
          refType === 'tag' && ref
            ? `${repoHtmlUrl}/releases/tag/${encodeURIComponent(ref)}`
            : ref
              ? `${repoHtmlUrl}/tree/${encodeURIComponent(ref)}`
              : repoHtmlUrl,
        ref,
        tone: refType === 'tag' ? 'success' : 'neutral',
        source: 'github_events',
      }
    }

    case 'DeleteEvent': {
      const refType = String(payload.ref_type || 'branch')
      const ref = payload.ref ? String(payload.ref) : null
      return {
        id: `gh:${ev.id}`,
        kind: 'branch',
        timestamp: ev.created_at,
        repoKey,
        repoFullName,
        accountId,
        actor,
        isBot,
        action: `deleted ${refType}`,
        title: ref ? `${refType} ${ref}` : `Deleted ${refType}`,
        url: repoHtmlUrl,
        ref,
        tone: 'neutral',
        source: 'github_events',
      }
    }

    case 'WatchEvent': {
      return {
        id: `gh:${ev.id}`,
        kind: 'social',
        timestamp: ev.created_at,
        repoKey,
        repoFullName,
        accountId,
        actor,
        isBot,
        action: 'starred',
        title: repoFullName,
        url: repoHtmlUrl,
        tone: 'warning',
        source: 'github_events',
      }
    }

    case 'ForkEvent': {
      const forkName = payload.forkee?.full_name
      return {
        id: `gh:${ev.id}`,
        kind: 'social',
        timestamp: ev.created_at,
        repoKey,
        repoFullName,
        accountId,
        actor,
        isBot,
        action: 'forked',
        title: forkName ? `${repoFullName} → ${forkName}` : repoFullName,
        url: payload.forkee?.html_url || repoHtmlUrl,
        tone: 'info',
        source: 'github_events',
      }
    }

    default:
      return null
  }
}

export async function collectActivitySnapshot(opts?: { force?: boolean }): Promise<ActivitySnapshot> {
  const force = opts?.force ?? false

  const [dashboard, accounts, agentRuns] = await Promise.all([
    collectDashboardSnapshot({ force: false }),
    loadAccounts(),
    loadAgentRuns(),
  ])

  const repoByFullName = new Map<string, RepoRecord>()
  const repoByKey = new Map<string, RepoRecord>()
  for (const r of dashboard.repos) {
    repoByFullName.set(r.fullName.toLowerCase(), r)
    repoByKey.set(r.key, r)
  }

  // Fetch GitHub events for each enabled GitHub account
  const githubAccounts = accounts.filter((a) => {
    if (!a.enabled) return false
    const meta = parseOwnerUrlMeta(a.url)
    return (a.forge ?? meta.inferredForge) === 'github' && meta.host === 'github.com'
  })

  let defaultGithubToken: string | null = null
  if (githubAccounts.length > 0) {
    try {
      defaultGithubToken = await getGithubToken()
    } catch {
      defaultGithubToken = null
    }
  }

  const events: ActivityItem[] = []
  const errors: string[] = []
  let anyLive = false
  let githubEventsCount = 0

  // Track keys already emitted by GitHub Events so snapshot fallbacks don't duplicate
  const seenReleaseKeys = new Set<string>()
  const seenCommitShas = new Set<string>()
  const seenPrKeys = new Set<string>()
  const seenIssueKeys = new Set<string>()

  const seenGhIds = new Set<string>()
  await Promise.all(
    githubAccounts.map(async (acc) => {
      const { owner } = parseOwnerUrlMeta(acc.url)
      if (!owner) return
      const token = resolveAccountToken(acc.tokenEnv) ?? defaultGithubToken
      const pages = await Promise.all([
        fetchGithubUserEventsPage(owner, 1, token, force),
        fetchGithubUserEventsPage(owner, 2, token, force),
      ])
      for (const p of pages) {
        if (!p.fromCache) anyLive = true
        if (p.error) errors.push(p.error)
        for (const raw of p.events) {
          if (seenGhIds.has(raw.id)) continue
          seenGhIds.add(raw.id)
          const item = normalizeGithubEvent(raw, repoByFullName, acc.id)
          if (!item) continue
          events.push(item)
          githubEventsCount++

          const repoLower = item.repoFullName.toLowerCase()
          if (item.kind === 'release' && item.ref) {
            seenReleaseKeys.add(`${repoLower}:${item.ref}`)
          } else if (item.kind === 'commit') {
            for (const c of item.commits ?? []) {
              seenCommitShas.add(`${repoLower}:${c.sha}`)
            }
            const rawHead = raw.payload?.head
            if (typeof rawHead === 'string' && rawHead.length >= 7) {
              seenCommitShas.add(`${repoLower}:${rawHead.slice(0, 7)}`)
            }
          } else if (item.kind === 'pr') {
            const m = item.action.match(/#(\d+)/)
            if (m) seenPrKeys.add(`${repoLower}#${m[1]}`)
          } else if (item.kind === 'issue') {
            const m = item.action.match(/#(\d+)/)
            if (m) seenIssueKeys.add(`${repoLower}#${m[1]}`)
          }
        }
      }
    }),
  )

  // Recent workflow runs of the GitHub repos pushed to in the last 7 days: bars on the timeline
  const runIds = new Set<string>()
  const runRepos = dashboard.repos
    .filter(
      (r) =>
        !r.isArchived &&
        r.forge === 'github' &&
        r.host === 'github.com' &&
        r.pushedAt &&
        Date.now() - Date.parse(r.pushedAt) <= RUNS_RANGE_MS,
    )
    .sort((a, b) => (b.pushedAt ?? '').localeCompare(a.pushedAt ?? ''))
  const missingRuns: MissingRuns[] = runRepos.slice(MAX_RUN_REPOS).map((r) => ({ repoKey: r.key, before: null }))
  // A few at a time: many parallel requests time out on a busy machine
  const runResults = await runPool(runRepos.slice(0, MAX_RUN_REPOS), 6, async (r) => {
    const acc = accounts.find((a) => a.id === r.accountId)
    const token = resolveAccountToken(acc?.tokenEnv) ?? defaultGithubToken
    return { r, ...(await fetchGithubWorkflowRuns(r.fullName, token, force)) }
  })
  for (const { r, list, error } of runResults) {
    if (error) errors.push(error)
    const missing = missingRunsOf(r.key, list)
    if (missing) missingRuns.push(missing)
    for (const run of list?.runs ?? []) {
      if (!run?.id || !run.updated_at) continue
      const id = `ci:${r.fullName}:${run.id}`
      runIds.add(id)
      const timing = ciRunTiming({
        status: run.status ?? 'unknown',
        conclusion: run.conclusion ?? null,
        startedAt: run.run_started_at ?? run.created_at ?? null,
        updatedAt: run.updated_at,
        completedAt: null,
      })
      events.push({
        id,
        kind: 'ci',
        timestamp: run.updated_at,
        repoKey: r.key,
        repoFullName: r.fullName,
        accountId: r.accountId,
        actor: 'CI',
        isBot: true,
        title: `${run.name ?? 'workflow'} #${run.run_number ?? '?'}`,
        subtitle: run.display_title ? `${run.event ?? 'run'}: ${run.display_title}` : null,
        url: run.html_url ?? `${r.url}/actions`,
        ref: run.head_branch ?? r.defaultBranch,
        source: 'github_runs',
        ...timing,
      })
    }
  }

  // Merge CI workflows + fallback releases/commits/PRs/issues from the dashboard snapshot
  for (const r of dashboard.repos) {
    if (r.isArchived) continue
    const repoLower = r.fullName.toLowerCase()

    // CI workflow runs (GitHub Events API doesn't include workflow runs)
    for (const wf of r.workflows) {
      if (!wf.updatedAt) continue
      const id = `ci:${r.fullName}:${wf.id}`
      if (runIds.has(id)) continue
      events.push({
        id,
        kind: 'ci',
        timestamp: wf.updatedAt,
        repoKey: r.key,
        repoFullName: r.fullName,
        accountId: r.accountId,
        actor: 'CI',
        isBot: true,
        title: `${wf.workflowName} #${wf.runNumber}`,
        url: wf.url,
        ref: wf.branch ?? r.defaultBranch,
        source: 'snapshot',
        ...ciRunTiming({
          status: wf.status,
          conclusion: wf.conclusion,
          startedAt: wf.startedAt ?? null,
          updatedAt: wf.updatedAt,
          completedAt: wf.completedAt ?? null,
        }),
      })
    }

    // Latest release (fallback for non-GitHub forges or releases older than last 200 events)
    if (r.latestRelease?.publishedAt) {
      const relKey = `${repoLower}:${r.latestRelease.tagName}`
      if (!seenReleaseKeys.has(relKey)) {
        seenReleaseKeys.add(relKey)
        events.push({
          id: `snap:rel:${r.fullName}:${r.latestRelease.tagName}`,
          kind: 'release',
          timestamp: r.latestRelease.publishedAt,
          repoKey: r.key,
          repoFullName: r.fullName,
          accountId: r.accountId,
          actor: r.owner,
          isBot: false,
          action: 'published release',
          title:
            r.latestRelease.name && r.latestRelease.name !== r.latestRelease.tagName
              ? `${r.latestRelease.tagName} — ${r.latestRelease.name}`
              : r.latestRelease.tagName,
          subtitle: r.latestRelease.isPrerelease ? 'prerelease' : null,
          url: r.latestRelease.url,
          ref: r.latestRelease.tagName,
          tone: 'success',
          source: 'snapshot',
        })
      }
    }

    // Head commit fallback
    if (r.headCommit?.committedDate) {
      const shaKey = `${repoLower}:${r.headCommit.shortOid}`
      if (!seenCommitShas.has(shaKey)) {
        seenCommitShas.add(shaKey)
        events.push({
          id: `snap:commit:${r.fullName}:${r.headCommit.shortOid}`,
          kind: 'commit',
          timestamp: r.headCommit.committedDate,
          repoKey: r.key,
          repoFullName: r.fullName,
          accountId: r.accountId,
          actor: r.headCommit.author || r.owner,
          isBot: isBotLogin(r.headCommit.author || ''),
          action: 'committed',
          title: r.headCommit.headline,
          url: r.headCommit.url,
          ref: r.defaultBranch,
          tone: 'info',
          commits: [
            {
              sha: r.headCommit.shortOid,
              message: r.headCommit.headline,
              url: r.headCommit.url,
            },
          ],
          source: 'snapshot',
        })
      }
    }

    // Open PRs fallback
    for (const pr of r.openPrs) {
      const prKey = `${repoLower}#${pr.number}`
      if (seenPrKeys.has(prKey)) continue
      seenPrKeys.add(prKey)
      events.push({
        id: `snap:pr:${r.fullName}#${pr.number}`,
        kind: 'pr',
        timestamp: pr.updatedAt,
        repoKey: r.key,
        repoFullName: r.fullName,
        accountId: r.accountId,
        actor: pr.author,
        isBot: pr.isBot,
        action: pr.isDraft ? `draft PR #${pr.number}` : `open PR #${pr.number}`,
        title: pr.title,
        url: pr.url,
        tone: 'info',
        source: 'snapshot',
      })
    }

    // Open Issues fallback
    for (const iss of r.openIssues) {
      const issKey = `${repoLower}#${iss.number}`
      if (seenIssueKeys.has(issKey)) continue
      seenIssueKeys.add(issKey)
      events.push({
        id: `snap:iss:${r.fullName}#${iss.number}`,
        kind: 'issue',
        timestamp: iss.updatedAt,
        repoKey: r.key,
        repoFullName: r.fullName,
        accountId: r.accountId,
        actor: iss.author,
        isBot: isBotLogin(iss.author),
        action: `open issue #${iss.number}`,
        title: iss.title,
        url: iss.url,
        tone: 'warning',
        source: 'snapshot',
      })
    }
  }

  // Merge Agent Runs (ACP + T3)
  for (const run of agentRuns) {
    const matched = repoByKey.get(run.repoKey) ?? null
    const tone =
      run.status === 'completed'
        ? 'success'
        : run.status === 'failed'
          ? 'danger'
          : run.status === 'waiting'
            ? 'warning'
            : 'violet'
    const active = run.status === 'starting' || run.status === 'running' || run.status === 'waiting'
    events.push({
      id: `run:${run.id}`,
      kind: 'agent_run',
      timestamp: run.updatedAt || run.createdAt,
      repoKey: run.repoKey,
      repoFullName: run.repoFullName || matched?.fullName || run.repoKey,
      accountId: matched?.accountId ?? null,
      actor: run.t3EnvironmentLabel ? `${run.runnerLabel} (${run.t3EnvironmentLabel})` : run.runnerLabel,
      isBot: false,
      action: `${run.runnerKind.toUpperCase()} run · ${run.status}`,
      title: run.title,
      subtitle: run.lastMessagePreview || run.error || null,
      url: matched?.url ?? null,
      tone,
      runId: run.id,
      startTimestamp: run.createdAt,
      endTimestamp: active ? null : run.updatedAt || run.createdAt,
      status: active ? 'running' : 'done',
      source: 'agent_runs',
    })
  }

  events.sort((a, b) => b.timestamp.localeCompare(a.timestamp))
  const rangeStart = new Date(Date.now() - RUNS_RANGE_MS).toISOString()

  return {
    generatedAt: new Date().toISOString(),
    fromCache: !anyLive,
    events: events.filter((ev, i) => i < MAX_EVENTS || ev.timestamp >= rangeStart),
    githubEventsCount,
    githubError: errors.length > 0 ? errors[0] : null,
    missingRuns,
  }
}
