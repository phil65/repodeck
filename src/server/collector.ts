import { getReachable } from '../lib/graph'
import { loadAccountsWithErrors, parseOwnerUrlMeta } from './accounts'
import { scanAgentSetup } from './agent-setup'
import { scanPublishedMcpServer } from './published-mcp'
import { readCache, writeCache } from './cache'
import { getWorkspaceRoot, SNAPSHOT_TTL_MS } from './config'
import { currentFullName, syncForgeAccount } from './forges'
import { markHiddenRepos } from './hidden-repos'
import { readRepoManifest } from './watchers'
import { countLocalCommitsBetween, runPool, scanWorkspace } from './workspace'
import { getEnabledWorkspaceRoots, isServerMirrorMode, listWorkspaceFolderStatuses } from './workspaces'
import type { DashboardSnapshot, ForgeAccountStatus, ForgeKind, RepoRecord, StackSummary, TechTag } from '../lib/types'
import type { NormalizedForgeRepo } from './forges'

function classifyTechFromLanguages(
  languages: Array<{ name: string; color: string | null }>,
  primaryLanguage: { name: string; color: string | null } | null,
): TechTag {
  const names = new Set(languages.map((l) => l.name.toLowerCase()))
  const primary = primaryLanguage?.name.toLowerCase() ?? ''
  const hasPy = names.has('python')
  const hasRs = names.has('rust')
  const hasTs = names.has('typescript') || names.has('javascript')

  if (primary === 'blood') return 'blood'
  if (hasPy && hasRs) return 'py+rs'
  if (hasRs && hasTs) return 'rs+ts'
  if (primary === 'python' || hasPy) return 'python'
  if (primary === 'rust' || hasRs) return 'rust'
  if (primary === 'typescript' || primary === 'javascript' || hasTs) return 'ts'
  return 'other'
}

const PREFERRED_STACK_ROOTS = ['agentpool', 'contexter', 'mknodes', 'datacook']

function computeStacks(repos: RepoRecord[]): {
  stacks: StackSummary[]
  repoStacks: Map<string, string[]>
} {
  const reqAdj = new Map<string, string[]>()
  for (const r of repos) {
    reqAdj.set(r.key, r.requiredDeps)
  }

  const rootRepos: RepoRecord[] = []
  const seenRootKeys = new Set<string>()
  for (const preferred of PREFERRED_STACK_ROOTS) {
    const match = repos.find(
      (r) => r.name.toLowerCase() === preferred || r.local?.folderName.toLowerCase() === preferred,
    )
    if (match && !seenRootKeys.has(match.key)) {
      seenRootKeys.add(match.key)
      rootRepos.push(match)
    }
  }
  for (const r of repos) {
    if (!seenRootKeys.has(r.key) && r.requiredDeps.length >= 3 && r.usedBy.length === 0 && !r.isArchived) {
      seenRootKeys.add(r.key)
      rootRepos.push(r)
    }
  }

  const stackSets = new Map<string, Set<string>>()
  const stackMeta = new Map<string, { label: string; rootKey: string | null }>()

  for (const rootRepo of rootRepos) {
    const stackId = rootRepo.name.toLowerCase()
    const members = new Set<string>([rootRepo.key, ...getReachable(rootRepo.key, reqAdj)])
    for (const r of repos) {
      const shortName = r.name.toLowerCase()
      if (shortName.startsWith(`${stackId}-`)) {
        members.add(r.key)
      }
      if (stackId === 'agentpool' && r.requiredDeps.some((dep) => dep === 'aclientp' || dep.endsWith('/aclientp'))) {
        members.add(r.key)
      }
      if (stackId === 'mknodes' && shortName === 'mkconvert') {
        members.add(r.key)
      }
    }
    stackSets.set(stackId, members)
    stackMeta.set(stackId, { label: stackId, rootKey: rootRepo.key })
  }

  for (const r of repos) {
    for (const s of r.stacks) {
      if (!stackSets.has(s)) {
        stackSets.set(s, new Set())
        stackMeta.set(s, { label: s, rootKey: null })
      }
      stackSets.get(s)!.add(r.key)
    }
    for (const topic of r.topics) {
      if (topic.startsWith('stack-') && topic.length > 6) {
        const id = topic.slice(6)
        if (!stackSets.has(id)) {
          stackSets.set(id, new Set())
          stackMeta.set(id, { label: id, rootKey: null })
        }
        stackSets.get(id)!.add(r.key)
      }
    }
  }

  const repoStacks = new Map<string, string[]>()
  const standaloneMembers = new Set<string>()

  for (const r of repos) {
    const assigned: string[] = []
    for (const [stackId, set] of stackSets) {
      if (set.has(r.key)) assigned.push(stackId)
    }
    if (assigned.length === 0) {
      assigned.push('standalone')
      standaloneMembers.add(r.key)
    }
    repoStacks.set(r.key, assigned)
  }

  const stacks: StackSummary[] = []
  for (const [id, set] of stackSets) {
    const meta = stackMeta.get(id)!
    stacks.push({
      id,
      label: meta.label,
      rootKey: meta.rootKey,
      repoKeys: [...set].sort(),
    })
  }
  if (standaloneMembers.size > 0) {
    stacks.push({
      id: 'standalone',
      label: 'standalone',
      rootKey: null,
      repoKeys: [...standaloneMembers].sort(),
    })
  }

  return { stacks, repoStacks }
}

