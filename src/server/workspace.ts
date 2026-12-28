import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { parse as parseToml } from 'smol-toml'
import { parseBloodPackage, parseBloodWorkspace } from '../lib/blood'
import type { LocalGitInfo, TechTag } from '../lib/types'

const execFileAsync = promisify(execFile)

/**
 * Without it `git status` also saves the refreshed index, and its lock makes a commit fail that an
 * agent or the user starts at that moment. Commands that have to write still lock.
 */
export const NO_OPTIONAL_LOCKS = { GIT_OPTIONAL_LOCKS: '0' }

type ManifestKind = 'pyproject' | 'cargo' | 'package.json' | 'blood'

export interface LocalRepoScan {
  /** Canonical repo key: lowercase `owner/repo` (or `host/owner/repo` on cross-host collision) */
  repoKey: string
  folderName: string
  localPath: string
  /** Forge host (lowercase, without www.), e.g. github.com, codeberg.org, gitlab.com */
  host: string
  /** Canonical lowercase "host/owner/repo" */
  canonicalKey: string
  /** Lowercase "owner/repo" extracted from git remote */
  remoteFullNameLower: string
  /** Original-case "owner/repo" extracted from git remote */
  remoteFullName: string
  owner: string
  remoteRepoName: string
  manifests: Array<ManifestKind>
  tech: TechTag
  providedPackages: string[]
  rawRequiredPackages: string[]
  rawOptionalPackages: string[]
  git: LocalGitInfo
}

export interface WorkspaceScanResult {
  workspaceRoot: string
  repos: LocalRepoScan[]
  /** `repoKey` (`owner/repo`) keyed dependency edges */
  requiredDeps: Map<string, string[]>
  optionalDeps: Map<string, string[]>
  usedBy: Map<string, string[]>
  optionalUsedBy: Map<string, string[]>
}

function normPkg(name: string): string {
  return name
    .trim()
    .replace(/[-_.]+/g, '-')
    .toLowerCase()
}

function parsePyReqName(req: string): string {
  const head = req.trim().split(/[\s[<>=!~;@(]/, 1)[0] ?? ''
  return normPkg(head)
}

export function parseRemoteUrl(raw: string): { host: string; owner: string; repo: string } | null {
  const cleaned = raw.trim()
  // SCP-style SSH: git@host:owner/repo.git
  const scp = cleaned.match(/^[^@\s]+@([^:\s/]+):(.+?)(?:\.git)?$/)
  if (scp?.[1] && scp[2]) {
    const host = scp[1].toLowerCase().replace(/^www\./, '')
    const pathPart = scp[2].replace(/^\/+|\/+$/g, '')
    const slash = pathPart.lastIndexOf('/')
    if (slash > 0) {
      return { host, owner: pathPart.slice(0, slash), repo: pathPart.slice(slash + 1) }
    }
  }
  // Standard URL: https://host/owner/repo(.git) or ssh://git@host/owner/repo(.git)
  try {
    const u = new URL(cleaned)
    const host = u.host.toLowerCase().replace(/^www\./, '')
    const pathPart = u.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '')
    const slash = pathPart.lastIndexOf('/')
    if (slash > 0) {
      return { host, owner: pathPart.slice(0, slash), repo: pathPart.slice(slash + 1) }
    }
  } catch {
    // ignore unparseable remote
  }
  return null
}

async function execGit(cwd: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], {
      timeout: 4000,
      maxBuffer: 1024 * 1024,
    })
    return stdout
  } catch {
    return null
  }
}

/** `git status` with the limits of the Git tab: a large repo on a slow drive takes its time. */
async function readGitStatus(cwd: string): Promise<{ output: string } | { error: string }> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', cwd, 'status', '--porcelain=v1', '-b'], {
      timeout: 20_000,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, ...NO_OPTIONAL_LOCKS, LC_ALL: 'C' },
    })
    return { output: stdout }
  } catch (err) {
    const { killed, stderr, message } = err as { killed?: boolean; stderr?: string; message?: string }
    const [reason] = (stderr?.trim() || message || String(err)).split('\n')
    return { error: killed && !stderr ? 'git status took longer than 20 s' : reason! }
  }
}

/** Commits of a branch that are on no remote branch, for one whose upstream was deleted; 0 when git fails. */
export async function countUnpushedCommits(cwd: string, ref = 'HEAD'): Promise<number> {
  return Number.parseInt((await execGit(cwd, ['rev-list', '--count', ref, '--not', '--remotes'])) ?? '', 10) || 0
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await fs.access(p)
    return true
  } catch {
    return false
  }
}

