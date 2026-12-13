import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { parse as parseToml } from 'smol-toml'
import {
  compareVersions,
  getReleaseTuple,
  satisfiesVersionSpec,
} from '../lib/versions'
import { getAllowedHostOwners } from './accounts'
import { readCache, writeCache } from './cache'
import { scanWorkspace } from './workspace'
import { getEnabledWorkspaceRoots, resolveRepoLocalPath } from './workspaces'

const execFileAsync = promisify(execFile)

export type DepEcosystem = 'pypi' | 'crates' | 'npm'
export type DepGroup = 'runtime' | 'dev' | 'optional' | 'peer' | 'build'
export type BumpSeverity = 'major' | 'minor' | 'patch'

export interface OutdatedDepEntry {
  repoKey: string
  ecosystem: DepEcosystem
  name: string
  group: DepGroup
  /** Real `[dependency-groups]` name for uv deps (e.g. "docs", "lint", "dev") */
  depGroupName?: string
  spec: string
  locked: string
  latest: string
  severity: BumpSeverity
  /** True when the manifest spec has an upper bound or incompatible range blocking `latest` */
  constrained: boolean
  /** True when this package is one of your own workspace repos */
  isOwnStack: boolean
  /** Repo key in ~/dev/oss if `isOwnStack` is true */
  ownRepoKey: string | null
  registryUrl: string
}

/** A dep whose registry lookup failed, so whether it is up to date is unknown. */
export interface UncheckedDepEntry {
  repoKey: string
  ecosystem: DepEcosystem
  name: string
  group: DepGroup
  locked: string
  error: string
}

export interface RepoDepsSummary {
  repoKey: string
  ecosystems: DepEcosystem[]
  totalDirect: number
  outdatedCount: number
  ownStackOutdatedCount: number
  majorOutdatedCount: number
  outdated: OutdatedDepEntry[]
  unchecked: UncheckedDepEntry[]
}

export interface OutdatedDepsSnapshot {
  generatedAt: string
  fromCache: boolean
  uniquePackagesChecked: number
  durationMs: number
  totalOutdated: number
  totalOwnStackOutdated: number
  byRepo: Record<string, RepoDepsSummary>
}

export interface DryRunResult {
  repoKey: string
  ecosystem: DepEcosystem
  cmd: string
  ok: boolean
  exitCode: number
  durationMs: number
  output: string
  ranAt: string
}

const DEPS_SNAPSHOT_TTL_MS = 20 * 60 * 1000 // 20 min
const REGISTRY_CACHE_TTL_MS = 30 * 60 * 1000 // 30 min

type CargoDepLocation =
  | { kind: 'root' }
  | { kind: 'workspace-deps'; depKey: string }
  | { kind: 'member'; packageName: string }

interface RawDirectDep {
  ecosystem: DepEcosystem
  name: string
  spec: string
  group: DepGroup
  depGroupName?: string
  cargoLocation?: CargoDepLocation
  locked: string | null
}

function normPyName(name: string): string {
  return name.trim().replace(/[-_.]+/g, '-').toLowerCase()
}

function classifyBump(locked: string, latest: string): BumpSeverity {
  const pa = getReleaseTuple(locked)
  const pb = getReleaseTuple(latest)
  if (!pa || !pb) return 'minor'
  if ((pb.nums[0] ?? 0) > (pa.nums[0] ?? 0)) return 'major'
  if ((pb.nums[1] ?? 0) > (pa.nums[1] ?? 0)) return 'minor'
  return 'patch'
}

function isLatestConstrained(
  ecosystem: DepEcosystem,
  spec: string,
  latest: string,
): boolean {
  const s = spec.trim()
  if (!s || s === '*') return false
  return !satisfiesVersionSpec(ecosystem, latest, s)
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await fs.access(p)
    return true
  } catch {
    return false
  }
}

function stripJsonTrailingCommas(input: string): string {
  // Remove trailing commas before `}` or `]` outside strings
  return input.replace(/,\s*([}\]])/g, '$1')
}

async function parseUvLock(repoPath: string): Promise<Map<string, string>> {
  const locked = new Map<string, string>()
  try {
    const raw = await fs.readFile(path.join(repoPath, 'uv.lock'), 'utf8')
    const data = parseToml(raw) as { package?: Array<Record<string, any>> }
    for (const pkg of data.package ?? []) {
      if (typeof pkg.name !== 'string' || typeof pkg.version !== 'string') continue
      // Skip editable workspace packages
      if (pkg.source && typeof pkg.source === 'object' && ('editable' in pkg.source || 'virtual' in pkg.source)) {
        continue
      }
      const norm = normPyName(pkg.name)
      const prev = locked.get(norm)
      if (!prev || compareVersions(pkg.version, prev) > 0) {
        locked.set(norm, pkg.version)
      }
    }
  } catch {
    // No uv.lock or unreadable
  }
  return locked
}

