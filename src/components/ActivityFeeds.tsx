import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Bot, CircleDot, ExternalLink, GitPullRequest, Play, RefreshCw, Rocket, Tag } from 'lucide-react'
import { useState } from 'react'
import { triggerWorkflowRerun } from '../functions/dashboard'
import { isMine } from '../lib/authors'
import { resolveRerunErrorFeedback, resolveRerunFeedback } from '../lib/git-workbench'
import { topologicalReleaseOrder } from '../lib/graph'
import { cn, formatRelativeTime, formatShortDate } from '../lib/utils'
import { CiStatusBadge, StackBadge, TechBadge, WorkflowConclusionBadge } from './StatusBadges'
import type { AuthorFilter } from '../lib/authors'
import type { RerunFeedback } from '../lib/git-workbench'
import type { ForgeAccountStatus, RepoRecord } from '../lib/types'

interface FeedCommonProps {
  repos: RepoRecord[]
  onSelectRepo: (repoKey: string) => void
}

interface AuthorFilterProps {
  accounts: ForgeAccountStatus[]
  author: AuthorFilter | undefined
  onChangeAuthor: (author: AuthorFilter | undefined) => void
}

/** All / Me / Others, with the number of items each would show */
function AuthorToggle({
  author,
  total,
  mine,
  onChangeAuthor,
}: Omit<AuthorFilterProps, 'accounts'> & { total: number; mine: number }) {
  const options = [
    { value: undefined, label: 'All', count: total, title: 'By anyone' },
    { value: 'me', label: 'Me', count: mine, title: 'Opened by the owner of one of your forge accounts' },
    { value: 'others', label: 'Others', count: total - mine, title: 'Opened by anyone else' },
  ] as const
  return (
    <div role="group" aria-label="Author" className="inline-flex rounded-lg border border-white/10 bg-[#111622] p-0.5">
      {options.map((o) => (
        <button
          key={o.label}
          type="button"
          title={o.title}
          aria-pressed={author === o.value}
          onClick={() => onChangeAuthor(o.value)}
          className={cn(
            'rounded-md px-2 py-0.5 text-xs font-medium transition',
            author === o.value ? 'bg-sky-500/15 text-sky-200' : 'text-slate-400 hover:text-slate-200',
          )}
        >
          {o.label} <span className="font-mono text-[11px] opacity-70">{o.count}</span>
        </button>
      ))}
    </div>
  )
}

/** The snapshot has only the newest items of a repo: says so where a filter may miss older ones. */
function UnlistedNote({ repos }: { repos: Array<{ key: string; listed: number; open: number }> }) {
  const gaps = repos.filter((r) => r.listed < r.open)
  if (gaps.length === 0) return null
  return (
    <span
      className="cursor-help text-slate-500 underline decoration-dotted underline-offset-2"
      title={gaps.map((r) => `${r.key}: ${r.listed} of ${r.open}`).join('\n')}
    >
      {gaps.reduce((sum, r) => sum + r.open - r.listed, 0)} older ones in {gaps.length}{' '}
      {gaps.length === 1 ? 'repo' : 'repos'} not listed
    </span>
  )
}