async function expandSimpleGlob(root: string, pattern: string): Promise<string[]> {
  // Handle common workspace patterns: "packages/*", "crates/*", or direct relative path
  const clean = pattern.replace(/\/+$/, '')
  if (!clean.includes('*')) {
    const full = path.join(root, clean)
    return (await fileExists(full)) ? [full] : []
  }
  const parts = clean.split('/')
  if (parts.length === 2 && parts[1] === '*') {
    const base = path.join(root, parts[0]!)
    try {
      const entries = await fs.readdir(base, { withFileTypes: true })
      return entries.filter((e) => e.isDirectory()).map((e) => path.join(base, e.name))
    } catch {
      return []
    }
  }
  return []
}

async function readPyManifest(manifestPath: string): Promise<{
  name: string
  required: string[]
  optional: string[]
  members: string[]
} | null> {
  try {
    const raw = await fs.readFile(manifestPath, 'utf8')
    const data = parseToml(raw) as Record<string, any>
    const project = data.project as Record<string, any> | undefined
    const name = typeof project?.name === 'string' ? normPkg(project.name) : null
    const required = Array.isArray(project?.dependencies)
      ? project.dependencies.filter((x): x is string => typeof x === 'string').map(parsePyReqName)
      : []
    const optional: string[] = []
    if (project?.['optional-dependencies'] && typeof project['optional-dependencies'] === 'object') {
      for (const list of Object.values(project['optional-dependencies'])) {
        if (Array.isArray(list)) {
          for (const item of list) {
            if (typeof item === 'string') optional.push(parsePyReqName(item))
          }
        }
      }
    }
    const members = Array.isArray(data.tool?.uv?.workspace?.members)
      ? data.tool.uv.workspace.members.filter((x: unknown): x is string => typeof x === 'string')
      : []
    if (!name && members.length === 0) return null
    return { name: name ?? '', required, optional, members }
  } catch {
    return null
  }
}

async function readCargoManifest(manifestPath: string): Promise<{
  name: string
  required: string[]
  optional: string[]
  members: string[]
} | null> {
  try {
    const raw = await fs.readFile(manifestPath, 'utf8')
    const data = parseToml(raw) as Record<string, any>
    const pkg = data.package as Record<string, any> | undefined
    const name = typeof pkg?.name === 'string' ? normPkg(pkg.name) : ''
    const required: string[] = []
    const optional: string[] = []

    const addDeps = (obj: unknown, target: string[]) => {
      if (!obj || typeof obj !== 'object') return
      for (const [depName, val] of Object.entries(obj as Record<string, any>)) {
        const isOpt = typeof val === 'object' && val !== null && val.optional === true
        // `alias = { package = "crate-name" }`
        const crate = typeof val?.package === 'string' ? val.package : depName
        ;(isOpt ? optional : target).push(normPkg(crate))
      }
    }

    // The manifest's own tables, and those of `[target.'cfg(...)']`
    for (const table of [data, ...Object.values((data.target ?? {}) as Record<string, typeof data>)]) {
      addDeps(table?.dependencies, required)
      addDeps(table?.['build-dependencies'], required)
      addDeps(table?.['dev-dependencies'], optional)
    }
    addDeps(data.workspace?.dependencies, required)

    const members = Array.isArray(data.workspace?.members)
      ? data.workspace.members.filter((x: unknown): x is string => typeof x === 'string')
      : []

    if (!name && members.length === 0) return null
    return { name, required, optional, members }
  } catch {
    return null
  }
}

async function readJsManifest(manifestPath: string): Promise<{
  name: string
  required: string[]
  optional: string[]
  members: string[]
} | null> {
  try {
    const raw = await fs.readFile(manifestPath, 'utf8')
    const data = JSON.parse(raw) as Record<string, any>
    const name = typeof data.name === 'string' ? data.name.toLowerCase() : ''
    const required: string[] = []
    const optional: string[] = []

    for (const k of ['dependencies', 'peerDependencies']) {
      if (data[k] && typeof data[k] === 'object') {
        required.push(...Object.keys(data[k]).map((d) => d.toLowerCase()))
      }
    }
    for (const k of ['devDependencies', 'optionalDependencies']) {
      if (data[k] && typeof data[k] === 'object') {
        optional.push(...Object.keys(data[k]).map((d) => d.toLowerCase()))
      }
    }

    let members: string[] = []
    if (Array.isArray(data.workspaces)) {
      members = data.workspaces.filter((x: unknown): x is string => typeof x === 'string')
    } else if (data.workspaces && Array.isArray(data.workspaces.packages)) {
      members = data.workspaces.packages.filter((x: unknown): x is string => typeof x === 'string')
    }
    if (!name && members.length === 0) return null
    return { name, required, optional, members }
  } catch {
    return null
  }
}