const DASHBOARD_CACHE_KEY = 'dashboard_snapshot_v7'
let inFlightDashboard: Promise<DashboardSnapshot> | null = null

/**
 * Returns the cached dashboard snapshot immediately without blocking on live network/git I/O.
 * If the cache is stale or missing, kicks off a deduplicated background refresh.
 */
export async function readCachedDashboardSnapshot(): Promise<DashboardSnapshot | null> {
  const isServerMirror = isServerMirrorMode()
  const cached = await readCache<DashboardSnapshot>(DASHBOARD_CACHE_KEY, SNAPSHOT_TTL_MS)
  if (!cached) {
    void refreshDashboardSnapshot({ force: false }).catch(() => {})
    return null
  }
  if (!cached.isFresh) {
    void refreshDashboardSnapshot({ force: false }).catch(() => {})
  }
  return markHiddenRepos({
    ...cached.data,
    isServerMirror,
    workspaceFolders: cached.data.workspaceFolders ?? (await listWorkspaceFolderStatuses()),
    fromCache: true,
  })
}

export async function collectDashboardSnapshot(options?: { force?: boolean }): Promise<DashboardSnapshot> {
  const isServerMirror = isServerMirrorMode()
  if (!options?.force) {
    const cached = await readCache<DashboardSnapshot>(DASHBOARD_CACHE_KEY, SNAPSHOT_TTL_MS)
    if (cached) {
      if (!cached.isFresh) {
        void refreshDashboardSnapshot({ force: false }).catch(() => {})
      }
      return markHiddenRepos({
        ...cached.data,
        isServerMirror,
        workspaceFolders: cached.data.workspaceFolders ?? (await listWorkspaceFolderStatuses()),
        fromCache: true,
      })
    }
  }

  return markHiddenRepos(await refreshDashboardSnapshot(options))
}

function refreshDashboardSnapshot(options?: { force?: boolean }): Promise<DashboardSnapshot> {
  if (!options?.force && inFlightDashboard) {
    return inFlightDashboard
  }
  const promise = computeDashboardSnapshot(options).finally(() => {
    if (inFlightDashboard === promise) {
      inFlightDashboard = null
    }
  })
  if (!options?.force) {
    inFlightDashboard = promise
  }
  return promise
}

