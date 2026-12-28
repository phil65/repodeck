import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { parse as parseToml } from 'smol-toml'
import { parse as parseYaml } from 'yaml'
import { compareVersions, getReleaseTuple, satisfiesVersionSpec } from '../lib/versions'
import { getAllowedHostOwners } from './accounts'
import { tailOf } from './command-output'
import {
  BLOOD_TOOLCHAIN,
  bloodPageUrl,
  fetchLatestBloodToolchain,
  fetchLatestGitVersion,
  gitLookupKey,
  lockedCommit,
  readBloodProject,
  toolchainOf,
  type BloodGitSource,
} from './blood'
import { readCache, writeCache } from './cache'
import { withSetupHint, withSetupRetry } from './setup-retry'
import { NO_OPTIONAL_LOCKS, scanWorkspace } from './workspace'
import { getEnabledWorkspaceRoots, resolveRepoLocalPath } from './workspaces'

const execFileAsync = promisify(execFile)

export type DepEcosystem = 'pypi' | 'crates' | 'npm' | 'blood'
export type DepGroup = 'runtime' | 'dev' | 'optional' | 'peer' | 'build'
/** `commit`: a Git dependency that follows a branch, whose new commits say nothing about compatibility */
export type BumpSeverity = 'major' | 'minor' | 'patch' | 'commit'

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
const MAX_OUTPUT = 12_000

type CargoDepLocation =
  | { kind: 'root' }
  | { kind: 'workspace-deps'; depKey: string }
  | { kind: 'member'; packageName: string }

export interface RawDirectDep {
  ecosystem: DepEcosystem
  name: string
  spec: string
  group: DepGroup
  depGroupName?: string
  cargoLocation?: CargoDepLocation
  locked: string | null
  /** Why there is no locked version */
  unlockedReason?: string
  /** Every manifest of the repo that declares it: an update has to run for each of them */
  uses?: DepUse[]
  /** For a Blood dependency from a Git repository */
  git?: BloodGitSource
}

interface DepUse {
  /** Folder of the workspace member relative to the repo; '' for the root package */
  dir: string
  /** The member's own package name */
  packageName?: string
  group: DepGroup
  depGroupName?: string
  locked: string | null
}

/** One manifest of a repo: the root package or a workspace member */
interface RepoManifest {
  dir: string
  data: Record<string, unknown>
}

const GROUP_ORDER: DepGroup[] = ['runtime', 'optional', 'peer', 'build', 'dev']

/**
 * Members can use a package in different versions and groups. It is listed once, with the oldest version
 * and as a runtime dependency if it is one anywhere, so that no outdated use is hidden by another one.
 */
function addDepUse(seen: Map<string, RawDirectDep>, dep: RawDirectDep, use: DepUse): void {
  const known = seen.get(dep.name)
  if (!known) {
    seen.set(dep.name, { ...dep, uses: [use] })
    return
  }
  const uses = known.uses ?? []
  // A package can be in several groups of one manifest: the first one counts
  if (uses.some((u) => u.dir === use.dir)) return
  uses.push(use)
  const isOlder =
    use.locked !== null && known.locked !== null && compareVersions(use.locked, known.locked, dep.ecosystem) < 0
  if (known.locked === null || isOlder) {
    known.locked = use.locked
    known.spec = dep.spec
  }
  if (GROUP_ORDER.indexOf(use.group) < GROUP_ORDER.indexOf(known.group)) {
    known.group = use.group
    known.depGroupName = use.depGroupName
  }
}

const WORKSPACE_SKIP_DIRS = new Set(['node_modules', '.git', '.venv', 'venv', 'target', 'dist', '__pycache__'])

function globSegmentMatches(pattern: string, name: string): boolean {
  if (pattern === '*') return true
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')
  return new RegExp(`^${escaped}$`).test(name)
}

/** The folder and all folders below it, for `**` */
async function foldersBelow(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
  const below = await Promise.all(
    entries
      .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !WORKSPACE_SKIP_DIRS.has(e.name))
      .map((e) => foldersBelow(path.join(dir, e.name))),
  )
  return [dir, ...below.flat()]
}

