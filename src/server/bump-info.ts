import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { parse as parseToml } from 'smol-toml'
import { parse as parseYaml } from 'yaml'
import {
  classifyCommit,
  commitNotes,
  findReleaseRoute,
  nextPatch,
  readVersionPlan,
  type BumpCandidate,
  type BumpCommit,
  type BumpNote,
  type RepoBumpInfo,
  type RepoBumpResult,
  type VersionPlan,
} from '../lib/bump'
import { parseRepodeckManifest } from '../lib/manifest-schema'
import { getAllowedHostOwners } from './accounts'
import {
  compareDep,
  compareOutdated,
  findOwnPackages,
  lookUpLatest,
  packageKey,
  minimumOf,
  readDirectDeps,
  type RawDirectDep,
  type UncheckedDepEntry,
} from './deps'
import { NO_OPTIONAL_LOCKS, runPool, scanWorkspace } from './workspace'
import { getEnabledWorkspaceRoots, isServerMirrorMode, resolveRepoLocalPath } from './workspaces'

const execFileAsync = promisify(execFile)

/** Runs git and returns its output; throws with git's message. */
export async function git(cwd: string, args: string[], timeout = 20_000): Promise<string> {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd,
      timeout,
      maxBuffer: 32 * 1024 * 1024,
      env: { ...process.env, ...NO_OPTIONAL_LOCKS, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
    })
    return stdout.trimEnd()
  } catch (err) {
    const { killed, stderr, message } = err as { killed?: boolean; stderr?: string; message: string }
    const reason = killed ? `took longer than ${timeout / 1000} s` : stderr?.trim() || message
    throw new Error(`git ${args[0]}: ${reason}`, { cause: err })
  }
}

export async function gitOrNull(cwd: string, args: string[]): Promise<string | null> {
  return git(cwd, args).catch(() => null)
}

/** Hooks skip the files a commit doesn't touch, but a new version can break any of them */
export const ALL_FILES_CHECK = 'pre-commit hooks on all files'

export function assertBumpAllowed(): void {
  if (isServerMirrorMode()) throw new Error('Bumping needs local checkouts and is not available on the server.')
}

export async function defaultBranch(repoPath: string): Promise<string> {
  const head = await gitOrNull(repoPath, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])
  if (head) return head.slice('origin/'.length)
  for (const branch of ['main', 'master']) {
    if (await gitOrNull(repoPath, ['rev-parse', '--verify', '-q', `refs/remotes/origin/${branch}`])) return branch
  }
  throw new Error('origin has no main branch that is known here; fetch it first')
}

/** Lines of the last release commit that have the version, and what else it changed. */
export async function readLastRelease(repoPath: string, tag: string): Promise<VersionPlan> {
  const diff = await git(repoPath, [
    'show',
    '--src-prefix=a/',
    '--dst-prefix=b/',
    '--no-color',
    '--no-ext-diff',
    '--unified=0',
    '--format=',
    `${tag}^{commit}`,
  ])
  return readVersionPlan(diff, tag.replace(/^v/, ''))
}

async function readCommits(repoPath: string, range: string): Promise<BumpCommit[]> {
  const out = await git(repoPath, ['log', '--no-merges', '--format=%H%x1f%an%x1f%cI%x1f%s%x1f%b%x1e', range])
  return out
    .split('\x1e')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [oid, author, committedAt, subject, body] = entry.split('\x1f') as [string, string, string, string, string]
      return { oid, author, committedAt, subject, kind: classifyCommit(subject, body) }
    })
}