async function computeDashboardSnapshot(options?: { force?: boolean }): Promise<DashboardSnapshot> {
  const cacheKey = DASHBOARD_CACHE_KEY
  const isServerMirror = isServerMirrorMode()

  const [workspaceRoots, workspaceFolders, { accounts: configuredAccounts, errors: configErrors }] = await Promise.all([
    getEnabledWorkspaceRoots(),
    listWorkspaceFolderStatuses(),
    loadAccountsWithErrors(),
  ])
  const workspaceRoot = workspaceRoots[0] ?? getWorkspaceRoot()

  // Allowed host/owner keys for local workspace matching (excludes upstream clones!)
  const allowedHostOwners = new Set<string>()
  const accountByHostOwner = new Map<string, { id: string; label: string; forge: ForgeKind }>()
  for (const acct of configuredAccounts) {
    if (!acct.enabled) continue
    const meta = parseOwnerUrlMeta(acct.url)
    const key = `${meta.host}/${meta.owner}`.toLowerCase()
    allowedHostOwners.add(key)
    accountByHostOwner.set(key, {
      id: acct.id,
      label: acct.label,
      forge: acct.forge ?? meta.inferredForge,
    })
  }

  const [accountResults, wsData] = await Promise.all([
    Promise.all(configuredAccounts.map((acct) => syncForgeAccount(acct, { force: options?.force }))),
    scanWorkspace(workspaceRoots, allowedHostOwners.size > 0 ? allowedHostOwners : null),
  ])

  const accountStatuses: ForgeAccountStatus[] = accountResults.map((res, idx) => ({
    id: res.accountId,
    label: res.label,
    url: res.url,
    forge: res.forge,
    host: res.host,
    owner: res.owner,
    enabled: res.enabled,
    repoCount: res.repos.length,
    error: res.error,
    tokenEnv: configuredAccounts[idx]?.tokenEnv,
    baseUrl: configuredAccounts[idx]?.baseUrl,
  }))

  const remoteByCanonical = new Map<string, NormalizedForgeRepo>()
  for (const res of accountResults) {
    for (const r of res.repos) {
      if (!remoteByCanonical.has(r.canonicalKey)) {
        remoteByCanonical.set(r.canonicalKey, r)
      }
    }
  }

  // The remote of each checkout. One that is not listed may have been renamed since it was cloned
  const remoteOfLocal = new Map<string, NormalizedForgeRepo>()
  await runPool(wsData.repos, 6, async (local) => {
    let remote = remoteByCanonical.get(local.canonicalKey)
    if (!remote) {
      const idx = accountStatuses.findIndex(
        (a) =>
          a.enabled &&
          !a.error &&
          `${a.host}/${a.owner}`.toLowerCase() === `${local.host}/${local.owner}`.toLowerCase(),
      )
      const fullName = idx >= 0 ? await currentFullName(configuredAccounts[idx]!, local.remoteFullName) : null
      remote = remoteByCanonical.get(`${local.host}/${fullName}`.toLowerCase())
    }
    if (remote) remoteOfLocal.set(local.localPath, remote)
  })

  const records: RepoRecord[] = []
  const seenCanonical = new Set<string>()
  const usedKeys = new Set<string>()

  // 1. Local workspace checkouts matched against their forge remote (parallelized)
  const localRecords = await Promise.all(
    wsData.repos.map(async (local): Promise<RepoRecord> => {
      seenCanonical.add(local.canonicalKey)
      const remote = remoteOfLocal.get(local.localPath)
      if (remote) seenCanonical.add(remote.canonicalKey)
      const key = local.repoKey
      usedKeys.add(key)

      let unreleasedCommits = remote?.unreleasedCommits ?? null
      let unreleasedCapped = remote?.unreleasedCapped ?? false

      const [exactUnreleased, manifestRes, agentSetup, publishedMcp] = await Promise.all([
        unreleasedCapped && remote?.latestRelease?.commitOid && remote.headCommit?.oid
          ? countLocalCommitsBetween(local.localPath, remote.latestRelease.commitOid, remote.headCommit.oid)
          : Promise.resolve(null),
        readRepoManifest(local.localPath),
        scanAgentSetup(local.localPath),
        scanPublishedMcpServer(local.localPath),
      ])

      if (exactUnreleased !== null) {
        unreleasedCommits = exactUnreleased
        unreleasedCapped = false
      }

      const tech: TechTag =
        local.tech !== 'other'
          ? local.tech
          : remote
            ? classifyTechFromLanguages(remote.languages, remote.primaryLanguage)
            : 'other'

      const { manifest } = manifestRes
      const fallbackAcct = accountByHostOwner.get(`${local.host}/${local.owner}`.toLowerCase())

      return {
        key,
        forge: remote?.forge ?? fallbackAcct?.forge ?? 'github',
        accountId: remote?.accountId ?? fallbackAcct?.id ?? `local:${local.host}/${local.owner}`,
        accountLabel: remote?.accountLabel ?? fallbackAcct?.label ?? `${local.host} (@${local.owner})`,
        host: remote?.host ?? local.host,
        fullName: remote?.fullName ?? local.remoteFullName,
        name: remote?.name ?? local.remoteRepoName,
        owner: remote?.owner ?? local.owner,
        url: remote?.url ?? `https://${local.host}/${local.remoteFullName}`,
        description: remote?.description ?? null,
        isPrivate: remote?.isPrivate ?? false,
        isArchived: remote?.isArchived ?? local.git.isRetired,
        isHidden: false,
        pushedAt: remote?.pushedAt ?? null,
        primaryLanguage: remote?.primaryLanguage ?? null,
        languages: remote?.languages ?? [],
        topics: remote?.topics ?? [],
        tech,
        manifests: local.manifests,
        stacks: manifest?.stacks ?? [],
        requiredDeps: wsData.requiredDeps.get(key) ?? [],
        optionalDeps: wsData.optionalDeps.get(key) ?? [],
        usedBy: wsData.usedBy.get(key) ?? [],
        optionalUsedBy: wsData.optionalUsedBy.get(key) ?? [],
        defaultBranch: remote?.defaultBranch ?? local.git.branch,
        headCommit: remote?.headCommit ?? null,
        ciState: remote?.ciState ?? 'NONE',
        workflows: remote?.workflows ?? [],
        latestRelease: remote?.latestRelease ?? null,
        unreleasedCommits,
        unreleasedCapped,
        openPrCount: remote?.openPrCount ?? 0,
        openPrs: (remote?.openPrs ?? []).map((pr) => ({ ...pr, repoKey: key })),
        openIssueCount: remote?.openIssueCount ?? 0,
        openIssues: (remote?.openIssues ?? []).map((iss) => ({ ...iss, repoKey: key })),
        local: local.git,
        agentSetup,
        publishedMcp,
      }
    }),
  )
  records.push(...localRecords)

  // 2. Remote-only repositories across all enabled forge accounts
  for (const res of accountResults) {
    for (const remote of res.repos) {
      if (seenCanonical.has(remote.canonicalKey)) continue
      seenCanonical.add(remote.canonicalKey)

      const baseKey = remote.fullName.toLowerCase()
      const key = usedKeys.has(baseKey) ? `${remote.host}/${baseKey}` : baseKey
      usedKeys.add(key)

      records.push({
        key,
        forge: remote.forge,
        accountId: remote.accountId,
        accountLabel: remote.accountLabel,
        host: remote.host,
        fullName: remote.fullName,
        name: remote.name,
        owner: remote.owner,
        url: remote.url,
        description: remote.description,
        isPrivate: remote.isPrivate,
        isArchived: remote.isArchived,
        isHidden: false,
        pushedAt: remote.pushedAt,
        primaryLanguage: remote.primaryLanguage,
        languages: remote.languages,
        topics: remote.topics,
        tech: classifyTechFromLanguages(remote.languages, remote.primaryLanguage),
        manifests: [],
        stacks: [],
        requiredDeps: [],
        optionalDeps: [],
        usedBy: [],
        optionalUsedBy: [],
        defaultBranch: remote.defaultBranch,
        headCommit: remote.headCommit,
        ciState: remote.ciState,
        workflows: remote.workflows,
        latestRelease: remote.latestRelease,
        unreleasedCommits: remote.unreleasedCommits,
        unreleasedCapped: remote.unreleasedCapped,
        openPrCount: remote.openPrCount,
        openPrs: remote.openPrs.map((pr) => ({ ...pr, repoKey: key })),
        openIssueCount: remote.openIssueCount,
        openIssues: remote.openIssues.map((iss) => ({ ...iss, repoKey: key })),
        local: null,
        agentSetup: null,
        publishedMcp: null,
      })
    }
  }

  const { stacks, repoStacks } = computeStacks(records)
  for (const r of records) {
    r.stacks = repoStacks.get(r.key) ?? ['standalone']
  }

  records.sort((a, b) => (b.pushedAt ?? '').localeCompare(a.pushedAt ?? ''))

  const errors = accountStatuses.filter((a) => a.enabled && a.error).map((a) => `${a.label}: ${a.error}`)

  const primaryOwner = accountStatuses.find((a) => a.enabled)?.owner ?? null

  const snapshot: DashboardSnapshot = {
    generatedAt: new Date().toISOString(),
    workspaceRoot,
    workspaceFolders,
    isServerMirror,
    githubUser: primaryOwner,
    githubError: [...configErrors, ...errors].join(' | ') || null,
    accounts: accountStatuses,
    rateLimit: null,
    fromCache: false,
    stacks,
    repos: records,
  }

  // Also with a failed account: its repos are the ones of its last sync, and `githubError` says so
  await writeCache(cacheKey, snapshot)

  return snapshot
}
