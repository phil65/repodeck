import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { parse as parseToml } from 'smol-toml'
import { readCache, writeCache } from './cache'
import { getConfiguredOwner, getWorkspaceRoot } from './config'
import { scanWorkspace } from './workspace'

const execFileAsync = promisify(execFile)

export type DepEcosystem = 'pypi' | 'crates' | 'npm'
export type DepGroup = 'runtime' | 'dev' | 'optional' | 'peer' | 'build'
export type BumpSeverity = 'major' | 'minor' | 'patch'

export interface OutdatedDepEntry {
  repoKey: string
  ecosystem: DepEcosystem
  name: string
  group: DepGroup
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

export interface RepoDepsSummary {
  repoKey: string
  ecosystems: DepEcosystem[]
  totalDirect: number
  outdatedCount: number
  ownStackOutdatedCount: number
  majorOutdatedCount: number
  outdated: OutdatedDepEntry[]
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

interface RawDirectDep {
  ecosystem: DepEcosystem
  name: string
  spec: string
  group: DepGroup
  locked: string | null
}

function normPyName(name: string): string {
  return name.trim().replace(/[-_.]+/g, '-').toLowerCase()
}

function parseVersionParts(raw: string): { nums: number[]; isPre: boolean } | null {
  const cleaned = raw.trim().replace(/^v/i, '').split('+')[0] ?? ''
  const isPre =
    /[-](?:alpha|beta|rc|dev|pre|a|b)/i.test(cleaned) ||
    /(?:a|b|rc|dev)\d+$/i.test(cleaned) ||
    cleaned.includes('-')
  const base = cleaned.split(/[-a-zA-Z]/, 1)[0] ?? ''
  if (!base) return null
  const nums = base.split('.').map((p) => Number.parseInt(p, 10))
  if (nums.length === 0 || nums.some((n) => Number.isNaN(n))) return null
  return { nums, isPre }
}

function compareVersions(a: string, b: string): number {
  const pa = parseVersionParts(a)
  const pb = parseVersionParts(b)
  if (!pa || !pb) return a.localeCompare(b)
  const len = Math.max(pa.nums.length, pb.nums.length)
  for (let i = 0; i < len; i++) {
    const da = pa.nums[i] ?? 0
    const db = pb.nums[i] ?? 0
    if (da !== db) return da - db
  }
  if (pa.isPre !== pb.isPre) return pa.isPre ? -1 : 1
  return 0
}

function classifyBump(locked: string, latest: string): BumpSeverity {
  const pa = parseVersionParts(locked)
  const pb = parseVersionParts(latest)
  if (!pa || !pb) return 'minor'
  if ((pb.nums[0] ?? 0) > (pa.nums[0] ?? 0)) return 'major'
  if ((pb.nums[1] ?? 0) > (pa.nums[1] ?? 0)) return 'minor'
  return 'patch'
}

function isLatestConstrained(
  ecosystem: DepEcosystem,
  spec: string,
  locked: string,
  latest: string,
  severity: BumpSeverity,
): boolean {
  const s = spec.trim()
  if (!s || s === '*') return false

  // Explicit upper-bound cap (<, <=, ==, ~=)
  const ltMatch = s.match(/<=\s*([0-9][0-9.]*)|<\s*([0-9][0-9.]*)/)
  if (ltMatch) {
    const cap = ltMatch[1] ?? ltMatch[2]
    if (cap) {
      const cmp = compareVersions(latest, cap)
      if (ltMatch[1] ? cmp > 0 : cmp >= 0) return true
    }
  }
  if (/^==\s*[0-9]/.test(s) || /^=\s*[0-9]/.test(s)) {
    return true
  }

  // Semver caret / bare Cargo version blocks major bumps (and 0.x minor bumps)
  const pa = parseVersionParts(locked)
  const pb = parseVersionParts(latest)
  if (ecosystem === 'npm' || ecosystem === 'crates') {
    if (s.startsWith('~') && (severity === 'major' || severity === 'minor')) return true
    if (s.startsWith('^') || (ecosystem === 'crates' && /^[0-9]/.test(s))) {
      if (severity === 'major') return true
      if ((pa?.nums[0] ?? 0) === 0 && (pb?.nums[1] ?? 0) > (pa?.nums[1] ?? 0)) return true
    }
    // Exact pinned npm version (e.g. "16.5.1")
    if (ecosystem === 'npm' && /^[0-9]+\.[0-9]+\.[0-9]+$/.test(s)) return true
  }

  return false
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

    const add = (req: string, group: DepGroup) => {
      const parsed = parsePep508(req)
      if (!parsed) return
      if (seen.has(parsed.name)) return
      seen.set(parsed.name, {
        ecosystem: 'pypi',
        name: parsed.name,
        spec: parsed.spec,
        group,
        locked: uvLocked.get(parsed.name) ?? null,
      })
    }

    for (const r of (data.project?.dependencies ?? []) as unknown[]) {
      if (typeof r === 'string') add(r, 'runtime')
    }
    if (data.project?.['optional-dependencies'] && typeof data.project['optional-dependencies'] === 'object') {
      for (const list of Object.values(data.project['optional-dependencies'])) {
        if (Array.isArray(list)) {
          for (const r of list) {
            if (typeof r === 'string') add(r, 'optional')
          }
        }
      }
    }
    if (data['dependency-groups'] && typeof data['dependency-groups'] === 'object') {
      for (const list of Object.values(data['dependency-groups'])) {
        if (Array.isArray(list)) {
          for (const r of list) {
            if (typeof r === 'string') add(r, 'dev')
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

    const collectTable = (table: unknown, group: DepGroup) => {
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
        const locked = versions
          ? versions.slice().sort(compareVersions).at(-1) ?? null
          : null
        seen.set(key, {
          ecosystem: 'crates',
          name: pkgName,
          spec,
          group,
          locked,
        })
      }
    }

    collectTable(top.dependencies, 'runtime')
    collectTable(top.workspace?.dependencies, 'runtime')
    collectTable(top['build-dependencies'], 'build')
    collectTable(top['dev-dependencies'], 'dev')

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
          collectTable(mData.dependencies, 'runtime')
          collectTable(mData['dev-dependencies'], 'dev')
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

async function fetchLatestFromRegistry(
  ecosystem: DepEcosystem,
  name: string,
): Promise<string | null> {
  try {
    if (ecosystem === 'pypi') {
      const res = await fetch(`https://pypi.org/pypi/${encodeURIComponent(name)}/json`, {
        headers: { 'User-Agent': 'repodeck' },
        signal: AbortSignal.timeout(7000),
      })
      if (!res.ok) return null
      const data = (await res.json()) as { info?: { version?: string } }
      return data.info?.version ?? null
    }

    if (ecosystem === 'crates') {
      const res = await fetch(cratesSparseIndexUrl(name), {
        headers: { 'User-Agent': 'repodeck' },
        signal: AbortSignal.timeout(7000),
      })
      if (!res.ok) return null
      const text = await res.text()
      let best: string | null = null
      for (const line of text.split('\n')) {
        const trimmed = line.trim()
        if (!trimmed) continue
        try {
          const entry = JSON.parse(trimmed) as { vers?: string; yanked?: boolean }
          if (!entry.vers || entry.yanked) continue
          const parsed = parseVersionParts(entry.vers)
          if (!parsed || parsed.isPre) continue
          if (!best || compareVersions(entry.vers, best) > 0) {
            best = entry.vers
          }
        } catch {
          // ignore bad line
        }
      }
      return best
    }

    // npm
    const res = await fetch(
      `https://registry.npmjs.org/${encodeURIComponent(name)}/latest`,
      {
        headers: { 'User-Agent': 'repodeck' },
        signal: AbortSignal.timeout(7000),
      },
    )
    if (!res.ok) return null
    const data = (await res.json()) as { version?: string }
    return data.version ?? null
  } catch {
    return null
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

export async function collectOutdatedDepsSnapshot(options?: {
  force?: boolean
  /** Re-read local manifests/lockfiles without re-fetching fresh registry entries. */
  refreshLockfiles?: boolean
}): Promise<OutdatedDepsSnapshot> {
  const cacheKey = 'outdated_deps_snapshot_v1'
  if (!options?.force && !options?.refreshLockfiles) {
    const cached = await readCache<OutdatedDepsSnapshot>(cacheKey, DEPS_SNAPSHOT_TTL_MS)
    if (cached?.isFresh) {
      return { ...cached.data, fromCache: true }
    }
  }

  const t0 = Date.now()
  const workspaceRoot = getWorkspaceRoot()
  const owner = getConfiguredOwner() ?? 'phil65'
  const ws = await scanWorkspace(workspaceRoot, owner)

  // Map normalized package name -> local repo folderName for own-stack detection
  const ownPkgOwner = new Map<string, string>()
  for (const r of ws.repos) {
    for (const pkg of r.providedPackages) {
      ownPkgOwner.set(pkg.toLowerCase(), r.folderName)
      ownPkgOwner.set(normPyName(pkg), r.folderName)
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
      repoKey: repo.folderName,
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

  if (toFetch.length > 0) {
    const fetched = await runPool(toFetch, 18, async (item) => {
      const version = await fetchLatestFromRegistry(item.ecosystem, item.name)
      return { key: item.key, version }
    })
    for (const { key, version } of fetched) {
      if (version) {
        regMap[key] = { version, checkedAt: now }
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

    for (const d of deps) {
      if (!d.locked) continue
      const regKey = `${d.ecosystem}:${d.name.toLowerCase()}`
      const latest = regMap[regKey]?.version
      if (!latest) continue
      if (compareVersions(latest, d.locked) <= 0) continue

      // Ignore if locked is already a pre-release of a newer major/minor than latest stable
      const lockedParts = parseVersionParts(d.locked)
      const latestParts = parseVersionParts(latest)
      if (lockedParts?.isPre && latestParts) {
        const sameBase =
          (lockedParts.nums[0] ?? 0) === (latestParts.nums[0] ?? 0) &&
          (lockedParts.nums[1] ?? 0) === (latestParts.nums[1] ?? 0) &&
          (lockedParts.nums[2] ?? 0) === (latestParts.nums[2] ?? 0)
        if (!sameBase && compareVersions(latest, d.locked) <= 0) continue
      }

      const severity = classifyBump(d.locked, latest)
      const constrained = isLatestConstrained(d.ecosystem, d.spec, d.locked, latest, severity)
      const ownRepoKey =
        ownPkgOwner.get(d.name.toLowerCase()) ??
        ownPkgOwner.get(normPyName(d.name)) ??
        null
      const isOwnStack = Boolean(ownRepoKey && ownRepoKey !== repoKey)

      outdated.push({
        repoKey,
        ecosystem: d.ecosystem,
        name: d.name,
        group: d.group,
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

export async function runSolverDryRun(params: {
  repoKey: string
  ecosystem: DepEcosystem
}): Promise<DryRunResult> {
  const workspaceRoot = getWorkspaceRoot()
  const repoPath = path.join(workspaceRoot, path.basename(params.repoKey))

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
}): Promise<DepUpdateResult> {
  const workspaceRoot = getWorkspaceRoot()
  const repoPath = path.join(workspaceRoot, path.basename(params.repoKey))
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

  if (params.ecosystem === 'pypi') {
    bin = 'uv'
    if (pkg && mode === 'latest' && ver && params.group !== 'optional') {
      args = ['add']
      if (params.group === 'dev') args.push('--dev')
      args.push(`${pkg}>=${ver}`)
    } else if (pkg) {
      args = ['lock', '--refresh-package', pkg, '--upgrade-package', pkg]
    } else {
      args = ['lock', '--upgrade']
    }
  } else if (params.ecosystem === 'crates') {
    bin = 'cargo'
    if (pkg && mode === 'latest' && ver) {
      args = ['add']
      if (params.group === 'dev') args.push('--dev')
      else if (params.group === 'build') args.push('--build')
      args.push(`${pkg}@${ver}`)
    } else if (pkg) {
      args = ['update', '-p', pkg]
    } else {
      args = ['update']
    }
  } else {
    bin = 'bun'
    args = ['update']
    if (mode === 'latest') args.push('--latest')
    if (pkg) args.push(pkg)
  }

  const cmd = [bin, ...args].join(' ')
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
