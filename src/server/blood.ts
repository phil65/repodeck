import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { compareVersions, getReleaseTuple } from '../lib/versions'
import {
  normalizeGitUrl,
  parseBloodLock,
  parseBloodPackage,
  parseBloodWorkspace,
  type BloodLockedDep,
  type BloodPackage,
  type BloodSource,
  type BloodWorkspace,
} from '../lib/blood'

const execFileAsync = promisify(execFile)

/** The release feed `blood update` reads */
const TOOLCHAIN_FEED = 'https://anoma.ly/release/blood/cli/stable.json'
/** The entry the pinned compiler is listed under; it decides the version of all `.Blood` packages */
export const BLOOD_TOOLCHAIN = 'blood'

export type BloodGitSource = Extract<BloodSource, { kind: 'git' }>

export interface BloodProject {
  workspace: BloodWorkspace | null
  packages: Array<{ dir: string; pkg: BloodPackage }>
  /** Null without a lock file */
  lock: BloodLockedDep[] | null
  /** Files that are there but could not be read, with the reason */
  errors: Array<{ file: string; error: string }>
}

/** The project in this folder; null if it has no Blood manifest. */
export async function readBloodProject(
  repoPath: string,
  expandMembers: (repoPath: string, patterns: readonly string[]) => Promise<string[]>,
): Promise<BloodProject | null> {
  const errors: BloodProject['errors'] = []
  const read = async <T>(file: string, parse: (text: string) => T): Promise<T | null> => {
    try {
      return parse(await fs.readFile(path.join(repoPath, file), 'utf8'))
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        errors.push({ file, error: err instanceof Error ? err.message : String(err) })
      }
      return null
    }
  }

  const workspace = await read('workspace.blood', parseBloodWorkspace)
  const members = workspace ? await expandMembers(repoPath, workspace.members) : []
  const packages: BloodProject['packages'] = []
  for (const dir of ['', ...members.map((m) => path.relative(repoPath, m))]) {
    const pkg = await read(path.join(dir, 'package.blood'), parseBloodPackage)
    if (pkg) packages.push({ dir, pkg })
  }
  if (!workspace && packages.length === 0 && errors.length === 0) return null
  return { workspace, packages, lock: await read('package.lock', parseBloodLock), errors }
}

export function toolchainOf(project: BloodProject): string | null {
  return project.workspace?.toolchain ?? project.packages.find((p) => p.pkg.toolchain)?.pkg.toolchain ?? null
}

/** The commit a Git dependency is locked to. */
export function lockedCommit(project: BloodProject, name: string, source: BloodGitSource): string | null {
  const url = normalizeGitUrl(source.url)
  return project.lock?.find((d) => d.name === name && normalizeGitUrl(d.url) === url)?.commit ?? null
}

/** What a Git dependency is compared with: the newest release tag for one that names a tag, else a branch. */
export function gitLookupKey(source: BloodGitSource): string {
  return `${normalizeGitUrl(source.url)}#${source.tag ? 'tags' : (source.branch ?? 'HEAD')}`
}

export async function fetchLatestBloodToolchain(): Promise<string> {
  const res = await fetch(TOOLCHAIN_FEED, {
    headers: { 'User-Agent': 'repodeck' },
    signal: AbortSignal.timeout(7000),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const version = ((await res.json()) as { release?: { version?: unknown } }).release?.version
  if (typeof version !== 'string') throw new Error('the release feed names no version')
  return version
}

/** The newest release tag of a repository, or the commit a branch is at. */
export async function fetchLatestGitVersion(source: BloodGitSource): Promise<string> {
  // `ext::` and the like run commands
  if (!/^(https?|ssh|git|file):\/\/|^git@/.test(source.url)) throw new Error('not a Git URL')
  const wanted = source.tag ? ['--tags', '--refs'] : []
  const ref = source.branch ? `refs/heads/${source.branch}` : 'HEAD'
  const { stdout } = await execFileAsync(
    'git',
    ['ls-remote', ...wanted, '--', source.url, ...(source.tag ? [] : [ref])],
    {
      timeout: 15_000,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: 'ssh -oBatchMode=yes' },
    },
  )
  const lines = stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split('\t'))
  if (!source.tag) {
    const commit = lines.find(([, name]) => name === ref)?.[0]
    if (!commit) throw new Error(`the repository has no ${source.branch ? `branch ${source.branch}` : 'HEAD'}`)
    return commit
  }
  const tags = lines
    .map(([, name]) => name?.replace('refs/tags/', '') ?? '')
    .filter((tag) => /^v?\d/.test(tag) && getReleaseTuple(tag)?.isPre === false)
    .sort((a, b) => compareVersions(b, a, 'crates'))
  if (!tags[0]) throw new Error('the repository has no release tags')
  return tags[0]
}

/** The page that shows what is new. */
export function bloodPageUrl(source: BloodGitSource | null, locked: string, latest: string): string {
  if (!source) return `https://github.com/anomalyco/blood/releases/tag/v${latest}`
  const url = normalizeGitUrl(source.url)
  return url.startsWith('https://github.com/') ? `${url}/compare/${locked}...${latest}` : url
}