export function PrFeedView({
  repos,
  showBots,
  onToggleBots,
  accounts,
  author,
  onChangeAuthor,
  onSelectRepo,
}: FeedCommonProps & AuthorFilterProps & { showBots: boolean; onToggleBots: () => void }) {
  const allPrs = repos
    .flatMap((r) => r.openPrs.map((pr) => ({ pr, repo: r, mine: isMine(accounts, r, pr) })))
    .sort((a, b) => b.pr.updatedAt.localeCompare(a.pr.updatedAt))

  const byAuthor = author ? allPrs.filter((x) => x.mine === (author === 'me')) : allPrs
  const botCount = byAuthor.filter((x) => x.pr.isBot).length
  const visible = showBots ? byAuthor : byAuthor.filter((x) => !x.pr.isBot)
  const countable = showBots ? allPrs : allPrs.filter((x) => !x.pr.isBot)

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-slate-400">
          Showing <span className="font-mono text-slate-200">{visible.length}</span> open pull requests
          {!showBots && botCount > 0 && <span className="text-slate-500"> ({botCount} bot PRs hidden)</span>}{' '}
          <UnlistedNote repos={repos.map((r) => ({ key: r.key, listed: r.openPrs.length, open: r.openPrCount }))} />
        </p>
        <div className="flex items-center gap-2">
          <AuthorToggle
            author={author}
            total={countable.length}
            mine={countable.filter((x) => x.mine).length}
            onChangeAuthor={onChangeAuthor}
          />
          <button
            type="button"
            onClick={onToggleBots}
            className={cn(
              'inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition',
              showBots
                ? 'border-sky-500/40 bg-sky-500/15 text-sky-200'
                : 'border-white/10 bg-[#111622] text-slate-400 hover:text-slate-200',
            )}
          >
            <Bot className="h-3.5 w-3.5" />
            {showBots ? 'Showing bots' : `Show bots (${botCount})`}
          </button>
        </div>
      </div>

      {visible.length === 0 ? (
        <div className="rounded-xl border border-white/8 bg-[#111622] py-14 text-center text-xs text-slate-500">
          No open pull requests in the current filter.
        </div>
      ) : (
        <div className="divide-y divide-white/6 overflow-hidden rounded-xl border border-white/8 bg-[#111622]">
          {visible.map(({ pr, repo }) => (
            <div
              key={`${pr.repoFullName}#${pr.number}`}
              className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 hover:bg-white/[0.025]"
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <GitPullRequest
                    className={cn('h-4 w-4 shrink-0', pr.isDraft ? 'text-slate-500' : 'text-violet-400')}
                  />
                  <button
                    type="button"
                    onClick={() => onSelectRepo(repo.key)}
                    className="font-mono text-xs font-medium text-sky-300 hover:underline"
                  >
                    {repo.key}
                  </button>
                  <span className="font-mono text-[11px] text-slate-500">#{pr.number}</span>
                  <a
                    href={pr.url}
                    target="_blank"
                    rel="noreferrer"
                    className="truncate text-sm font-medium text-slate-100 hover:text-sky-300"
                  >
                    {pr.title}
                  </a>
                  {pr.isDraft && (
                    <span className="rounded bg-slate-700/70 px-1.5 py-0.5 text-[10px] uppercase text-slate-300">
                      Draft
                    </span>
                  )}
                  {pr.isBot && (
                    <span className="rounded bg-slate-700/50 px-1.5 py-0.5 text-[10px] text-slate-400">bot</span>
                  )}
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-slate-500">
                  <span>by {pr.author}</span>
                  <span>·</span>
                  <span>updated {formatRelativeTime(pr.updatedAt)}</span>
                  <TechBadge tech={repo.tech} compact />
                  {repo.stacks.map((s) => (
                    <StackBadge key={s} stack={s} />
                  ))}
                </div>
              </div>

              <div className="flex items-center gap-2.5">
                {pr.reviewDecision && (
                  <span className="rounded border border-white/10 bg-white/5 px-2 py-0.5 text-[10px] font-medium text-slate-300">
                    {pr.reviewDecision.toLowerCase().replace(/_/g, ' ')}
                  </span>
                )}
                <CiStatusBadge state={pr.ciState} />
                <a
                  href={pr.url}
                  target="_blank"
                  rel="noreferrer"
                  className="rounded-lg border border-white/10 p-1.5 text-slate-400 hover:border-white/20 hover:text-white"
                  title="Open PR on GitHub"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                </a>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

export function CiRunsFeedView({ repos, onSelectRepo }: FeedCommonProps) {
  const queryClient = useQueryClient()
  const [rerunStatus, setRerunStatus] = useState<Record<number, RerunFeedback>>({})

  const rerunMutation = useMutation({
    mutationFn: (vars: { repoUrl: string; accountId: string; runId: number }) => triggerWorkflowRerun({ data: vars }),
    onSuccess: (res, vars) => {
      setRerunStatus((prev) => ({
        ...prev,
        [vars.runId]: resolveRerunFeedback(res),
      }))
      if (res.ok) {
        setTimeout(() => {
          queryClient.invalidateQueries({ queryKey: ['dashboard-snapshot'] })
        }, 2500)
      }
    },
    onError: (err, vars) => {
      setRerunStatus((prev) => ({
        ...prev,
        [vars.runId]: resolveRerunErrorFeedback(err),
      }))
    },
  })

  const runs = repos
    .flatMap((repo) => repo.workflows.map((wf) => ({ repo, wf })))
    .sort((a, b) => {
      const weight = (wf: { status: string; conclusion: string | null }) => {
        if (wf.conclusion === 'FAILURE' || wf.conclusion === 'TIMED_OUT') return 0
        if (wf.status === 'IN_PROGRESS' || wf.status === 'QUEUED') return 1
        return 2
      }
      const dw = weight(a.wf) - weight(b.wf)
      if (dw !== 0) return dw
      return b.wf.updatedAt.localeCompare(a.wf.updatedAt)
    })

  if (runs.length === 0) {
    return (
      <div className="rounded-xl border border-white/8 bg-[#111622] py-14 text-center text-xs text-slate-500">
        No GitHub Actions workflow runs found for default branches in this filter.
      </div>
    )
  }

  return (
    <div className="divide-y divide-white/6 overflow-hidden rounded-xl border border-white/8 bg-[#111622]">
      {runs.map(({ repo, wf }) => {
        const isFail = wf.conclusion === 'FAILURE' || wf.conclusion === 'TIMED_OUT'
        const statusMsg = rerunStatus[wf.id]
        return (
          <div
            key={`${repo.fullName}-${wf.id}`}
            className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 hover:bg-white/[0.025]"
          >
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <WorkflowConclusionBadge status={wf.status} conclusion={wf.conclusion} />
                <button
                  type="button"
                  onClick={() => onSelectRepo(repo.key)}
                  className="font-mono text-xs font-semibold text-sky-300 hover:underline"
                >
                  {repo.key}
                </button>
                <span className="text-xs font-medium text-slate-200">{wf.workflowName}</span>
                <span className="font-mono text-[11px] text-slate-500">#{wf.runNumber}</span>
                <TechBadge tech={repo.tech} compact />
              </div>
              {repo.headCommit && (
                <p className="mt-0.5 truncate font-mono text-[11px] text-slate-500">
                  {repo.headCommit.shortOid} · {repo.headCommit.headline}
                </p>
              )}
            </div>

            <div className="flex items-center gap-2">
              <span className="font-mono text-[11px] text-slate-500">{formatRelativeTime(wf.updatedAt)}</span>
              {statusMsg && (
                <span
                  className={cn(
                    'rounded px-2 py-0.5 text-[10px]',
                    statusMsg.ok ? 'bg-sky-500/15 text-sky-300' : 'bg-rose-500/15 text-rose-300',
                  )}
                >
                  {statusMsg.message}
                </span>
              )}
              {isFail && (
                <button
                  type="button"
                  disabled={rerunMutation.isPending}
                  onClick={() =>
                    rerunMutation.mutate({
                      repoUrl: repo.url,
                      accountId: repo.accountId,
                      runId: wf.id,
                    })
                  }
                  className="inline-flex items-center gap-1 rounded-lg border border-rose-500/35 bg-rose-500/15 px-2 py-1 text-[11px] font-medium text-rose-200 hover:bg-rose-500/25 disabled:opacity-50"
                >
                  {rerunMutation.isPending ? (
                    <RefreshCw className="h-3 w-3 animate-spin" />
                  ) : (
                    <Play className="h-3 w-3" />
                  )}
                  Re-run failed
                </button>
              )}
              <a
                href={wf.url}
                target="_blank"
                rel="noreferrer"
                className="rounded-lg border border-white/10 p-1.5 text-slate-400 hover:border-white/20 hover:text-white"
                title="View run on GitHub"
              >
                <ExternalLink className="h-3.5 w-3.5" />
              </a>
            </div>
          </div>
        )
      })}
    </div>
  )
}

export function ReleasesFeedView({ repos, allRepos, onSelectRepo }: FeedCommonProps & { allRepos?: RepoRecord[] }) {
  // Sort the full dependency graph first so transitive edges through repos without
  // unreleased commits (or filtered-out intermediate repos) still determine release order.
  const filteredReadyKeys = new Set(repos.filter((r) => (r.unreleasedCommits ?? 0) > 0).map((r) => r.key))
  const readyRepos = topologicalReleaseOrder(allRepos ?? repos).filter((r) => filteredReadyKeys.has(r.key))

  const recentReleases = repos
    .filter((r) => r.latestRelease !== null)
    .slice()
    .sort((a, b) => (b.latestRelease?.publishedAt ?? '').localeCompare(a.latestRelease?.publishedAt ?? ''))

  return (
    <div className="grid gap-4 lg:grid-cols-2">
      {/* Left: Topological release queue */}
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-amber-300">
            <Rocket className="h-3.5 w-3.5" />
            Pending Release Queue (Dependency Order)
          </h3>
          <span className="font-mono text-[11px] text-slate-500">{readyRepos.length} repos ahead of tag</span>
        </div>

        {readyRepos.length === 0 ? (
          <div className="rounded-xl border border-white/8 bg-[#111622] py-12 text-center text-xs text-slate-500">
            All tagged repos in this filter are up to date with main.
          </div>
        ) : (
          <div className="divide-y divide-white/6 overflow-hidden rounded-xl border border-white/8 bg-[#111622]">
            {readyRepos.map((repo, idx) => {
              const compareUrl =
                repo.latestRelease && repo.defaultBranch
                  ? `${repo.url}/compare/${encodeURIComponent(repo.latestRelease.tagName)}...${encodeURIComponent(repo.defaultBranch)}`
                  : repo.url
              return (
                <div
                  key={repo.key}
                  onClick={() => onSelectRepo(repo.key)}
                  className="flex cursor-pointer items-center justify-between gap-3 px-3.5 py-2.5 hover:bg-white/[0.03]"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-white/6 font-mono text-[10px] text-slate-400">
                      {idx + 1}
                    </span>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-xs font-semibold text-slate-100">{repo.key}</span>
                        <span className="font-mono text-[11px] text-slate-500">{repo.latestRelease?.tagName}</span>
                        <TechBadge tech={repo.tech} compact />
                      </div>
                      {repo.usedBy.length > 0 && (
                        <p className="mt-0.5 truncate text-[10px] text-slate-500">
                          used by: {repo.usedBy.slice(0, 5).join(', ')}
                          {repo.usedBy.length > 5 ? ` +${repo.usedBy.length - 5}` : ''}
                        </p>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center gap-2">
                    <CiStatusBadge state={repo.ciState} compact />
                    <a
                      href={compareUrl}
                      target="_blank"
                      rel="noreferrer"
                      onClick={(e) => e.stopPropagation()}
                      className="rounded-md border border-amber-500/35 bg-amber-500/15 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-amber-300 hover:bg-amber-500/25"
                    >
                      +{repo.unreleasedCommits}
                      {repo.unreleasedCapped ? '+' : ''}
                    </a>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* Right: Chronological releases */}
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-sky-300">
            <Tag className="h-3.5 w-3.5" />
            Latest Releases
          </h3>
          <span className="font-mono text-[11px] text-slate-500">{recentReleases.length} published</span>
        </div>

        <div className="divide-y divide-white/6 overflow-hidden rounded-xl border border-white/8 bg-[#111622]">
          {recentReleases.map((repo) => {
            const rel = repo.latestRelease!
            return (
              <div
                key={repo.key}
                onClick={() => onSelectRepo(repo.key)}
                className="flex cursor-pointer items-center justify-between gap-3 px-3.5 py-2.5 hover:bg-white/[0.03]"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-semibold text-slate-100">{repo.key}</span>
                    <a
                      href={rel.url}
                      target="_blank"
                      rel="noreferrer"
                      onClick={(e) => e.stopPropagation()}
                      className="font-mono text-xs font-medium text-sky-300 hover:underline"
                    >
                      {rel.tagName}
                    </a>
                    {rel.isPrerelease && (
                      <span className="rounded bg-amber-500/20 px-1 text-[9px] uppercase text-amber-300">pre</span>
                    )}
                    <TechBadge tech={repo.tech} compact />
                  </div>
                  <div className="mt-0.5 flex items-center gap-1.5 text-[10px] text-slate-500">
                    <span>{formatShortDate(rel.publishedAt)}</span>
                    <span>·</span>
                    <span>{formatRelativeTime(rel.publishedAt)}</span>
                  </div>
                </div>

                <a
                  href={rel.url}
                  target="_blank"
                  rel="noreferrer"
                  onClick={(e) => e.stopPropagation()}
                  className="rounded-lg border border-white/10 p-1.5 text-slate-400 hover:border-white/20 hover:text-white"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                </a>
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}

export function IssuesFeedView({
  repos,
  accounts,
  author,
  onChangeAuthor,
  onSelectRepo,
}: FeedCommonProps & AuthorFilterProps) {
  const allIssues = repos
    .flatMap((repo) => repo.openIssues.map((issue) => ({ repo, issue, mine: isMine(accounts, repo, issue) })))
    .sort((a, b) => b.issue.updatedAt.localeCompare(a.issue.updatedAt))

  const issues = author ? allIssues.filter((x) => x.mine === (author === 'me')) : allIssues

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-slate-400">
          Showing <span className="font-mono text-slate-200">{issues.length}</span> open issues{' '}
          <UnlistedNote
            repos={repos.map((r) => ({ key: r.key, listed: r.openIssues.length, open: r.openIssueCount }))}
          />
        </p>
        <AuthorToggle
          author={author}
          total={allIssues.length}
          mine={allIssues.filter((x) => x.mine).length}
          onChangeAuthor={onChangeAuthor}
        />
      </div>

      {issues.length === 0 ? (
        <div className="rounded-xl border border-white/8 bg-[#111622] py-14 text-center text-xs text-slate-500">
          No open issues in the current filter.
        </div>
      ) : (
        <div className="divide-y divide-white/6 overflow-hidden rounded-xl border border-white/8 bg-[#111622]">
          {issues.map(({ repo, issue }) => (
            <div
              key={`${issue.repoFullName}#${issue.number}`}
              className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 hover:bg-white/[0.025]"
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <CircleDot className="h-4 w-4 shrink-0 text-emerald-400" />
                  <button
                    type="button"
                    onClick={() => onSelectRepo(repo.key)}
                    className="font-mono text-xs font-medium text-sky-300 hover:underline"
                  >
                    {repo.key}
                  </button>
                  <span className="font-mono text-[11px] text-slate-500">#{issue.number}</span>
                  <a
                    href={issue.url}
                    target="_blank"
                    rel="noreferrer"
                    className="truncate text-sm font-medium text-slate-100 hover:text-sky-300"
                  >
                    {issue.title}
                  </a>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500">
                  <span>by {issue.author}</span>
                  <span>·</span>
                  <span>updated {formatRelativeTime(issue.updatedAt)}</span>
                  {issue.labels.map((l) => (
                    <span
                      key={l.name}
                      className="rounded-full border px-1.5 py-0.2 text-[10px]"
                      style={{
                        borderColor: `#${l.color}55`,
                        backgroundColor: `#${l.color}1f`,
                        color: `#${l.color}`,
                      }}
                    >
                      {l.name}
                    </span>
                  ))}
                </div>
              </div>

              <a
                href={issue.url}
                target="_blank"
                rel="noreferrer"
                className="rounded-lg border border-white/10 p-1.5 text-slate-400 hover:border-white/20 hover:text-white"
              >
                <ExternalLink className="h-3.5 w-3.5" />
              </a>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