/** Only packages from Git: the others come with the compiler or are members of the workspace. */
async function readBloodManifest(manifestPath: string): Promise<{
  name: string
  required: string[]
  optional: string[]
  members: string[]
} | null> {
  try {
    const pkg = parseBloodPackage(await fs.readFile(manifestPath, 'utf8'))
    const fromGit = pkg.deps.filter((d) => d.source.kind === 'git')
    return {
      name: pkg.name.toLowerCase(),
      required: fromGit.filter((d) => !d.isTest).map((d) => d.name.toLowerCase()),
      optional: fromGit.filter((d) => d.isTest).map((d) => d.name.toLowerCase()),
      members: [],
    }
  } catch {
    return null
  }
}

async function readBloodMembers(repoPath: string): Promise<string[]> {
  try {
    const { members } = parseBloodWorkspace(await fs.readFile(path.join(repoPath, 'workspace.blood'), 'utf8'))
    return [...new Set(['.', ...members])]
  } catch {
    return []
  }
}

function classifyTechFromManifests(manifests: Array<ManifestKind>): TechTag {
  const hasPy = manifests.includes('pyproject')
  const hasRs = manifests.includes('cargo')
  const hasJs = manifests.includes('package.json')
  // Its helper scripts often have a pyproject.toml or package.json
  if (manifests.includes('blood')) return 'blood'
  if (hasPy && hasRs) return 'py+rs'
  if (hasRs && hasJs) return 'rs+ts'
  if (hasPy) return 'python'
  if (hasRs) return 'rust'
  if (hasJs) return 'ts'
  return 'other'
}

async function isRepoRetired(repoPath: string): Promise<boolean> {
  try {
    const readme = await fs.readFile(path.join(repoPath, 'README.md'), 'utf8')
    const head = readme.split('\n').slice(0, 8).join('\n')
    return /archived|merged into|retired/i.test(head)
  } catch {
    return false
  }
}

const NO_COMMITS = 'No commits yet on '

async function inspectLocalGit(repoPath: string, folderName: string): Promise<LocalGitInfo> {
  const [status, retired] = await Promise.all([readGitStatus(repoPath), isRepoRetired(repoPath)])

  let branch = 'unknown'
  let isDetached = false
  let ahead = 0
  let behind = 0
  let hasUpstream = false
  let upstreamGone = false
  let dirtyCount: number | null = null

  if ('output' in status) {
    const lines = status.output.split('\n').filter(Boolean)
    const header = lines[0] ?? ''
    dirtyCount = Math.max(0, lines.length - 1)

    if (header.startsWith('## ')) {
      const rest = header.slice(3)
      if (rest.startsWith('HEAD (no branch)')) {
        branch = 'HEAD'
        isDetached = true
      } else {
        const dotIdx = rest.indexOf('...')
        if (dotIdx !== -1) {
          const hasCommits = !rest.startsWith(NO_COMMITS)
          branch = rest.slice(hasCommits ? 0 : NO_COMMITS.length, dotIdx)
          hasUpstream = true
          const aheadMatch = rest.match(/ahead (\d+)/)
          const behindMatch = rest.match(/behind (\d+)/)
          if (aheadMatch) ahead = Number.parseInt(aheadMatch[1]!, 10)
          if (behindMatch) behind = Number.parseInt(behindMatch[1]!, 10)
          upstreamGone = hasCommits && rest.endsWith(' [gone]')
          if (upstreamGone) ahead = await countUnpushedCommits(repoPath)
        } else {
          branch = rest.replace(NO_COMMITS, '').split(' ')[0] ?? 'main'
        }
      }
    }
  }

  return {
    folderName,
    localPath: repoPath,
    branch,
    isDetached,
    dirtyCount,
    ...('error' in status ? { statusError: status.error } : {}),
    ahead,
    behind,
    hasUpstream,
    upstreamGone,
    isRetired: retired,
  }
}

/** Runs `worker` over `items`, at most `concurrency` at a time; results in input order. */
export async function runPool<T, R>(items: T[], concurrency: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let index = 0
  async function next() {
    while (index < items.length) {
      const i = index++
      results[i] = await worker(items[i]!)
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => next()))
  return results
}