/** Reads a repo's state on `ref`, a commit of its default branch on the remote. */
export async function readBumpInfo(repoKey: string, repoPath: string, ref?: string): Promise<RepoBumpInfo> {
  const branch = await defaultBranch(repoPath)
  const head = await git(repoPath, ['rev-parse', '--verify', `${ref ?? `refs/remotes/origin/${branch}`}^{commit}`])
  const [files, lastTag, status, hooksDir] = await Promise.all([
    git(repoPath, ['ls-tree', '-r', '--name-only', head]).then((out) => new Set(out.split('\n'))),
    gitOrNull(repoPath, ['describe', '--tags', '--abbrev=0', '--match', 'v[0-9]*', head]),
    git(repoPath, ['status', '--porcelain']),
    git(repoPath, ['rev-parse', '--path-format=absolute', '--git-path', 'hooks']),
  ])
  const show = async (file: string) => (files.has(file) ? await git(repoPath, ['show', `${head}:${file}`]) : null)
  const fetchedAt = await git(repoPath, ['rev-parse', '--path-format=absolute', '--git-path', 'FETCH_HEAD'])
    .then((file) => fs.stat(file))
    .then(
      (stat) => stat.mtime.toISOString(),
      () => null,
    )

  const notes: BumpNote[] = []
  const block = (text: string) => notes.push({ level: 'block', text })

  const manifestText = (await show('.repodeck.toml')) ?? (await show('.github/repodeck.toml'))
  const { manifest, error: manifestError } = manifestText
    ? parseRepodeckManifest(parseToml(manifestText))
    : { manifest: null, error: null }
  if (manifestError) {
    // It may turn releases off where it can't be read
    const isUnclear = !manifest || /\bbump\b/.test(manifestError)
    notes.push({ level: isUnclear ? 'block' : 'warn', text: `.repodeck.toml: ${manifestError}` })
  }
  if (manifest?.bump?.release === false) block('.repodeck.toml turns releases off')

  const packageJson = await show('package.json')
  const scripts = packageJson ? (JSON.parse(packageJson) as { scripts?: Record<string, string> }).scripts : undefined
  if (scripts?.release) block('the repo has its own release script (package.json)')

  const workflowFiles = [...files].filter((f) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(f))
  const route = findReleaseRoute(
    await Promise.all(
      workflowFiles.map(async (file) => {
        const text = (await show(file)) ?? ''
        try {
          const data = parseYaml(text) as { on?: unknown } | null
          return { file: path.basename(file), on: data?.on, text }
        } catch {
          block(`${file} can't be read, so what a release starts is not known`)
          return { file: path.basename(file), on: null, text }
        }
      }),
    ),
  )
  if (!route) block('no workflow publishes on a tag or a GitHub release')

  let version: string | null = null
  let nextVersion: string | null = null
  let commits: BumpCommit[] = []
  if (!lastTag) {
    block('there is no release yet: make the first one by hand')
  } else {
    version = lastTag.replace(/^v/, '')
    nextVersion = nextPatch(version)
    if (!nextVersion) block(`the last release ${lastTag} is not a plain x.y.z version`)
    const [plan, since] = await Promise.all([
      readLastRelease(repoPath, lastTag),
      readCommits(repoPath, `${lastTag}..${head}`),
    ])
    commits = since
    notes.push(...commitNotes(commits), ...(await versionNotes(plan, lastTag, show)))
  }

  const dirty = status.split('\n').filter(Boolean).length
  if (dirty)
    notes.push({ level: 'info', text: `${dirty} uncommitted file(s) in your checkout; the bump leaves them alone` })

  const checks: string[] = []
  if (await fs.stat(path.join(hooksDir, 'pre-commit')).catch(() => null)) {
    checks.push(files.has('.pre-commit-config.yaml') ? ALL_FILES_CHECK : 'git hooks')
  }
  if (manifest?.bump?.check) checks.push(manifest.bump.check)
  if (checks.length === 0)
    notes.push({ level: 'info', text: 'nothing checks the update before the push: no hooks, no [bump] check' })

  return {
    repoKey,
    branch,
    head,
    fetchedAt,
    lastTag,
    version,
    nextVersion,
    commits,
    route,
    lockTracked: {
      pypi: files.has('uv.lock'),
      crates: files.has('Cargo.lock'),
      npm: ['bun.lock', 'package-lock.json', 'pnpm-lock.yaml'].some((f) => files.has(f)),
      blood: files.has('package.lock'),
    },
    checks,
    notes,
  }
}

async function versionNotes(
  plan: VersionPlan,
  tag: string,
  show: (file: string) => Promise<string | null>,
): Promise<BumpNote[]> {
  if (plan.lines.length === 0) {
    return [{ level: 'block', text: `the commit of ${tag} changes no version, so it can't be repeated` }]
  }
  const notes: BumpNote[] = []
  if (plan.other.length > 0) {
    notes.push({ level: 'block', text: `the commit of ${tag} also changed ${plan.other.slice(0, 4).join(', ')}` })
  }
  const missing = new Set<string>()
  for (const { file, line } of plan.lines) {
    const text = await show(file)
    if (!text?.split('\n').some((l) => l.replace(/\r$/, '') === line)) missing.add(file)
  }
  if (missing.size > 0) {
    notes.push({ level: 'block', text: `the version in ${[...missing].join(', ')} is not the one of ${tag} any more` })
  }
  if (plan.changelogs.length > 0) {
    notes.push({ level: 'warn', text: `${plan.changelogs.join(', ')} gets no entry for the release` })
  }
  return notes
}

export async function fetchRepo(repoPath: string): Promise<void> {
  await git(repoPath, ['fetch', '-q', '--tags', 'origin'], 60_000)
}

const MANIFEST_RE =
  /(^|\/)(pyproject\.toml|uv\.lock|Cargo\.(toml|lock)|package\.json|bun\.lock|package-lock\.json|pnpm-(lock|workspace)\.yaml|(package|workspace)\.blood|package\.lock)$/

/** Direct deps by `folder:commit`: a commit doesn't change */
const depsAtCommit = new Map<string, RawDirectDep[]>()