async function expandGlobPattern(repoPath: string, rawPattern: string): Promise<string[]> {
  const clean = rawPattern.trim().replace(/^\.\//, '').replace(/\/+$/, '')
  if (!clean) return []
  const segments = clean.split('/').filter(Boolean)
  let current = [repoPath]

  for (const seg of segments) {
    const next: string[] = []
    if (seg === '**') {
      next.push(...new Set((await Promise.all(current.map(foldersBelow))).flat()))
    } else if (!seg.includes('*')) {
      for (const dir of current) {
        const candidate = path.join(dir, seg)
        try {
          const st = await fs.stat(candidate)
          if (st.isDirectory()) next.push(candidate)
        } catch {
          // ignore missing path
        }
      }
    } else {
      for (const dir of current) {
        try {
          const entries = await fs.readdir(dir, { withFileTypes: true })
          for (const e of entries) {
            if (!e.isDirectory() || WORKSPACE_SKIP_DIRS.has(e.name)) continue
            if (globSegmentMatches(seg, e.name)) next.push(path.join(dir, e.name))
          }
        } catch {
          // ignore unreadable dir
        }
      }
    }
    current = next
    if (current.length === 0) break
  }

  return current
}

export async function expandWorkspaceMembers(
  repoPath: string,
  patterns: readonly string[],
  excludes: readonly string[] = [],
): Promise<string[]> {
  const positive: string[] = []
  const negative: string[] = [...excludes]
  for (const p of patterns) {
    const trimmed = p.trim()
    if (!trimmed) continue
    if (trimmed.startsWith('!')) negative.push(trimmed.slice(1))
    else positive.push(trimmed)
  }

  const included = new Set<string>()
  for (const p of positive) {
    for (const dir of await expandGlobPattern(repoPath, p)) {
      included.add(path.resolve(dir))
    }
  }
  if (included.size === 0) return []

  const excluded = new Set<string>()
  for (const p of negative) {
    for (const dir of await expandGlobPattern(repoPath, p)) {
      excluded.add(path.resolve(dir))
    }
  }

  return [...included].filter((d) => !excluded.has(d) && d !== path.resolve(repoPath)).sort()
}

function normPyName(name: string): string {
  return name
    .trim()
    .replace(/[-_.]+/g, '-')
    .toLowerCase()
}

function classifyBump(locked: string, latest: string): BumpSeverity {
  const pa = getReleaseTuple(locked)
  const pb = getReleaseTuple(latest)
  if (!pa || !pb) return 'minor'
  if ((pb.nums[0] ?? 0) > (pa.nums[0] ?? 0)) return 'major'
  if ((pb.nums[1] ?? 0) > (pa.nums[1] ?? 0)) return 'minor'
  return 'patch'
}

function isLatestConstrained(ecosystem: DepEcosystem, spec: string, latest: string): boolean {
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

async function parseUvLock(repoPath: string): Promise<{ locked: Map<string, string>; hasLockfile: boolean }> {
  const locked = new Map<string, string>()
  const lockPath = path.join(repoPath, 'uv.lock')
  if (!(await fileExists(lockPath))) return { locked, hasLockfile: false }
  try {
    const raw = await fs.readFile(lockPath, 'utf8')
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
    // Unreadable uv.lock
  }
  return { locked, hasLockfile: true }
}

function parsePep508(req: string): { name: string; spec: string } | null {
  const cleaned = req.split(';')[0]?.trim() ?? ''
  if (!cleaned || cleaned.includes('@')) return null // skip direct URL / git / file deps
  const match = cleaned.match(/^([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]*\])?\s*(.*)$/)
  if (!match?.[1]) return null
  return { name: normPyName(match[1]), spec: (match[2] ?? '').trim() }
}

function collectNonRegistryUvSources(data: Record<string, unknown>): Set<string> {
  const skip = new Set<string>()
  const tool = data.tool as Record<string, unknown> | undefined
  const uv = tool?.uv as Record<string, unknown> | undefined
  const sources = uv?.sources as Record<string, unknown> | undefined
  if (!sources || typeof sources !== 'object') return skip
  for (const [name, src] of Object.entries(sources)) {
    const entries = Array.isArray(src) ? src : [src]
    const nonRegistry = entries.some(
      (s) => s && typeof s === 'object' && ('workspace' in s || 'path' in s || 'git' in s || 'url' in s),
    )
    if (nonRegistry) skip.add(normPyName(name))
  }
  return skip
}

async function extractPythonDeps(repoPath: string): Promise<RawDirectDep[]> {
  const tomlPath = path.join(repoPath, 'pyproject.toml')
  if (!(await fileExists(tomlPath))) return []
  try {
    const [raw, { locked: uvLocked, hasLockfile }] = await Promise.all([
      fs.readFile(tomlPath, 'utf8'),
      parseUvLock(repoPath),
    ])
    const rootData = parseToml(raw) as Record<string, unknown>
    const manifests: RepoManifest[] = [{ dir: '', data: rootData }]

    const rootTool = rootData.tool as Record<string, unknown> | undefined
    const rootUv = rootTool?.uv as Record<string, unknown> | undefined
    const rootWs = rootUv?.workspace as Record<string, unknown> | undefined
    const memberPatterns: string[] = Array.isArray(rootWs?.members)
      ? rootWs.members.filter((x: unknown): x is string => typeof x === 'string')
      : []
    const excludePatterns: string[] = Array.isArray(rootWs?.exclude)
      ? rootWs.exclude.filter((x: unknown): x is string => typeof x === 'string')
      : []

    if (memberPatterns.length > 0) {
      const memberDirs = await expandWorkspaceMembers(repoPath, memberPatterns, excludePatterns)
      for (const mDir of memberDirs) {
        try {
          const mRaw = await fs.readFile(path.join(mDir, 'pyproject.toml'), 'utf8')
          manifests.push({ dir: path.relative(repoPath, mDir), data: parseToml(mRaw) as Record<string, unknown> })
        } catch {
          // ignore unreadable member manifest
        }
      }
    }

    const skipNames = new Set<string>()
    for (const { data: m } of manifests) {
      const proj = m.project as Record<string, unknown> | undefined
      if (typeof proj?.name === 'string') skipNames.add(normPyName(proj.name))
      for (const s of collectNonRegistryUvSources(m)) skipNames.add(s)
    }

    const seen = new Map<string, RawDirectDep>()

    for (const { dir, data } of manifests) {
      const proj = data.project as Record<string, unknown> | undefined
      const packageName = dir && typeof proj?.name === 'string' ? proj.name : undefined
      const add = (req: string, group: DepGroup, depGroupName?: string) => {
        const parsed = parsePep508(req)
        if (!parsed || skipNames.has(parsed.name)) return
        const locked = uvLocked.get(parsed.name) ?? null
        addDepUse(
          seen,
          {
            ecosystem: 'pypi',
            name: parsed.name,
            spec: parsed.spec,
            group,
            depGroupName,
            locked,
            unlockedReason: hasLockfile ? 'not in lockfile' : 'no lockfile',
          },
          { dir, packageName, group, depGroupName, locked },
        )
      }
      for (const r of (Array.isArray(proj?.dependencies) ? proj.dependencies : []) as unknown[]) {
        if (typeof r === 'string') add(r, 'runtime')
      }
      const optDeps = proj?.['optional-dependencies']
      if (optDeps && typeof optDeps === 'object') {
        for (const [extraName, list] of Object.entries(optDeps as Record<string, unknown>)) {
          if (Array.isArray(list)) {
            for (const r of list) {
              if (typeof r === 'string') add(r, 'optional', extraName)
            }
          }
        }
      }
      const depGroups = data['dependency-groups']
      if (depGroups && typeof depGroups === 'object') {
        for (const [groupName, list] of Object.entries(depGroups as Record<string, unknown>)) {
          if (Array.isArray(list)) {
            for (const r of list) {
              if (typeof r === 'string') add(r, 'dev', groupName)
            }
          }
        }
      }
    }

    return [...seen.values()]
  } catch {
    return []
  }
}

async function parseCargoLock(repoPath: string): Promise<{ locked: Map<string, string[]>; hasLockfile: boolean }> {
  const locked = new Map<string, string[]>()
  const lockPath = path.join(repoPath, 'Cargo.lock')
  if (!(await fileExists(lockPath))) return { locked, hasLockfile: false }
  try {
    const raw = await fs.readFile(lockPath, 'utf8')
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
    // Unreadable Cargo.lock
  }
  return { locked, hasLockfile: true }
}

async function extractRustDeps(repoPath: string): Promise<RawDirectDep[]> {
  const tomlPath = path.join(repoPath, 'Cargo.toml')
  if (!(await fileExists(tomlPath))) return []
  try {
    const [raw, { locked: cargoLocked, hasLockfile }] = await Promise.all([
      fs.readFile(tomlPath, 'utf8'),
      parseCargoLock(repoPath),
    ])
    const top = parseToml(raw) as Record<string, any>
    const seen = new Map<string, RawDirectDep>()

    const collectTable = (table: unknown, group: DepGroup, locationFactory: (depKey: string) => CargoDepLocation) => {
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
          const matching = spec ? versions.filter((v) => satisfiesVersionSpec('crates', v, spec)) : versions
          const pool = matching.length > 0 ? matching : versions
          locked =
            pool
              .slice()
              .sort((a, b) => compareVersions(a, b, 'crates'))
              .at(-1) ?? null
        }
        seen.set(key, {
          ecosystem: 'crates',
          name: pkgName,
          spec,
          group,
          cargoLocation: locationFactory(depName),
          locked,
          unlockedReason: hasLockfile ? 'not in lockfile' : 'no lockfile',
        })
      }
    }

    const rootPkgName = typeof top.package?.name === 'string' ? (top.package.name as string) : null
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

function cleanPnpmLockedVersion(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.startsWith('link:') || trimmed.startsWith('file:') || trimmed.startsWith('workspace:')) {
    return null
  }
  const paren = trimmed.indexOf('(')
  const base = paren > 0 ? trimmed.slice(0, paren) : trimmed
  return base || null
}