function parsePep508(req: string): { name: string; spec: string } | null {
  const cleaned = req.split(';')[0]?.trim() ?? ''
  if (!cleaned || cleaned.includes('@')) return null // skip direct URL / git / file deps
  const match = cleaned.match(/^([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]*\])?\s*(.*)$/)
  if (!match?.[1]) return null
  return { name: normPyName(match[1]), spec: (match[2] ?? '').trim() }
}

async function extractPythonDeps(repoPath: string): Promise<RawDirectDep[]> {
  const tomlPath = path.join(repoPath, 'pyproject.toml')
  if (!(await fileExists(tomlPath))) return []
  try {
    const [raw, uvLocked] = await Promise.all([
      fs.readFile(tomlPath, 'utf8'),
      parseUvLock(repoPath),
    ])
    const data = parseToml(raw) as Record<string, any>
    const seen = new Map<string, RawDirectDep>()

    const add = (req: string, group: DepGroup, depGroupName?: string) => {
      const parsed = parsePep508(req)
      if (!parsed) return
      if (seen.has(parsed.name)) return
      seen.set(parsed.name, {
        ecosystem: 'pypi',
        name: parsed.name,
        spec: parsed.spec,
        group,
        depGroupName,
        locked: uvLocked.get(parsed.name) ?? null,
      })
    }

    for (const r of (data.project?.dependencies ?? []) as unknown[]) {
      if (typeof r === 'string') add(r, 'runtime')
    }
    if (data.project?.['optional-dependencies'] && typeof data.project['optional-dependencies'] === 'object') {
      for (const [extraName, list] of Object.entries(data.project['optional-dependencies'])) {
        if (Array.isArray(list)) {
          for (const r of list) {
            if (typeof r === 'string') add(r, 'optional', extraName)
          }
        }
      }
    }
    if (data['dependency-groups'] && typeof data['dependency-groups'] === 'object') {
      for (const [groupName, list] of Object.entries(data['dependency-groups'])) {
        if (Array.isArray(list)) {
          for (const r of list) {
            if (typeof r === 'string') add(r, 'dev', groupName)
          }
        }
      }
    }

    return [...seen.values()]
  } catch {
    return []
  }
}

async function parseCargoLock(repoPath: string): Promise<Map<string, string[]>> {
  const locked = new Map<string, string[]>()
  try {
    const raw = await fs.readFile(path.join(repoPath, 'Cargo.lock'), 'utf8')
    const data = parseToml(raw) as { package?: Array<Record<string, any>> }
    for (const pkg of data.package ?? []) {
      if (typeof pkg.name !== 'string' || typeof pkg.version !== 'string') continue
      if (typeof pkg.source !== 'string' || !pkg.source.includes('crates.io')) continue
      const key = pkg.name.toLowerCase()
      const list = locked.get(key) ?? []
      list.push(pkg.version)
      locked.set(key, list)
    }
  } catch {
    // No Cargo.lock
  }
  return locked
}