/** The direct deps of a commit. The checkout can be behind it, on another branch or have changes. */
async function readDepsAt(repoPath: string, oid: string): Promise<RawDirectDep[]> {
  const key = `${repoPath}:${oid}`
  const known = depsAtCommit.get(key)
  if (known) return known
  const files = (await git(repoPath, ['ls-tree', '-r', '--name-only', oid]))
    .split('\n')
    .filter((f) => MANIFEST_RE.test(f))
  if (files.length === 0) return []
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'repodeck-manifests-'))
  try {
    await Promise.all(
      files.map(async (file) => {
        const text = await git(repoPath, ['show', `${oid}:${file}`])
        await fs.mkdir(path.dirname(path.join(dir, file)), { recursive: true })
        await fs.writeFile(path.join(dir, file), text)
      }),
    )
    const deps = await readDirectDeps(dir)
    for (const old of depsAtCommit.keys()) if (old.startsWith(`${repoPath}:`)) depsAtCommit.delete(old)
    depsAtCommit.set(key, deps)
    return deps
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

type ComparableDep = RawDirectDep & { locked: string; isLocked: boolean }

/** Without a lock file, a Python package is as old as the lowest version it asks for. */
function comparable(dep: RawDirectDep): ComparableDep | null {
  if (dep.locked) return { ...dep, locked: dep.locked, isLocked: true }
  const minimum = dep.ecosystem === 'pypi' && dep.unlockedReason === 'no lockfile' ? minimumOf(dep.spec) : null
  return minimum ? { ...dep, locked: minimum, isLocked: false } : null
}

/** The bump info of the given repos, with what the remote has now or what was last fetched. */
export async function collectBumpInfo(options: { repoKeys: string[]; fetch: boolean }): Promise<RepoBumpResult[]> {
  assertBumpAllowed()
  const [roots, owners] = await Promise.all([getEnabledWorkspaceRoots(), getAllowedHostOwners()])
  const { repos } = await scanWorkspace(roots, owners.size > 0 ? owners : null)
  const ownPackages = findOwnPackages(repos)

  const read = await runPool(options.repoKeys, 8, async (repoKey) => {
    try {
      const repoPath = await resolveRepoLocalPath(repoKey)
      if (!repoPath) throw new Error('no local checkout')
      if (options.fetch) await fetchRepo(repoPath)
      const info = await readBumpInfo(repoKey, repoPath)
      return { info, deps: await readDepsAt(repoPath, info.head) }
    } catch (err) {
      return { repoKey, error: err instanceof Error ? err.message : String(err) }
    }
  })

  const all = read.flatMap((r) => (r.deps ?? []).flatMap((dep) => comparable(dep) ?? []))
  // The versions of own packages change right here, too late for the cache
  const isOwn = (dep: ComparableDep) => ownPackages.has(packageKey(dep))
  const others = await lookUpLatest(all.filter((dep) => !isOwn(dep)))
  const own = await lookUpLatest(all.filter(isOwn), options.fetch)
  const latest = {
    versions: { ...others.versions, ...own.versions },
    errors: new Map([...others.errors, ...own.errors]),
    checked: others.checked + own.checked,
  }
  return read.map((result): RepoBumpResult => {
    if (!result.info) return { ok: false, repoKey: result.repoKey, error: result.error }
    const { info, deps } = result
    const candidates: BumpCandidate[] = []
    const unchecked: UncheckedDepEntry[] = []
    for (const dep of deps) {
      const known = comparable(dep)
      if (!known) {
        // A Python package without a lower limit has nothing to raise
        if (dep.ecosystem === 'pypi' && dep.unlockedReason === 'no lockfile') continue
        const { ecosystem, name, group, unlockedReason } = dep
        const error = unlockedReason ?? 'not in lockfile'
        unchecked.push({ repoKey: info.repoKey, ecosystem, name, group, locked: '', error })
        continue
      }
      const compared = compareDep(info.repoKey, known, latest, ownPackages)
      if (compared?.kind === 'unchecked') unchecked.push(compared.entry)
      if (compared?.kind !== 'outdated') continue
      const { entry } = compared
      // That the lowest version is an old one is fine for a library
      if (!known.isLocked && !entry.isOwnStack && !entry.constrained) continue
      candidates.push({ ...entry, isLocked: known.isLocked })
    }
    return { ok: true, info: { ...info, candidates: candidates.sort(compareOutdated), unchecked } }
  })
}

/** For each repo the ones of the list whose release has to come first. */
export async function releaseOrder(repoKeys: string[]): Promise<Map<string, string[]>> {
  const [roots, owners] = await Promise.all([getEnabledWorkspaceRoots(), getAllowedHostOwners()])
  const { requiredDeps, optionalDeps } = await scanWorkspace(roots, owners.size > 0 ? owners : null)
  const order = new Map<string, string[]>()
  const open = new Set<string>()
  const visit = (key: string) => {
    if (order.has(key) || open.has(key)) return
    open.add(key)
    const deps = [...(requiredDeps.get(key) ?? []), ...(optionalDeps.get(key) ?? [])].filter((d) =>
      repoKeys.includes(d),
    )
    deps.forEach(visit)
    // A repo that is not placed yet depends on this one in turn: nobody waits in a circle
    order.set(
      key,
      deps.filter((d) => order.has(d)),
    )
  }
  repoKeys.forEach(visit)
  return order
}