interface JsLock {
  locked: Map<string, string>
  /** Versions that only one workspace member has, by `<folder>:<package>` */
  memberLocked: Map<string, string>
  /** Why a package can have no locked version */
  unlockedReason: string
}

/** Lockfiles of JavaScript package managers that are not read */
const UNREAD_JS_LOCKFILES = ['yarn.lock', 'bun.lockb']

async function parseJsLock(repoPath: string): Promise<JsLock> {
  const locked = new Map<string, string>()
  const memberLocked = new Map<string, string>()
  const found: JsLock = { locked, memberLocked, unlockedReason: 'not in lockfile' }

  // 1. Try bun.lock (JSONC)
  const bunLockPath = path.join(repoPath, 'bun.lock')
  if (await fileExists(bunLockPath)) {
    try {
      const raw = await fs.readFile(bunLockPath, 'utf8')
      const data = JSON.parse(stripJsonTrailingCommas(raw)) as {
        packages?: Record<string, [string, ...unknown[]]>
        workspaces?: Record<string, { name?: string }>
      }
      const memberDirs = new Map(Object.entries(data.workspaces ?? {}).map(([dir, ws]) => [ws?.name, dir]))
      for (const [key, tuple] of Object.entries(data.packages ?? {})) {
        const ident = Array.isArray(tuple) ? tuple[0] : null
        if (typeof ident !== 'string') continue
        const atIdx = ident.lastIndexOf('@')
        if (atIdx <= 0) continue
        const pkgName = ident.slice(0, atIdx)
        const version = ident.slice(atIdx + 1)
        const isTopLevel = key === pkgName
        const memberDir = key.endsWith(`/${pkgName}`) && memberDirs.get(key.slice(0, -pkgName.length - 1))
        if (memberDir) memberLocked.set(`${memberDir}:${pkgName}`, version)
        if (isTopLevel || !locked.has(pkgName)) {
          locked.set(pkgName, version)
        }
      }
    } catch {
      // Unreadable bun.lock
    }
    return found
  }

  // 2. Try package-lock.json
  const npmLockPath = path.join(repoPath, 'package-lock.json')
  if (await fileExists(npmLockPath)) {
    try {
      const raw = await fs.readFile(npmLockPath, 'utf8')
      const data = JSON.parse(raw) as { packages?: Record<string, { version?: string }> }
      const nestedFallback = new Map<string, string>()
      for (const [pkgPath, entry] of Object.entries(data.packages ?? {})) {
        if (typeof entry?.version !== 'string') continue
        if (pkgPath.startsWith('node_modules/')) {
          const rest = pkgPath.slice('node_modules/'.length)
          if (!rest.includes('node_modules/')) {
            locked.set(rest, entry.version)
          }
        } else {
          const nmIdx = pkgPath.lastIndexOf('/node_modules/')
          if (nmIdx >= 0) {
            const rest = pkgPath.slice(nmIdx + '/node_modules/'.length)
            memberLocked.set(`${pkgPath.slice(0, nmIdx)}:${rest}`, entry.version)
            if (!nestedFallback.has(rest)) nestedFallback.set(rest, entry.version)
          }
        }
      }
      for (const [name, version] of nestedFallback) {
        if (!locked.has(name)) locked.set(name, version)
      }
    } catch {
      // Unreadable package-lock.json
    }
    return found
  }

  // 3. Try pnpm-lock.yaml
  const pnpmLockPath = path.join(repoPath, 'pnpm-lock.yaml')
  if (await fileExists(pnpmLockPath)) {
    try {
      const raw = await fs.readFile(pnpmLockPath, 'utf8')
      const data = parseYaml(raw) as Record<string, unknown> | null
      const collectDepMap = (depMap: unknown, dir = '.') => {
        if (!depMap || typeof depMap !== 'object' || Array.isArray(depMap)) return
        for (const [name, val] of Object.entries(depMap as Record<string, unknown>)) {
          const rawVer =
            typeof val === 'string'
              ? val
              : val && typeof val === 'object' && typeof (val as { version?: unknown }).version === 'string'
                ? (val as { version: string }).version
                : null
          if (!rawVer) continue
          const ver = cleanPnpmLockedVersion(rawVer)
          if (!ver) continue
          if (dir !== '.') memberLocked.set(`${dir}:${name}`, ver)
          if (!locked.has(name)) locked.set(name, ver)
        }
      }
      if (data?.importers && typeof data.importers === 'object' && !Array.isArray(data.importers)) {
        for (const [dir, imp] of Object.entries(data.importers as Record<string, unknown>)) {
          if (!imp || typeof imp !== 'object' || Array.isArray(imp)) continue
          const obj = imp as Record<string, unknown>
          collectDepMap(obj.dependencies, dir)
          collectDepMap(obj.devDependencies, dir)
          collectDepMap(obj.optionalDependencies, dir)
        }
      } else if (data && typeof data === 'object') {
        collectDepMap(data.dependencies)
        collectDepMap(data.devDependencies)
        collectDepMap(data.optionalDependencies)
      }
    } catch {
      // Unreadable pnpm-lock.yaml
    }
    return found
  }

  for (const file of UNREAD_JS_LOCKFILES) {
    if (await fileExists(path.join(repoPath, file))) return { ...found, unlockedReason: `${file} is not read` }
  }
  return { ...found, unlockedReason: 'no lockfile' }
}