async function extractRustDeps(repoPath: string): Promise<RawDirectDep[]> {
  const tomlPath = path.join(repoPath, 'Cargo.toml')
  if (!(await fileExists(tomlPath))) return []
  try {
    const [raw, cargoLocked] = await Promise.all([
      fs.readFile(tomlPath, 'utf8'),
      parseCargoLock(repoPath),
    ])
    const top = parseToml(raw) as Record<string, any>
    const seen = new Map<string, RawDirectDep>()

    const collectTable = (
      table: unknown,
      group: DepGroup,
      locationFactory: (depKey: string) => CargoDepLocation,
    ) => {
      if (!table || typeof table !== 'object') return
      for (const [depName, val] of Object.entries(table as Record<string, any>)) {
        let pkgName = depName
        let spec = ''
        if (typeof val === 'string') {
          spec = val
        } else if (val && typeof val === 'object') {
          if (val.path || val.git || val.workspace) continue
          if (typeof val.package === 'string') pkgName = val.package
          if (typeof val.version === 'string') spec = val.version
        }
        const key = pkgName.toLowerCase()
        if (seen.has(key)) continue
        const versions = cargoLocked.get(key)
        let locked: string | null = null
        if (versions && versions.length > 0) {
          // Pick the highest locked version satisfying this manifest's requirement,
          // so a newer transitive version of the same crate doesn't hide an outdated direct dep.
          const matching = spec
            ? versions.filter((v) => satisfiesVersionSpec('crates', v, spec))
            : versions
          const pool = matching.length > 0 ? matching : versions
          locked = pool.slice().sort((a, b) => compareVersions(a, b, 'crates')).at(-1) ?? null
        }
        seen.set(key, {
          ecosystem: 'crates',
          name: pkgName,
          spec,
          group,
          cargoLocation: locationFactory(depName),
          locked,
        })
      }
    }

    const rootPkgName =
      typeof top.package?.name === 'string' ? (top.package.name as string) : null
    const rootLoc = (): CargoDepLocation =>
      rootPkgName && top.workspace ? { kind: 'member', packageName: rootPkgName } : { kind: 'root' }

    collectTable(top.dependencies, 'runtime', () => rootLoc())
    collectTable(top.workspace?.dependencies, 'runtime', (depKey) => ({
      kind: 'workspace-deps',
      depKey,
    }))
    collectTable(top['build-dependencies'], 'build', () => rootLoc())
    collectTable(top['dev-dependencies'], 'dev', () => rootLoc())

    // Also inspect workspace members for non-workspace direct crates
    const members: string[] = Array.isArray(top.workspace?.members)
      ? top.workspace.members.filter((x: unknown): x is string => typeof x === 'string')
      : []
    for (const pattern of members) {
      const clean = pattern.replace(/\/+$/, '')
      const memberDirs: string[] = []
      if (!clean.includes('*')) {
        memberDirs.push(path.join(repoPath, clean))
      } else {
        const parts = clean.split('/')
        if (parts.length === 2 && parts[1] === '*') {
          try {
            const entries = await fs.readdir(path.join(repoPath, parts[0]!), { withFileTypes: true })
            for (const e of entries) {
              if (e.isDirectory()) memberDirs.push(path.join(repoPath, parts[0]!, e.name))
            }
          } catch {
            // ignore
          }
        }
      }
      for (const mDir of memberDirs) {
        try {
          const mRaw = await fs.readFile(path.join(mDir, 'Cargo.toml'), 'utf8')
          const mData = parseToml(mRaw) as Record<string, any>
          const mPkgName = typeof mData.package?.name === 'string' ? mData.package.name : ''
          const memberLoc = (): CargoDepLocation =>
            mPkgName ? { kind: 'member', packageName: mPkgName } : { kind: 'root' }
          collectTable(mData.dependencies, 'runtime', memberLoc)
          collectTable(mData['build-dependencies'], 'build', memberLoc)
          collectTable(mData['dev-dependencies'], 'dev', memberLoc)
        } catch {
          // ignore
        }
      }
    }

    return [...seen.values()]
  } catch {
    return []
  }
}

async function parseBunOrNpmLock(repoPath: string): Promise<Map<string, string>> {
  const locked = new Map<string, string>()

  // 1. Try bun.lock (JSONC)
  try {
    const raw = await fs.readFile(path.join(repoPath, 'bun.lock'), 'utf8')
    const data = JSON.parse(stripJsonTrailingCommas(raw)) as {
      packages?: Record<string, [string, ...unknown[]]>
    }
    for (const [key, tuple] of Object.entries(data.packages ?? {})) {
      const ident = Array.isArray(tuple) ? tuple[0] : null
      if (typeof ident !== 'string') continue
      const atIdx = ident.lastIndexOf('@')
      if (atIdx <= 0) continue
      const pkgName = ident.slice(0, atIdx)
      const version = ident.slice(atIdx + 1)
      // Prefer top-level keys (no nested "/" path like "foo/bar" unless scoped "@scope/pkg")
      const isTopLevel = key === pkgName
      if (isTopLevel || !locked.has(pkgName)) {
        locked.set(pkgName, version)
      }
    }
    if (locked.size > 0) return locked
  } catch {
    // Fall through to package-lock.json
  }

  // 2. Fallback: package-lock.json
  try {
    const raw = await fs.readFile(path.join(repoPath, 'package-lock.json'), 'utf8')
    const data = JSON.parse(raw) as { packages?: Record<string, { version?: string }> }
    for (const [pkgPath, entry] of Object.entries(data.packages ?? {})) {
      if (!pkgPath.startsWith('node_modules/') || typeof entry?.version !== 'string') continue
      const rest = pkgPath.slice('node_modules/'.length)
      if (rest.includes('node_modules/')) continue
      locked.set(rest, entry.version)
    }
  } catch {
    // No lockfile
  }

  return locked
}