export async function scanWorkspace(
  workspaceRoots: string | string[],
  ownerFilter: string | Set<string> | null,
): Promise<WorkspaceScanResult> {
  const roots = Array.isArray(workspaceRoots) ? workspaceRoots : [workspaceRoots]
  const primaryRoot = roots[0] ?? ''

  const candidates: Array<{ folderName: string; repoPath: string }> = []
  for (const root of roots) {
    let entries: Array<{ name: string; isDirectory: () => boolean }>
    try {
      entries = await fs.readdir(root, { withFileTypes: true })
    } catch {
      continue
    }
    const dirs = entries
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => e.name)
      .sort()
    for (const folderName of dirs) {
      candidates.push({ folderName, repoPath: path.join(root, folderName) })
    }
  }

  if (candidates.length === 0) {
    return {
      workspaceRoot: primaryRoot,
      repos: [],
      requiredDeps: new Map(),
      optionalDeps: new Map(),
      usedBy: new Map(),
      optionalUsedBy: new Map(),
    }
  }

  const scanned = await runPool(candidates, 10, async ({ folderName, repoPath }): Promise<LocalRepoScan | null> => {
    if (!(await fileExists(path.join(repoPath, '.git')))) return null

    let remoteUrl = await execGit(repoPath, ['remote', 'get-url', 'origin'])
    if (!remoteUrl) {
      remoteUrl = await execGit(repoPath, ['remote', 'get-url', 'remote'])
    }
    if (!remoteUrl) return null

    const parsed = parseRemoteUrl(remoteUrl)
    if (!parsed) return null
    const hostOwner = `${parsed.host}/${parsed.owner}`.toLowerCase()
    if (typeof ownerFilter === 'string') {
      if (parsed.owner.toLowerCase() !== ownerFilter.toLowerCase()) return null
    } else if (ownerFilter instanceof Set && ownerFilter.size > 0) {
      if (!ownerFilter.has(hostOwner) && !ownerFilter.has(parsed.owner.toLowerCase())) {
        return null
      }
    }

    const manifests: Array<ManifestKind> = []
    const provided = new Set<string>()
    const rawReq = new Set<string>()
    const rawOpt = new Set<string>()

    const readers: Array<{
      file: string
      kind: ManifestKind
      eco: 'pypi' | 'crates' | 'npm' | 'blood'
      read: (p: string) => Promise<{
        name: string
        required: string[]
        optional: string[]
        members: string[]
      } | null>
    }> = [
      { file: 'pyproject.toml', kind: 'pyproject', eco: 'pypi', read: readPyManifest },
      { file: 'Cargo.toml', kind: 'cargo', eco: 'crates', read: readCargoManifest },
      { file: 'package.json', kind: 'package.json', eco: 'npm', read: readJsManifest },
      { file: 'package.blood', kind: 'blood', eco: 'blood', read: readBloodManifest },
    ]

    const cargoMemberDirs: string[] = []
    for (const r of readers) {
      const topPath = path.join(repoPath, r.file)
      // Blood keeps its members in a file of their own, and the root doesn't need a package then
      const bloodMembers = r.kind === 'blood' ? await readBloodMembers(repoPath) : []
      if (bloodMembers.length === 0 && !(await fileExists(topPath))) continue
      manifests.push(r.kind)
      const top =
        bloodMembers.length > 0
          ? { name: '', required: [], optional: [], members: bloodMembers }
          : await r.read(topPath)
      if (!top) continue
      const allFound = [top]
      for (const pattern of top.members) {
        const memberDirs = await expandSimpleGlob(repoPath, pattern)
        for (const mDir of memberDirs) {
          if (r.kind === 'cargo') cargoMemberDirs.push(mDir)
          const mPath = path.join(mDir, r.file)
          if (await fileExists(mPath)) {
            const sub = await r.read(mPath)
            if (sub) allFound.push(sub)
          }
        }
      }
      for (const item of allFound) {
        if (item.name) provided.add(`${r.eco}:${item.name}`)
        for (const d of item.required) rawReq.add(`${r.eco}:${d}`)
        for (const d of item.optional) rawOpt.add(`${r.eco}:${d}`)
      }
    }

    // For Cargo repos with Python bindings in subfolders (e.g. bindings/python/pyproject.toml),
    // also capture their PyPI package name & Python dependencies.
    if (manifests.includes('cargo')) {
      const pySubCandidates = [
        ...cargoMemberDirs,
        path.join(repoPath, 'python'),
        path.join(repoPath, 'py'),
        path.join(repoPath, 'bindings', 'python'),
        path.join(repoPath, 'crates', 'python'),
      ]
      const seenPyDirs = new Set<string>()
      for (const dir of pySubCandidates) {
        const resolved = path.resolve(dir)
        if (seenPyDirs.has(resolved)) continue
        seenPyDirs.add(resolved)
        const pyPath = path.join(resolved, 'pyproject.toml')
        if (!(await fileExists(pyPath))) continue
        const subPy = await readPyManifest(pyPath)
        if (!subPy) continue
        if (!manifests.includes('pyproject')) manifests.push('pyproject')
        if (subPy.name) provided.add(`pypi:${subPy.name}`)
        for (const d of subPy.required) rawReq.add(`pypi:${d}`)
        for (const d of subPy.optional) rawOpt.add(`pypi:${d}`)
      }
    }

    // Remove required from optional
    for (const d of rawReq) rawOpt.delete(d)

    const git = await inspectLocalGit(repoPath, folderName)
    const remoteFullName = `${parsed.owner}/${parsed.repo}`
    const remoteFullNameLower = remoteFullName.toLowerCase()
    const canonicalKey = `${parsed.host}/${remoteFullNameLower}`

    return {
      repoKey: remoteFullNameLower,
      folderName,
      localPath: repoPath,
      host: parsed.host,
      canonicalKey,
      remoteFullName,
      remoteFullNameLower,
      owner: parsed.owner,
      remoteRepoName: parsed.repo,
      manifests,
      tech: classifyTechFromManifests(manifests),
      providedPackages: [...provided],
      rawRequiredPackages: [...rawReq],
      rawOptionalPackages: [...rawOpt],
      git,
    }
  })

  // Deduplicate across multiple dev folders ONLY by canonical remote key (host/owner/repo),
  // so distinct repos that share a local folder name in different dev folders are both kept.
  const seenCanonical = new Set<string>()
  const usedRepoKeys = new Set<string>()
  const repos: LocalRepoScan[] = []
  for (const r of scanned) {
    if (!r) continue
    if (seenCanonical.has(r.canonicalKey)) continue
    seenCanonical.add(r.canonicalKey)
    const repoKey = usedRepoKeys.has(r.remoteFullNameLower) ? r.canonicalKey : r.remoteFullNameLower
    usedRepoKeys.add(repoKey)
    repos.push({ ...r, repoKey })
  }

  // Map `ecosystem:pkg` -> canonical repoKey (`owner/repo`)
  const pkgOwner = new Map<string, string>()
  for (const r of repos) {
    for (const pkg of r.providedPackages) {
      if (pkg) pkgOwner.set(pkg, r.repoKey)
    }
  }

  const requiredDeps = new Map<string, string[]>()
  const optionalDeps = new Map<string, string[]>()
  const usedBy = new Map<string, string[]>()
  const optionalUsedBy = new Map<string, string[]>()

  for (const r of repos) {
    usedBy.set(r.repoKey, [])
    optionalUsedBy.set(r.repoKey, [])
  }

  for (const r of repos) {
    const reqSet = new Set<string>()
    for (const d of r.rawRequiredPackages) {
      const target = pkgOwner.get(d)
      if (target && target !== r.repoKey) reqSet.add(target)
    }
    const optSet = new Set<string>()
    for (const d of r.rawOptionalPackages) {
      const target = pkgOwner.get(d)
      if (target && target !== r.repoKey && !reqSet.has(target)) optSet.add(target)
    }

    const reqList = [...reqSet].sort()
    const optList = [...optSet].sort()
    requiredDeps.set(r.repoKey, reqList)
    optionalDeps.set(r.repoKey, optList)

    for (const dep of reqList) {
      usedBy.get(dep)?.push(r.repoKey)
    }
    for (const dep of optList) {
      optionalUsedBy.get(dep)?.push(r.repoKey)
    }
  }

  for (const list of usedBy.values()) list.sort()
  for (const list of optionalUsedBy.values()) list.sort()

  return {
    workspaceRoot: primaryRoot,
    repos,
    requiredDeps,
    optionalDeps,
    usedBy,
    optionalUsedBy,
  }
}

export async function countLocalCommitsBetween(
  repoPath: string,
  fromOid: string,
  toOid: string,
): Promise<number | null> {
  // Shallow checkouts (--depth=1) have truncated parent chains and return misleading counts like 1
  const isShallow = await execGit(repoPath, ['rev-parse', '--is-shallow-repository'])
  if (isShallow?.trim() === 'true') return null
  const out = await execGit(repoPath, ['rev-list', '--count', `${fromOid}..${toOid}`])
  if (!out) return null
  const n = Number.parseInt(out.trim(), 10)
  return Number.isFinite(n) ? n : null
}