async function readJsWorkspacePatterns(repoPath: string, rootPkg: Record<string, unknown>): Promise<string[]> {
  const patterns: string[] = []
  const ws = rootPkg.workspaces
  if (Array.isArray(ws)) {
    for (const p of ws) {
      if (typeof p === 'string') patterns.push(p)
    }
  } else if (ws && typeof ws === 'object' && Array.isArray((ws as { packages?: unknown }).packages)) {
    for (const p of (ws as { packages: unknown[] }).packages) {
      if (typeof p === 'string') patterns.push(p)
    }
  }

  const pnpmWsPath = path.join(repoPath, 'pnpm-workspace.yaml')
  if (await fileExists(pnpmWsPath)) {
    try {
      const parsed = parseYaml(await fs.readFile(pnpmWsPath, 'utf8')) as { packages?: unknown } | null
      if (Array.isArray(parsed?.packages)) {
        for (const p of parsed.packages) {
          if (typeof p === 'string') patterns.push(p)
        }
      }
    } catch {
      // Ignore unreadable pnpm-workspace.yaml
    }
  }

  return patterns
}

async function extractNpmDeps(repoPath: string): Promise<RawDirectDep[]> {
  const pkgPath = path.join(repoPath, 'package.json')
  if (!(await fileExists(pkgPath))) return []
  try {
    const [raw, lock] = await Promise.all([fs.readFile(pkgPath, 'utf8'), parseJsLock(repoPath)])
    const rootData = JSON.parse(raw) as Record<string, unknown>
    const manifests: RepoManifest[] = [{ dir: '', data: rootData }]

    const wsPatterns = await readJsWorkspacePatterns(repoPath, rootData)
    if (wsPatterns.length > 0) {
      const memberDirs = await expandWorkspaceMembers(repoPath, wsPatterns)
      for (const mDir of memberDirs) {
        try {
          const mRaw = await fs.readFile(path.join(mDir, 'package.json'), 'utf8')
          manifests.push({
            dir: path.relative(repoPath, mDir).split(path.sep).join('/'),
            data: JSON.parse(mRaw) as Record<string, unknown>,
          })
        } catch {
          // ignore unreadable member package.json
        }
      }
    }

    const memberNames = new Set<string>()
    for (const { data: m } of manifests) {
      if (typeof m.name === 'string' && m.name.trim()) memberNames.add(m.name.trim())
    }

    const seen = new Map<string, RawDirectDep>()

    type PeersMeta = Record<string, { optional?: boolean } | undefined>
    const collect = (dir: string, obj: unknown, group: DepGroup, optionalPeers?: PeersMeta) => {
      if (!obj || typeof obj !== 'object') return
      for (const [name, specRaw] of Object.entries(obj as Record<string, unknown>)) {
        if (typeof specRaw !== 'string') continue
        if (memberNames.has(name)) continue
        if (
          specRaw.startsWith('workspace:') ||
          specRaw.startsWith('file:') ||
          specRaw.startsWith('link:') ||
          specRaw.startsWith('git') ||
          specRaw.startsWith('http')
        ) {
          continue
        }
        const locked = lock.memberLocked.get(`${dir}:${name}`) ?? lock.locked.get(name) ?? null
        // An optional peer that nobody installed
        if (!locked && optionalPeers?.[name]?.optional && group === 'peer') continue
        addDepUse(
          seen,
          { ecosystem: 'npm', name, spec: specRaw, group, locked, unlockedReason: lock.unlockedReason },
          { dir, group, locked },
        )
      }
    }

    for (const { dir, data } of manifests) {
      collect(dir, data.dependencies, 'runtime')
      collect(dir, data.devDependencies, 'dev')
      collect(dir, data.peerDependencies, 'peer', data.peerDependenciesMeta as PeersMeta | undefined)
    }

    return [...seen.values()]
  } catch {
    return []
  }
}