async function extractNpmDeps(repoPath: string): Promise<RawDirectDep[]> {
  const pkgPath = path.join(repoPath, 'package.json')
  if (!(await fileExists(pkgPath))) return []
  try {
    const [raw, npmLocked] = await Promise.all([
      fs.readFile(pkgPath, 'utf8'),
      parseBunOrNpmLock(repoPath),
    ])
    const data = JSON.parse(raw) as Record<string, any>
    const seen = new Map<string, RawDirectDep>()

    const collect = (obj: unknown, group: DepGroup) => {
      if (!obj || typeof obj !== 'object') return
      for (const [name, specRaw] of Object.entries(obj as Record<string, unknown>)) {
        if (typeof specRaw !== 'string') continue
        if (
          specRaw.startsWith('workspace:') ||
          specRaw.startsWith('file:') ||
          specRaw.startsWith('link:') ||
          specRaw.startsWith('git') ||
          specRaw.startsWith('http')
        ) {
          continue
        }
        if (seen.has(name)) continue
        seen.set(name, {
          ecosystem: 'npm',
          name,
          spec: specRaw,
          group,
          locked: npmLocked.get(name) ?? null,
        })
      }
    }

    collect(data.dependencies, 'runtime')
    collect(data.devDependencies, 'dev')
    collect(data.peerDependencies, 'peer')

    return [...seen.values()]
  } catch {
    return []
  }
}

function cratesSparseIndexUrl(crateName: string): string {
  const lower = crateName.toLowerCase()
  if (lower.length === 1) return `https://index.crates.io/1/${lower}`
  if (lower.length === 2) return `https://index.crates.io/2/${lower}`
  if (lower.length === 3) return `https://index.crates.io/3/${lower[0]}/${lower}`
  return `https://index.crates.io/${lower.slice(0, 2)}/${lower.slice(2, 4)}/${lower}`
}

/** `version: null` means the registry answered, but has no (stable) release of that name. */
type RegistryLookup = { version: string | null } | { error: string }

function failedLookup(res: Response): RegistryLookup {
  // Not on the registry (e.g. a git or private package): there is nothing to compare with.
  if (res.status === 404) return { version: null }
  return { error: `HTTP ${res.status}` }
}

async function fetchLatestFromRegistry(
  ecosystem: DepEcosystem,
  name: string,
): Promise<RegistryLookup> {
  try {
    if (ecosystem === 'pypi') {
      const res = await fetch(`https://pypi.org/pypi/${encodeURIComponent(name)}/json`, {
        headers: { 'User-Agent': 'repodeck' },
        signal: AbortSignal.timeout(7000),
      })
      if (!res.ok) return failedLookup(res)
      const data = (await res.json()) as { info?: { version?: string } }
      return { version: data.info?.version ?? null }
    }

    if (ecosystem === 'crates') {
      const res = await fetch(cratesSparseIndexUrl(name), {
        headers: { 'User-Agent': 'repodeck' },
        signal: AbortSignal.timeout(7000),
      })
      if (!res.ok) return failedLookup(res)
      const text = await res.text()
      let best: string | null = null
      for (const line of text.split('\n')) {
        const trimmed = line.trim()
        if (!trimmed) continue
        try {
          const entry = JSON.parse(trimmed) as { vers?: string; yanked?: boolean }
          if (!entry.vers || entry.yanked) continue
          const parsed = getReleaseTuple(entry.vers)
          if (!parsed || parsed.isPre) continue
          if (!best || compareVersions(entry.vers, best, 'crates') > 0) {
            best = entry.vers
          }
        } catch {
          // ignore bad line
        }
      }
      return { version: best }
    }

    // npm
    const res = await fetch(
      `https://registry.npmjs.org/${encodeURIComponent(name)}/latest`,
      {
        headers: { 'User-Agent': 'repodeck' },
        signal: AbortSignal.timeout(7000),
      },
    )
    if (!res.ok) return failedLookup(res)
    const data = (await res.json()) as { version?: string }
    return { version: data.version ?? null }
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) }
  }
}

function registryPageUrl(ecosystem: DepEcosystem, name: string): string {
  if (ecosystem === 'pypi') return `https://pypi.org/project/${encodeURIComponent(name)}/`
  if (ecosystem === 'crates') return `https://crates.io/crates/${encodeURIComponent(name)}`
  return `https://www.npmjs.com/package/${name}`
}

