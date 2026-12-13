import { loadAccounts, parseOwnerUrlMeta } from './accounts'
import { readCache, writeCache } from './cache'
import { collectDashboardSnapshot } from './collector'
import { getGithubToken } from './github'
import { loadAgentRuns } from './runners'
import type {
  ActivityCommitItem,
  ActivityItem,
  ActivitySnapshot,
  RepoRecord,
} from '../lib/types'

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
        (matchedRepo.headCommit.oid === headSha ||
          headSha.startsWith(matchedRepo.headCommit.shortOid))
          ? matchedRepo.headCommit.headline
          : undefined)
      const action =
        count > 0
          ? `pushed ${count} commit${count === 1 ? '' : 's'}`
          : 'pushed commits'
      const title =
        firstMsg ??
        (headSha ? `Updated ${ref} to ${headSha.slice(0, 7)}` : `Pushed to ${ref}`)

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
        state === 'approved'
          ? 'approved'
          : state === 'changes_requested'
            ? 'requested changes on'
            : 'reviewed'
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
        tone:
          state === 'approved'
            ? 'success'
            : state === 'changes_requested'
              ? 'danger'
              : 'neutral',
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
        subtitle: comment?.body
          ? String(comment.body).replace(/\s+/g, ' ').trim().slice(0, 140)
          : null,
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

export async function collectActivitySnapshot(opts?: {
  force?: boolean
}): Promise<ActivitySnapshot> {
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

  // Merge CI workflows + fallback releases/commits/PRs/issues from the dashboard snapshot
  for (const r of dashboard.repos) {
    if (r.isArchived) continue
    const repoLower = r.fullName.toLowerCase()

    // CI workflow runs (GitHub Events API doesn't include workflow runs)
    for (const wf of r.workflows) {
      if (!wf.updatedAt) continue
      const conclusion = wf.conclusion?.toLowerCase() ?? null
      const status = wf.status.toLowerCase()
      const tone =
        conclusion === 'failure' || conclusion === 'timed_out'
          ? 'danger'
          : conclusion === 'success'
            ? 'success'
            : status === 'in_progress' || status === 'queued'
              ? 'warning'
              : 'neutral'
      events.push({
        id: `ci:${r.fullName}:${wf.id}`,
        kind: 'ci',
        timestamp: wf.updatedAt,
        repoKey: r.key,
        repoFullName: r.fullName,
        accountId: r.accountId,
        actor: 'CI',
        isBot: true,
        action: conclusion ? `workflow ${conclusion}` : `workflow ${status}`,
        title: `${wf.workflowName} #${wf.runNumber}`,
        url: wf.url,
        ref: r.defaultBranch,
        tone,
        source: 'snapshot',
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
    events.push({
      id: `run:${run.id}`,
      kind: 'agent_run',
      timestamp: run.updatedAt || run.createdAt,
      repoKey: run.repoKey,
      repoFullName: run.repoFullName || matched?.fullName || run.repoKey,
      accountId: matched?.accountId ?? null,
      actor: run.t3EnvironmentLabel
        ? `${run.runnerLabel} (${run.t3EnvironmentLabel})`
        : run.runnerLabel,
      isBot: false,
      action: `${run.runnerKind.toUpperCase()} run · ${run.status}`,
      title: run.title,
      subtitle: run.lastMessagePreview || run.error || null,
      url: matched?.url ?? null,
      tone,
      runId: run.id,
      source: 'agent_runs',
    })
  }

  events.sort((a, b) => b.timestamp.localeCompare(a.timestamp))

  return {
    generatedAt: new Date().toISOString(),
    fromCache: !anyLive,
    events: events.slice(0, 400),
    githubEventsCount,
    githubError: errors.length > 0 ? errors[0] : null,
  }
}