/** The pinned compiler and the packages from Git; `.Blood` packages come with the compiler. */
async function extractBloodDeps(repoPath: string): Promise<RawDirectDep[]> {
  const project = await readBloodProject(repoPath, expandWorkspaceMembers)
  if (!project) return []
  const deps: RawDirectDep[] = project.errors.map(({ file, error }) => ({
    ecosystem: 'blood',
    name: file,
    spec: '',
    group: 'runtime',
    locked: null,
    unlockedReason: `could not be read: ${error}`,
  }))
  const toolchain = toolchainOf(project)
  if (toolchain) {
    deps.push({ ecosystem: 'blood', name: BLOOD_TOOLCHAIN, spec: toolchain, group: 'build', locked: toolchain })
  }

  const seen = new Map<string, RawDirectDep>()
  for (const { dir, pkg } of project.packages) {
    for (const { name, source, isTest } of pkg.deps) {
      if (source.kind !== 'git') continue
      const group: DepGroup = isTest ? 'dev' : 'runtime'
      const locked = source.tag ?? lockedCommit(project, name, source)
      const spec = source.tag ?? source.rev?.slice(0, 12) ?? source.branch ?? ''
      addDepUse(
        seen,
        {
          ecosystem: 'blood',
          name,
          spec,
          group,
          locked,
          unlockedReason: project.lock ? 'not in lockfile' : 'no lockfile',
          git: source,
        },
        { dir, packageName: pkg.name || undefined, group, locked },
      )
    }
  }
  return [...deps, ...seen.values()]
}

/** What the manifests of a checkout ask for directly, and the versions its lock files have. */
export async function readDirectDeps(repoPath: string): Promise<RawDirectDep[]> {
  const all = await Promise.all([
    extractPythonDeps(repoPath),
    extractRustDeps(repoPath),
    extractNpmDeps(repoPath),
    extractBloodDeps(repoPath),
  ])
  return all.flat()
}