async function runPool<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let idx = 0
  async function next() {
    while (idx < items.length) {
      const i = idx++
      results[i] = await worker(items[i]!)
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => next()))
  return results
}

const DEPS_CACHE_KEY = 'outdated_deps_snapshot_v3'
let inFlightDeps: Promise<OutdatedDepsSnapshot> | null = null

/** Reads the cached outdated-deps snapshot from disk without triggering registry checks. */
export async function readCachedOutdatedDepsSnapshot(): Promise<OutdatedDepsSnapshot | null> {
  const cached = await readCache<OutdatedDepsSnapshot>(DEPS_CACHE_KEY)
  return cached ? { ...cached.data, fromCache: true } : null
}

export async function collectOutdatedDepsSnapshot(options?: {
  force?: boolean
  /** Re-read local manifests/lockfiles without re-fetching fresh registry entries. */
  refreshLockfiles?: boolean
}): Promise<OutdatedDepsSnapshot> {
  if (!options?.force && !options?.refreshLockfiles) {
    const cached = await readCache<OutdatedDepsSnapshot>(DEPS_CACHE_KEY, DEPS_SNAPSHOT_TTL_MS)
    if (cached) {
      if (!cached.isFresh) {
        void refreshOutdatedDepsSnapshot({ force: false }).catch(() => {})
      }
      return { ...cached.data, fromCache: true }
    }
  }

  return refreshOutdatedDepsSnapshot(options)
}

function refreshOutdatedDepsSnapshot(options?: {
  force?: boolean
  refreshLockfiles?: boolean
}): Promise<OutdatedDepsSnapshot> {
  if (!options?.force && !options?.refreshLockfiles && inFlightDeps) {
    return inFlightDeps
  }
  const promise = computeOutdatedDepsSnapshot(options).finally(() => {
    if (inFlightDeps === promise) {
      inFlightDeps = null
    }
  })
  if (!options?.force && !options?.refreshLockfiles) {
    inFlightDeps = promise
  }
  return promise
}

async function computeOutdatedDepsSnapshot(options?: {
  force?: boolean
  refreshLockfiles?: boolean
}): Promise<OutdatedDepsSnapshot> {
  const cacheKey = DEPS_CACHE_KEY

  const t0 = Date.now()
  const [workspaceRoots, allowedHostOwners] = await Promise.all([
    getEnabledWorkspaceRoots(),
    getAllowedHostOwners(),
  ])
  const ws = await scanWorkspace(
    workspaceRoots,
    allowedHostOwners.size > 0 ? allowedHostOwners : null,
  )

  // Map `ecosystem:normalizedName` -> canonical repoKey (`owner/repo`) for ecosystem-safe own-stack detection
  const ownPkgOwner = new Map<string, string>()
  for (const r of ws.repos) {
    for (const entry of r.providedPackages) {
      const colonIdx = entry.indexOf(':')
      if (colonIdx > 0) {
        const eco = entry.slice(0, colonIdx)
        const pkg = entry.slice(colonIdx + 1)
        const norm = eco === 'pypi' ? normPyName(pkg) : pkg.toLowerCase()
        ownPkgOwner.set(`${eco}:${norm}`, r.repoKey)
      }
    }
  }

  // Step 1: Parse manifests + lockfiles concurrently across all local workspace repos
  const perRepoDeps = await runPool(ws.repos, 10, async (repo) => {
    const [py, rs, js] = await Promise.all([
      extractPythonDeps(repo.localPath),
      extractRustDeps(repo.localPath),
      extractNpmDeps(repo.localPath),
    ])
    return {
      repoKey: repo.repoKey,
      deps: [...py, ...rs, ...js],
    }
  })

  // Step 2: Deduplicate all unique (ecosystem, name) pairs that have a locked version
  const uniqueKeys = new Map<string, { ecosystem: DepEcosystem; name: string }>()
  for (const { deps } of perRepoDeps) {
    for (const d of deps) {
      if (!d.locked) continue
      const k = `${d.ecosystem}:${d.name.toLowerCase()}`
      if (!uniqueKeys.has(k)) {
        uniqueKeys.set(k, { ecosystem: d.ecosystem, name: d.name })
      }
    }
  }

  // Step 3: Load registry version cache, only fetch missing/stale entries (or all if force)
  const regCacheKey = 'registry_latest_versions_v1'
  const regCached = await readCache<Record<string, { version: string; checkedAt: number }>>(
    regCacheKey,
  )
  const regMap: Record<string, { version: string; checkedAt: number }> = {
    ...(regCached?.data ?? {}),
  }

  const now = Date.now()
  const toFetch: Array<{ key: string; ecosystem: DepEcosystem; name: string }> = []
  for (const [key, meta] of uniqueKeys) {
    const hit = regMap[key]
    if (!options?.force && hit && now - hit.checkedAt < REGISTRY_CACHE_TTL_MS) {
      continue
    }
    toFetch.push({ key, ...meta })
  }

  const lookupErrors = new Map<string, string>()
  if (toFetch.length > 0) {
    const fetched = await runPool(toFetch, 18, async (item) => {
      const lookup = await fetchLatestFromRegistry(item.ecosystem, item.name)
      return { key: item.key, lookup }
    })
    for (const { key, lookup } of fetched) {
      if ('error' in lookup) {
        lookupErrors.set(key, lookup.error)
      } else if (lookup.version) {
        regMap[key] = { version: lookup.version, checkedAt: now }
      }
    }
    await writeCache(regCacheKey, regMap)
  }

  // Step 4: Build per-repo outdated summaries
  const byRepo: Record<string, RepoDepsSummary> = {}
  let totalOutdated = 0
  let totalOwnStackOutdated = 0

  for (const { repoKey, deps } of perRepoDeps) {
    const ecosystems = [...new Set(deps.map((d) => d.ecosystem))]
    const outdated: OutdatedDepEntry[] = []
    const unchecked: UncheckedDepEntry[] = []

    for (const d of deps) {
      if (!d.locked) continue
      const regKey = `${d.ecosystem}:${d.name.toLowerCase()}`
      const latest = regMap[regKey]?.version
      if (!latest || compareVersions(latest, d.locked, d.ecosystem) <= 0) {
        // Not known to be outdated. An older cached version can't vouch for "up to date" either.
        const error = lookupErrors.get(regKey)
        if (error) {
          unchecked.push({
            repoKey,
            ecosystem: d.ecosystem,
            name: d.name,
            group: d.group,
            locked: d.locked,
            error,
          })
        }
        continue
      }

      const severity = classifyBump(d.locked, latest)
      const constrained = isLatestConstrained(d.ecosystem, d.spec, latest)
      const ecoNormName = d.ecosystem === 'pypi' ? normPyName(d.name) : d.name.toLowerCase()
      const ownRepoKey = ownPkgOwner.get(`${d.ecosystem}:${ecoNormName}`) ?? null
      const isOwnStack = Boolean(ownRepoKey && ownRepoKey !== repoKey)

      outdated.push({
        repoKey,
        ecosystem: d.ecosystem,
        name: d.name,
        group: d.group,
        depGroupName: d.depGroupName,
        spec: d.spec || '*',
        locked: d.locked,
        latest,
        severity,
        constrained,
        isOwnStack,
        ownRepoKey: isOwnStack ? ownRepoKey : null,
        registryUrl: registryPageUrl(d.ecosystem, d.name),
      })
    }

    // Sort: own-stack first, then major, minor, patch, then name
    const sevWeight: Record<BumpSeverity, number> = { major: 0, minor: 1, patch: 2 }
    outdated.sort((a, b) => {
      if (a.isOwnStack !== b.isOwnStack) return a.isOwnStack ? -1 : 1
      const ds = sevWeight[a.severity] - sevWeight[b.severity]
      if (ds !== 0) return ds
      return a.name.localeCompare(b.name)
    })

    const ownStackOutdatedCount = outdated.filter((o) => o.isOwnStack).length
    const majorOutdatedCount = outdated.filter((o) => o.severity === 'major').length

    totalOutdated += outdated.length
    totalOwnStackOutdated += ownStackOutdatedCount

    byRepo[repoKey] = {
      repoKey,
      ecosystems,
      totalDirect: deps.length,
      outdatedCount: outdated.length,
      ownStackOutdatedCount,
      majorOutdatedCount,
      outdated,
      unchecked,
    }
  }

  const snapshot: OutdatedDepsSnapshot = {
    generatedAt: new Date().toISOString(),
    fromCache: false,
    uniquePackagesChecked: uniqueKeys.size,
    durationMs: Date.now() - t0,
    totalOutdated,
    totalOwnStackOutdated,
    byRepo,
  }

  await writeCache(cacheKey, snapshot)
  return snapshot
}

async function usesNpmInsteadOfBun(repoPath: string): Promise<boolean> {
  const hasBun =
    (await fileExists(path.join(repoPath, 'bun.lock'))) ||
    (await fileExists(path.join(repoPath, 'bun.lockb')))
  if (hasBun) return false
  return fileExists(path.join(repoPath, 'package-lock.json'))
}