/** What the latest version is looked up by. */
function lookupKey(dep: RawDirectDep): string {
  return `${dep.ecosystem}:${dep.git ? gitLookupKey(dep.git) : dep.name.toLowerCase()}`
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

async function fetchLatestFromRegistry({ ecosystem, name, git }: RawDirectDep): Promise<RegistryLookup> {
  try {
    if (ecosystem === 'blood') {
      return { version: git ? await fetchLatestGitVersion(git) : await fetchLatestBloodToolchain() }
    }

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
    const res = await fetch(`https://registry.npmjs.org/${encodeURIComponent(name)}/latest`, {
      headers: { 'User-Agent': 'repodeck' },
      signal: AbortSignal.timeout(7000),
    })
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

async function runPool<T, R>(items: T[], concurrency: number, worker: (item: T) => Promise<R>): Promise<R[]> {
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

const DEPS_CACHE_KEY = 'outdated_deps_snapshot_v4'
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

/** `ecosystem:name` of the packages the workspace's repos provide, with the repo. */
export function findOwnPackages(repos: Array<{ repoKey: string; providedPackages: string[] }>): Map<string, string> {
  const owners = new Map<string, string>()
  for (const { repoKey, providedPackages } of repos) {
    for (const entry of providedPackages) {
      const colon = entry.indexOf(':')
      if (colon <= 0) continue
      const [ecosystem, name] = [entry.slice(0, colon), entry.slice(colon + 1)]
      owners.set(`${ecosystem}:${ecosystem === 'pypi' ? normPyName(name) : name.toLowerCase()}`, repoKey)
    }
  }
  return owners
}

export interface LatestVersions {
  versions: Record<string, { version: string; checkedAt: number }>
  errors: Map<string, string>
  checked: number
}

/** The latest versions of the locked deps, from the cache or the registries. */
export async function lookUpLatest(deps: RawDirectDep[], force = false): Promise<LatestVersions> {
  const wanted = new Map<string, RawDirectDep>()
  for (const dep of deps) {
    if (dep.locked && !wanted.has(lookupKey(dep))) wanted.set(lookupKey(dep), dep)
  }
  const cacheKey = 'registry_latest_versions_v1'
  const cached = await readCache<LatestVersions['versions']>(cacheKey)
  const versions = { ...cached?.data }
  const errors = new Map<string, string>()

  const now = Date.now()
  const toFetch = [...wanted].filter(([key]) => {
    const hit = versions[key]
    return force || !hit || now - hit.checkedAt >= REGISTRY_CACHE_TTL_MS
  })
  if (toFetch.length > 0) {
    await runPool(toFetch, 18, async ([key, dep]) => {
      const lookup = await fetchLatestFromRegistry(dep)
      if ('error' in lookup) errors.set(key, lookup.error)
      else if (lookup.version) versions[key] = { version: lookup.version, checkedAt: now }
    })
    await writeCache(cacheKey, versions)
  }
  return { versions, errors, checked: wanted.size }
}

/** How `findOwnPackages` names a package. */
export function packageKey({ ecosystem, name }: Pick<RawDirectDep, 'ecosystem' | 'name'>): string {
  return `${ecosystem}:${ecosystem === 'pypi' ? normPyName(name) : name.toLowerCase()}`
}

/** Null if the dep is known to be up to date. */
export function compareDep(
  repoKey: string,
  d: RawDirectDep & { locked: string },
  { versions, errors }: LatestVersions,
  ownPackages: Map<string, string>,
): { kind: 'outdated'; entry: OutdatedDepEntry } | { kind: 'unchecked'; entry: UncheckedDepEntry } | null {
  const isCommit = Boolean(d.git && !d.git.tag)
  const latest = versions[lookupKey(d)]?.version
  if (!latest || (isCommit ? latest === d.locked : compareVersions(latest, d.locked, d.ecosystem) <= 0)) {
    // Not known to be outdated. An older cached version can't vouch for "up to date" either.
    const error = errors.get(lookupKey(d))
    if (!error) return null
    const { ecosystem, name, group, locked } = d
    return { kind: 'unchecked', entry: { repoKey, ecosystem, name, group, locked, error } }
  }

  // `blood pkg update` follows branches; the compiler, tags and commits are exact pins
  const constrained =
    d.ecosystem === 'blood'
      ? !d.git || Boolean(d.git.tag ?? d.git.rev)
      : isLatestConstrained(d.ecosystem, d.spec, latest)
  const ownRepoKey = ownPackages.get(packageKey(d)) ?? null
  const isOwnStack = Boolean(ownRepoKey && ownRepoKey !== repoKey)
  return {
    kind: 'outdated',
    entry: {
      repoKey,
      ecosystem: d.ecosystem,
      name: d.name,
      group: d.group,
      depGroupName: d.depGroupName,
      spec: d.spec || '*',
      locked: isCommit ? d.locked.slice(0, 12) : d.locked,
      latest: isCommit ? latest.slice(0, 12) : latest,
      severity: isCommit ? 'commit' : classifyBump(d.locked, latest),
      constrained,
      isOwnStack,
      ownRepoKey: isOwnStack ? ownRepoKey : null,
      registryUrl:
        d.ecosystem === 'blood' ? bloodPageUrl(d.git ?? null, d.locked, latest) : registryPageUrl(d.ecosystem, d.name),
    },
  }
}

const SEVERITY_ORDER: BumpSeverity[] = ['major', 'minor', 'commit', 'patch']

/** Own packages first, then the larger updates. */
export function compareOutdated(a: OutdatedDepEntry, b: OutdatedDepEntry): number {
  if (a.isOwnStack !== b.isOwnStack) return a.isOwnStack ? -1 : 1
  return SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity) || a.name.localeCompare(b.name)
}

/** The lowest version a Python requirement allows. */
export function minimumOf(spec: string): string | null {
  return /(?:>=|==|~=)\s*([^\s,;]+)/.exec(spec)?.[1] ?? null
}

/** Asks for at least this version wherever the manifest names the package with a version: groups and extras too. */
export function raisePythonMinimum(text: string, name: string, version: string): string | null {
  let isChanged = false
  const result = text.replace(/(["'])((?:(?!\1)[^\n])*)\1/g, (whole, quote: string, inner: string) => {
    const match = /^(\s*([A-Za-z0-9][\w.-]*)(?:\s*\[[^\]]*\])?\s*)[<>=!~][^;]*?(\s*;.*)?$/.exec(inner)
    if (!match || normPyName(match[2]!) !== normPyName(name)) return whole
    isChanged = true
    return `${quote}${match[1]!.trimEnd()}>=${version}${match[3] ?? ''}${quote}`
  })
  return isChanged ? result : null
}

async function computeOutdatedDepsSnapshot(options?: {
  force?: boolean
  refreshLockfiles?: boolean
}): Promise<OutdatedDepsSnapshot> {
  const cacheKey = DEPS_CACHE_KEY

  const t0 = Date.now()
  const [workspaceRoots, allowedHostOwners] = await Promise.all([getEnabledWorkspaceRoots(), getAllowedHostOwners()])
  const ws = await scanWorkspace(workspaceRoots, allowedHostOwners.size > 0 ? allowedHostOwners : null)

  const ownPackages = findOwnPackages(ws.repos)

  // Step 1: Parse manifests + lockfiles concurrently across all local workspace repos
  const perRepoDeps = await runPool(ws.repos, 10, async (repo) => {
    return { repoKey: repo.repoKey, deps: await readDirectDeps(repo.localPath) }
  })

  const latest = await lookUpLatest(
    perRepoDeps.flatMap(({ deps }) => deps),
    options?.force,
  )

  // Step 2: Build per-repo outdated summaries
  const byRepo: Record<string, RepoDepsSummary> = {}
  let totalOutdated = 0
  let totalOwnStackOutdated = 0

  for (const { repoKey, deps } of perRepoDeps) {
    const ecosystems = [...new Set(deps.map((d) => d.ecosystem))]
    const outdated: OutdatedDepEntry[] = []
    const unchecked: UncheckedDepEntry[] = []

    for (const d of deps) {
      if (!d.locked) {
        unchecked.push({
          repoKey,
          ecosystem: d.ecosystem,
          name: d.name,
          group: d.group,
          locked: '',
          error: d.unlockedReason ?? 'not in lockfile',
        })
        continue
      }
      const result = compareDep(repoKey, { ...d, locked: d.locked }, latest, ownPackages)
      if (result?.kind === 'outdated') outdated.push(result.entry)
      if (result?.kind === 'unchecked') unchecked.push(result.entry)
    }

    outdated.sort(compareOutdated)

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
    uniquePackagesChecked: latest.checked,
    durationMs: Date.now() - t0,
    totalOutdated,
    totalOwnStackOutdated,
    byRepo,
  }

  await writeCache(cacheKey, snapshot)
  return snapshot
}

async function jsPackageManager(repoPath: string): Promise<'bun' | 'npm' | 'pnpm'> {
  const has = (file: string) => fileExists(path.join(repoPath, file))
  if ((await has('bun.lock')) || (await has('bun.lockb'))) return 'bun'
  if (await has('package-lock.json')) return 'npm'
  return (await has('pnpm-lock.yaml')) ? 'pnpm' : 'bun'
}

const inMembers = (deps: RawDirectDep[]): boolean => deps.some((d) => d.uses?.some((u) => u.dir))

async function updateCargoWorkspaceDepVersion(repoPath: string, depKey: string, newVersion: string): Promise<boolean> {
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

export function interpretNpmOutdatedResult(
  exitCode: number,
  stdout: string,
  stderr: string,
  errMessage?: string,
): { ok: boolean; output: string } {
  const trimmedOut = stdout.trim()
  if (exitCode === 0) {
    if (!trimmedOut || trimmedOut === '{}') {
      return { ok: true, output: 'All packages are up to date.' }
    }
    return { ok: true, output: [trimmedOut, stderr.trim()].filter(Boolean).join('\n') }
  }

  if (exitCode === 1 && trimmedOut.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmedOut) as Record<string, unknown>
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && !('error' in parsed)) {
        // A package that several workspace members use has a list of entries
        const entries = Object.entries(parsed).flatMap(([name, info]) =>
          (Array.isArray(info) ? info : [info]).map((entry: unknown) => [name, entry] as const),
        )
        const lines = entries.map(([name, info]) => {
          const rec = (info && typeof info === 'object' ? info : {}) as Record<string, unknown>
          const current = typeof rec.current === 'string' ? rec.current : '?'
          const wanted = typeof rec.wanted === 'string' ? rec.wanted : '?'
          const latest = typeof rec.latest === 'string' ? rec.latest : '?'
          const usedIn = entries.filter(([other]) => other === name).length > 1 ? ` (${String(rec.dependent)})` : ''
          return `${name}${usedIn}: ${current} → wanted ${wanted}, latest ${latest}`
        })
        return { ok: true, output: lines.join('\n') || trimmedOut }
      }
    } catch {
      // Fall through to error handling
    }
  }

  return {
    ok: false,
    output: [stdout, stderr, errMessage].filter(Boolean).join('\n').trim(),
  }
}

export async function runSolverDryRun(params: { repoKey: string; ecosystem: DepEcosystem }): Promise<DryRunResult> {
  const repoPath = await resolveRepoLocalPath(params.repoKey)
  if (!repoPath) {
    throw new Error(`Repository "${params.repoKey}" has no local checkout in enabled workspaces`)
  }
  return withSetupHint(repoPath, await dryRunIn(repoPath, params))
}

async function dryRunIn(repoPath: string, params: { repoKey: string; ecosystem: DepEcosystem }): Promise<DryRunResult> {
  let bin: string
  let args: string[]
  let cmd: string
  let isNpmOutdated = false

  if (params.ecosystem === 'pypi') {
    bin = 'uv'
    args = ['lock', '--upgrade', '--dry-run']
    cmd = 'uv lock --upgrade --dry-run'
  } else if (params.ecosystem === 'crates') {
    bin = 'cargo'
    args = ['update', '--dry-run']
    cmd = 'cargo update --dry-run'
  } else if (params.ecosystem === 'blood') {
    bin = 'blood'
    args = ['pkg', 'update', '--dry-run']
    cmd = 'blood pkg update --dry-run'
  } else {
    bin = await jsPackageManager(repoPath)
    // npm covers the workspace members anyway, `pnpm outdated -r --json` answers like npm
    if (bin === 'npm') args = ['outdated', '--json']
    else if (bin === 'pnpm') args = ['outdated', '-r', '--json']
    else args = ['outdated', ...(inMembers(await extractNpmDeps(repoPath)) ? ['-r'] : [])]
    cmd = [bin, ...args].join(' ')
    isNpmOutdated = bin !== 'bun'
  }

  const t0 = Date.now()
  let exitCode = 0
  let stdout = ''
  let stderr = ''
  let errMessage: string | undefined
  try {
    const res = await execFileAsync(bin, args, {
      cwd: repoPath,
      timeout: 60_000,
      maxBuffer: 4 * 1024 * 1024,
    })
    stdout = res.stdout
    stderr = res.stderr
  } catch (err: any) {
    exitCode = typeof err?.code === 'number' ? err.code : 1
    stdout = typeof err?.stdout === 'string' ? err.stdout : ''
    stderr = typeof err?.stderr === 'string' ? err.stderr : ''
    errMessage = typeof err?.message === 'string' ? err.message : undefined
  }

  const interpreted = isNpmOutdated
    ? interpretNpmOutdatedResult(exitCode, stdout, stderr, errMessage)
    : {
        ok: exitCode === 0,
        output: [stdout, stderr, exitCode === 0 ? undefined : errMessage].filter(Boolean).join('\n').trim(),
      }

  return {
    repoKey: params.repoKey,
    ecosystem: params.ecosystem,
    cmd,
    ok: interpreted.ok,
    exitCode,
    durationMs: Date.now() - t0,
    output: tailOf(interpreted.output, MAX_OUTPUT),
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

export interface DepUpdateParams {
  repoKey: string
  ecosystem: DepEcosystem
  mode?: DepUpdateMode
  packageName?: string
  targetVersion?: string
  group?: DepGroup
  depGroupName?: string
}

export async function runDepUpdate(params: DepUpdateParams): Promise<DepUpdateResult> {
  const repoPath = await resolveRepoLocalPath(params.repoKey)
  if (!repoPath) {
    throw new Error(`Repository "${params.repoKey}" has no local checkout in enabled workspaces`)
  }
  return withSetupRetry(repoPath, () => updateDepsIn(repoPath, params))
}

/** The update in any checkout of the repo, e.g. a worktree. */
export async function updateDepsIn(repoPath: string, params: DepUpdateParams): Promise<DepUpdateResult> {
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
  let args: string[] = []
  // One command per workspace member, where one can't do them all
  let runs: string[][] | null = null
  let cmdPrefixNote = ''

  if (params.ecosystem === 'pypi') {
    bin = 'uv'
    if (pkg && mode === 'latest' && ver && params.group !== 'optional') {
      const match = (await extractPythonDeps(repoPath)).find((d) => d.name === normPyName(pkg))
      const add = (group?: DepGroup, depGroupName?: string, member?: string) => {
        const target = member ? [`--package=${member}`] : []
        // The real `[dependency-groups]` name, so e.g. `docs` doesn't get duplicated into `dev`
        if (group === 'dev') {
          target.push(...(depGroupName && depGroupName !== 'dev' ? ['--group', depGroupName] : ['--dev']))
        }
        return ['add', ...target, `${pkg}>=${ver}`]
      }
      const uses = (match?.uses ?? []).filter((u) => u.group !== 'optional')
      runs = uses.some((u) => u.dir)
        ? uses.map((u) => add(u.group, u.depGroupName, u.packageName))
        : [add(params.group, params.depGroupName?.trim() || match?.depGroupName)]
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
        const edited = await updateCargoWorkspaceDepVersion(repoPath, match.cargoLocation.depKey, ver)
        if (!edited) {
          throw new Error(`Could not update "${match.cargoLocation.depKey}" in [workspace.dependencies] of Cargo.toml`)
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
  } else if (params.ecosystem === 'blood') {
    if (mode === 'latest' || pkg === BLOOD_TOOLCHAIN) {
      throw new Error(
        'Blood pins its compiler and Git tags exactly: change them in workspace.blood or package.blood (the release has an UPGRADE.md)',
      )
    }
    bin = 'blood'
    args = ['pkg', 'update', ...(pkg ? [pkg] : [])]
  } else {
    bin = await jsPackageManager(repoPath)
  }

  if (bin === 'npm') {
    if (pkg && mode === 'latest' && ver) {
      const uses = (await extractNpmDeps(repoPath)).find((d) => d.name === pkg)?.uses ?? []
      const members = uses.filter((u) => u.dir)
      args = ['install']
      // Each manifest that has it, else npm adds it to the root's. It stays in the group it has there
      for (const { dir } of members) args.push(`--workspace=${dir}`)
      if (members.length > 0 && members.length < uses.length) args.push('--include-workspace-root')
      if (members.length === 0 && params.group === 'dev') args.push('--save-dev')
      args.push(`${pkg}@${ver}`)
    } else if (pkg) {
      args = ['update', pkg]
    } else {
      args = ['update']
    }
  } else if (bin === 'bun' || bin === 'pnpm') {
    const deps = (await extractNpmDeps(repoPath)).filter((d) => !pkg || d.name === pkg)
    args = ['update']
    if (inMembers(deps)) args.push('-r')
    if (mode === 'latest') args.push('--latest')
    if (pkg) args.push(pkg)
  }

  runs ??= [args]
  const cmd = `${cmdPrefixNote}${runs.map((run) => [bin, ...run].join(' ')).join(' && ')}`
  const t0 = Date.now()
  let exitCode = 0
  let output: string

  try {
    const outputs: string[] = []
    for (const run of runs) {
      const { stdout, stderr } = await execFileAsync(bin, run, {
        cwd: repoPath,
        timeout: 120_000,
        maxBuffer: 8 * 1024 * 1024,
      })
      outputs.push(stdout, stderr)
    }
    output = outputs.filter(Boolean).join('\n').trim()
  } catch (err: any) {
    exitCode = typeof err?.code === 'number' ? err.code : 1
    output = [err?.stdout, err?.stderr, err?.message].filter(Boolean).join('\n').trim()
  }

  let changedFiles: string[] = []
  try {
    const { stdout } = await execFileAsync('git', ['status', '--porcelain'], {
      cwd: repoPath,
      timeout: 5_000,
      env: { ...process.env, ...NO_OPTIONAL_LOCKS },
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
    output: tailOf(output, MAX_OUTPUT),
    changedFiles,
    ranAt: new Date().toISOString(),
  }
}