async function updateCargoWorkspaceDepVersion(
  repoPath: string,
  depKey: string,
  newVersion: string,
): Promise<boolean> {
  const cargoPath = path.join(repoPath, 'Cargo.toml')
  const raw = await fs.readFile(cargoPath, 'utf8')
  const lines = raw.split('\n')
  let inWorkspaceDeps = false
  let updated = false
  const escaped = depKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const stringFormRe = new RegExp(`^(\\s*${escaped}\\s*=\\s*)(["'])([^"']*)(["'])(.*)$`)
  const tableFormRe = new RegExp(`^(\\s*${escaped}\\s*=\\s*\\{[^}]*version\\s*=\\s*)(["'])([^"']*)(["'])(.*)$`)

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const trimmed = line.trim()
    if (trimmed.startsWith('[')) {
      inWorkspaceDeps = trimmed === '[workspace.dependencies]'
      continue
    }
    if (!inWorkspaceDeps) continue
    if (stringFormRe.test(line)) {
      lines[i] = line.replace(stringFormRe, `$1$2${newVersion}$4$5`)
      updated = true
      break
    }
    if (tableFormRe.test(line)) {
      lines[i] = line.replace(tableFormRe, `$1$2${newVersion}$4$5`)
      updated = true
      break
    }
  }

  if (updated) {
    await fs.writeFile(cargoPath, lines.join('\n'), 'utf8')
  }
  return updated
}

export async function runSolverDryRun(params: {
  repoKey: string
  ecosystem: DepEcosystem
}): Promise<DryRunResult> {
  const repoPath = await resolveRepoLocalPath(params.repoKey)
  if (!repoPath) {
    throw new Error(`Repository "${params.repoKey}" has no local checkout in enabled workspaces`)
  }

  let bin: string
  let args: string[]
  let cmd: string

  if (params.ecosystem === 'pypi') {
    bin = 'uv'
    args = ['lock', '--upgrade', '--dry-run']
    cmd = 'uv lock --upgrade --dry-run'
  } else if (params.ecosystem === 'crates') {
    bin = 'cargo'
    args = ['update', '--dry-run']
    cmd = 'cargo update --dry-run'
  } else if (await usesNpmInsteadOfBun(repoPath)) {
    bin = 'npm'
    args = ['outdated']
    cmd = 'npm outdated'
  } else {
    bin = 'bun'
    args = ['outdated']
    cmd = 'bun outdated'
  }

  const t0 = Date.now()
  let exitCode = 0
  let output = ''
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, {
      cwd: repoPath,
      timeout: 60_000,
      maxBuffer: 4 * 1024 * 1024,
    })
    output = [stdout, stderr].filter(Boolean).join('\n').trim()
  } catch (err: any) {
    exitCode = typeof err?.code === 'number' ? err.code : 1
    output = [err?.stdout, err?.stderr, err?.message].filter(Boolean).join('\n').trim()
  }

  return {
    repoKey: params.repoKey,
    ecosystem: params.ecosystem,
    cmd,
    ok: exitCode === 0,
    exitCode,
    durationMs: Date.now() - t0,
    output: output.slice(-12_000),
    ranAt: new Date().toISOString(),
  }
}

export type DepUpdateMode = 'in-range' | 'latest'

export interface DepUpdateResult {
  repoKey: string
  ecosystem: DepEcosystem
  packageName: string | null
  mode: DepUpdateMode
  cmd: string
  ok: boolean
  exitCode: number
  durationMs: number
  output: string
  changedFiles: string[]
  ranAt: string
}

const SAFE_PKG_NAME_RE = /^[@a-zA-Z0-9][@a-zA-Z0-9._/-]*$/
const SAFE_VERSION_RE = /^[0-9][0-9A-Za-z.+-]*$/

export async function runDepUpdate(params: {
  repoKey: string
  ecosystem: DepEcosystem
  mode?: DepUpdateMode
  packageName?: string
  targetVersion?: string
  group?: DepGroup
  depGroupName?: string
}): Promise<DepUpdateResult> {
  const repoPath = await resolveRepoLocalPath(params.repoKey)
  if (!repoPath) {
    throw new Error(`Repository "${params.repoKey}" has no local checkout in enabled workspaces`)
  }
  const mode: DepUpdateMode = params.mode ?? 'in-range'
  const pkg = params.packageName?.trim() || null
  const ver = params.targetVersion?.trim() || null

  if (pkg && !SAFE_PKG_NAME_RE.test(pkg)) {
    throw new Error(`Invalid package name: ${pkg}`)
  }
  if (ver && !SAFE_VERSION_RE.test(ver)) {
    throw new Error(`Invalid target version: ${ver}`)
  }

  let bin: string
  let args: string[]
  let cmdPrefixNote = ''

  if (params.ecosystem === 'pypi') {
    bin = 'uv'
    if (pkg && mode === 'latest' && ver && params.group !== 'optional') {
      args = ['add']
      if (params.group === 'dev') {
        // Resolve the real `[dependency-groups]` group name so e.g. `docs` doesn't get duplicated into `dev`
        let realGroup = params.depGroupName?.trim()
        if (!realGroup) {
          const pyDeps = await extractPythonDeps(repoPath)
          const match = pyDeps.find((d) => normPyName(d.name) === normPyName(pkg))
          realGroup = match?.depGroupName
        }
        if (realGroup && realGroup !== 'dev') {
          args.push('--group', realGroup)
        } else {
          args.push('--dev')
        }
      }
      args.push(`${pkg}>=${ver}`)
    } else if (pkg) {
      args = ['lock', '--refresh-package', pkg, '--upgrade-package', pkg]
    } else {
      args = ['lock', '--upgrade']
    }
  } else if (params.ecosystem === 'crates') {
    bin = 'cargo'
    if (pkg && mode === 'latest' && ver) {
      const rsDeps = await extractRustDeps(repoPath)
      const match = rsDeps.find((d) => d.name.toLowerCase() === pkg.toLowerCase())
      if (match?.cargoLocation?.kind === 'workspace-deps') {
        const edited = await updateCargoWorkspaceDepVersion(
          repoPath,
          match.cargoLocation.depKey,
          ver,
        )
        if (!edited) {
          throw new Error(
            `Could not update "${match.cargoLocation.depKey}" in [workspace.dependencies] of Cargo.toml`,
          )
        }
        cmdPrefixNote = `[updated workspace.dependencies.${match.cargoLocation.depKey} = "${ver}"] && `
        args = ['update', '-p', match.locked ? `${pkg}@${match.locked}` : pkg]
      } else {
        args = ['add']
        if (match?.cargoLocation?.kind === 'member') {
          args.push('--package', match.cargoLocation.packageName)
        }
        if (params.group === 'dev') args.push('--dev')
        else if (params.group === 'build') args.push('--build')
        args.push(`${pkg}@${ver}`)
      }
    } else if (pkg) {
      // Disambiguate multi-version crates in Cargo.lock via `<pkg>@<locked>`
      const rsDeps = await extractRustDeps(repoPath)
      const match = rsDeps.find((d) => d.name.toLowerCase() === pkg.toLowerCase())
      args = ['update', '-p', match?.locked ? `${pkg}@${match.locked}` : pkg]
    } else {
      args = ['update']
    }
  } else if (await usesNpmInsteadOfBun(repoPath)) {
    bin = 'npm'
    if (pkg && mode === 'latest' && ver) {
      args = ['install']
      if (params.group === 'dev') args.push('--save-dev')
      args.push(`${pkg}@${ver}`)
    } else if (pkg) {
      args = ['update', pkg]
    } else {
      args = ['update']
    }
  } else {
    bin = 'bun'
    args = ['update']
    if (mode === 'latest') args.push('--latest')
    if (pkg) args.push(pkg)
  }

  const cmd = `${cmdPrefixNote}${[bin, ...args].join(' ')}`
  const t0 = Date.now()
  let exitCode = 0
  let output = ''

  try {
    const { stdout, stderr } = await execFileAsync(bin, args, {
      cwd: repoPath,
      timeout: 120_000,
      maxBuffer: 8 * 1024 * 1024,
    })
    output = [stdout, stderr].filter(Boolean).join('\n').trim()
  } catch (err: any) {
    exitCode = typeof err?.code === 'number' ? err.code : 1
    output = [err?.stdout, err?.stderr, err?.message].filter(Boolean).join('\n').trim()
  }

  let changedFiles: string[] = []
  try {
    const { stdout } = await execFileAsync('git', ['status', '--porcelain'], {
      cwd: repoPath,
      timeout: 5_000,
    })
    changedFiles = stdout
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
  } catch {
    // ignore
  }

  return {
    repoKey: params.repoKey,
    ecosystem: params.ecosystem,
    packageName: pkg,
    mode,
    cmd,
    ok: exitCode === 0,
    exitCode,
    durationMs: Date.now() - t0,
    output: output.slice(-12_000),
    changedFiles,
    ranAt: new Date().toISOString(),
  }
}
