import { z } from 'zod'
import type { OutdatedDepEntry, UncheckedDepEntry } from '../server/deps'

/**
 * Bumping dependencies up to a patch release: the types the server and the Bump view share, and the
 * rules that need neither git nor the network.
 */

/** How far a bump goes. Each target includes the ones before it. */
export const BUMP_TARGETS = ['update', 'commit', 'push', 'release'] as const
export type BumpTarget = (typeof BUMP_TARGETS)[number]

export const BUMP_STEPS = ['prepare', 'update', 'commit', 'push', 'ci', 'version', 'tag', 'published'] as const
export type BumpStepId = (typeof BUMP_STEPS)[number]

const LAST_STEP: Record<BumpTarget, BumpStepId> = {
  update: 'update',
  commit: 'commit',
  push: 'push',
  release: 'published',
}

export function stepsUpTo(target: BumpTarget): BumpStepId[] {
  return BUMP_STEPS.slice(0, BUMP_STEPS.indexOf(LAST_STEP[target]) + 1)
}

// ── Commits and versions ─────────────────────────────────────────────────────

export type CommitKind = 'breaking' | 'feat' | 'fix' | 'deps' | 'internal' | 'untyped'

export interface BumpCommit {
  oid: string
  subject: string
  author: string
  committedAt: string
  kind: CommitKind
}

const COMMIT_TYPES: Record<string, CommitKind> = {
  feat: 'feat',
  feature: 'feat',
  fix: 'fix',
  perf: 'fix',
  revert: 'fix',
  build: 'internal',
  chore: 'internal',
  ci: 'internal',
  docs: 'internal',
  refactor: 'internal',
  style: 'internal',
  test: 'internal',
  tests: 'internal',
}

const TYPED_RE = /^([a-z]+)(?:\(([^)]*)\))?(!)?:\s/i

/** What a commit says about compatibility, by the Conventional Commits convention. */
export function classifyCommit(subject: string, body = ''): CommitKind {
  const [, type, scope, bang] = TYPED_RE.exec(subject) ?? []
  if (bang || /^BREAKING[ -]CHANGE:/m.test(body)) return 'breaking'
  if (!type) return 'untyped'
  if (/^deps/i.test(scope ?? '')) return 'deps'
  return COMMIT_TYPES[type.toLowerCase()] ?? 'untyped'
}

/** `1.2.3` → `1.2.4`; null for anything else, pre-releases included. */
export function nextPatch(version: string): string | null {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version)
  return match ? `${match[1]}.${match[2]}.${Number(match[3]) + 1}` : null
}

/** A line that has the version, as it was after the last release. */
export interface VersionLine {
  file: string
  line: string
}

export interface VersionPlan {
  lines: VersionLine[]
  /** Lock files the package managers write again */
  locks: string[]
  /** Changelogs the last release wrote to */
  changelogs: string[]
  /** What else the last release changed: nothing a version bump can repeat */
  other: string[]
}

const LOCK_RE = /(^|\/)(uv\.lock|Cargo\.lock|bun\.lock|package-lock\.json|pnpm-lock\.yaml)$/
const CHANGELOG_RE = /(^|\/)(CHANGELOG|CHANGES|HISTORY)(\.[a-z]+)?$/i

const escapeRe = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * Reads from the commit of the last release (`git show --unified=0`) where a repo keeps its version.
 * Repos differ in this (one manifest, several crates, an npm package in a folder), and the next release
 * has to change the same lines.
 */
export function readVersionPlan(diff: string, version: string): VersionPlan {
  const plan: VersionPlan = { lines: [], locks: [], changelogs: [], other: [] }
  for (const part of diff.split(/^diff --git /m).slice(1)) {
    const file = /^\+\+\+ b\/(.*)$/m.exec(part)?.[1] ?? /^a\/(.*?) b\//.exec(part)?.[1] ?? '?'
    if (LOCK_RE.test(file)) {
      plan.locks.push(file)
      continue
    }
    if (CHANGELOG_RE.test(file)) {
      plan.changelogs.push(file)
      continue
    }
    const hunks = part.split(/^@@ .*$/m).slice(1)
    const lines = hunks.flatMap((hunk) => {
      const pick = (sign: string) =>
        hunk
          .split('\n')
          .filter((line) => line.startsWith(sign))
          .map((line) => line.slice(1))
      const [removed, added] = [pick('-'), pick('+')]
      return added.map((line, i) => {
        // The same line with another version in its place
        const before = new RegExp(`^${line.split(version).map(escapeRe).join('\\d+\\.\\d+\\.\\d+[\\w.+-]*')}$`)
        const isBump = line.includes(version) && removed.length === added.length && before.test(removed[i]!)
        return isBump ? line : null
      })
    })
    if (lines.length === 0 || lines.includes(null)) plan.other.push(file)
    else for (const line of lines) plan.lines.push({ file, line: line! })
  }
  return plan
}

/** The file with the version changed in the given lines; null if one of them is not in it. */
export function replaceVersion(text: string, lines: string[], from: string, to: string): string | null {
  const wanted = [...lines]
  const result = text.split('\n').map((line) => {
    const at = wanted.indexOf(line.replace(/\r$/, ''))
    if (at < 0) return line
    wanted.splice(at, 1)
    return line.replaceAll(from, to)
  })
  return wanted.length === 0 ? result.join('\n') : null
}

// ── Release info ─────────────────────────────────────────────────────────────

/** What starts the workflows that publish: a pushed tag, a GitHub release, or both. */
export interface ReleaseRoute {
  tag: string[]
  release: string[]
}

type WorkflowTriggers = { push?: { tags?: unknown; branches?: unknown } | null; release?: unknown } | null

/** Which of the repo's workflows a release starts; null if none does. */
export function findReleaseRoute(workflows: Array<{ file: string; on: unknown; text: string }>): ReleaseRoute | null {
  const route: ReleaseRoute = { tag: [], release: [] }
  for (const { file, on, text } of workflows) {
    const names = typeof on === 'string' ? [on] : Array.isArray(on) ? on : Object.keys((on ?? {}) as object)
    const triggers = (typeof on === 'object' && !Array.isArray(on) ? on : null) as WorkflowTriggers
    if (names.includes('release')) route.release.push(file)
    if (!names.includes('push')) continue
    const push = triggers?.push
    // `on: push` without filters runs for tags as well; jobs pick them out with `if:`
    const isForAll = !push?.tags && !push?.branches && /refs\/tags|ref_type/.test(text)
    if (push?.tags || isForAll) route.tag.push(file)
  }
  return route.tag.length + route.release.length > 0 ? route : null
}

export interface BumpNote {
  /** `block`: no release; `confirm`: a release needs a tick; `warn` and `info` are only shown */
  level: 'block' | 'confirm' | 'warn' | 'info'
  text: string
}

/** What a bump of a repo starts from: the state of its default branch on the remote. */
export interface RepoBumpInfo {
  repoKey: string
  branch: string
  head: string
  /** When the remote was last asked */
  fetchedAt: string | null
  lastTag: string | null
  version: string | null
  nextVersion: string | null
  /** Since the last tag, without merges; the newest first */
  commits: BumpCommit[]
  route: ReleaseRoute | null
  /** Whether git has the ecosystem's lock file. Without it, an update within the ranges leaves nothing to commit */
  lockTracked: { pypi: boolean; crates: boolean; npm: boolean; blood: boolean }
  /** Runs before a commit: git hooks and the command of `.repodeck.toml` */
  checks: string[]
  notes: BumpNote[]
}

/**
 * An outdated dependency of the remote's default branch. Without a lock file in git, `locked` is the
 * lowest version the manifest allows, and only own packages and blocked versions are listed.
 */
export interface BumpCandidate extends OutdatedDepEntry {
  isLocked: boolean
}

export interface RepoBumpState extends RepoBumpInfo {
  candidates: BumpCandidate[]
  unchecked: UncheckedDepEntry[]
}

/** How a dependency can be updated, the usual way first; none if only by hand. */
export function bumpModes(dep: BumpCandidate): Array<BumpDep['mode']> {
  if (dep.ecosystem === 'blood') return dep.constrained ? [] : ['lock']
  if (dep.constrained || !dep.isLocked) return ['raise']
  // A Python package without a version in the manifest has no minimum to raise
  if (dep.ecosystem === 'pypi' && !/^\s*[<>=!~]/.test(dep.spec)) return ['lock']
  return ['lock', 'raise']
}

/** Whether a dependency is ticked at first: what the manifest allows and what is no major step. */
export function isPreselected(dep: BumpCandidate): boolean {
  return bumpModes(dep).length > 0 && !dep.constrained && dep.severity !== 'major'
}

export function toBumpDep(dep: BumpCandidate, mode: BumpDep['mode']): BumpDep {
  const { ecosystem, name, group, depGroupName, locked, latest, severity } = dep
  return { ecosystem, name, group, depGroupName, mode, from: locked, to: latest, isMajor: severity === 'major' }
}

export type RepoBumpResult = { ok: true; info: RepoBumpState } | { ok: false; repoKey: string; error: string }

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

/** What the unreleased commits mean for a patch release. */
export function commitNotes(commits: BumpCommit[]): BumpNote[] {
  const count = (kind: CommitKind) => commits.filter((c) => c.kind === kind).length
  const notes: BumpNote[] = []
  const [breaking, feat, untyped] = [count('breaking'), count('feat'), count('untyped')]
  if (breaking)
    notes.push({ level: 'confirm', text: `${plural(breaking, 'breaking change')} would ship in a patch release` })
  if (feat) notes.push({ level: 'warn', text: `${plural(feat, 'feature')} would ship in a patch release` })
  if (untyped)
    notes.push({ level: 'warn', text: `${plural(untyped, 'unreleased commit')} without a type (fix, feat, ...)` })
  return notes
}

// ── Jobs ─────────────────────────────────────────────────────────────────────

/** `lock`: to the newest version the manifest allows; `raise`: the manifest asks for the new version. */
export const bumpDepSchema = z.object({
  ecosystem: z.enum(['pypi', 'crates', 'npm', 'blood']),
  name: z.string().min(1),
  mode: z.enum(['lock', 'raise']),
  from: z.string(),
  to: z.string(),
  group: z.enum(['runtime', 'dev', 'optional', 'peer', 'build']),
  depGroupName: z.string().optional(),
  isMajor: z.boolean(),
})
export type BumpDep = z.infer<typeof bumpDepSchema>

export const bumpItemSchema = z.object({
  repoKey: z.string().min(1),
  deps: z.array(bumpDepSchema).min(1),
  /** The commit the user saw as the newest one; a release stops when others came after it */
  seenHead: z.string().regex(/^[0-9a-f]{40}$/),
  /** The user ticked that a patch release may have breaking changes */
  isConfirmed: z.boolean(),
})
export type BumpItem = z.infer<typeof bumpItemSchema>

const bumpStepSchema = z.object({
  id: z.enum(BUMP_STEPS),
  status: z.enum(['pending', 'running', 'done', 'failed']),
  startedAt: z.string().nullable(),
  endedAt: z.string().nullable(),
  /** One line about the result */
  summary: z.string(),
  output: z.string(),
})
export type BumpStep = z.infer<typeof bumpStepSchema>

const bumpPackageSchema = z.object({ ecosystem: z.enum(['pypi', 'crates', 'npm']), name: z.string() })

export const bumpJobSchema = z.object({
  id: z.string().min(1),
  ...bumpItemSchema.shape,
  target: z.enum(BUMP_TARGETS),
  /** `reached`: at its target, can go on; `unchanged`: the update left nothing to commit */
  status: z.enum(['waiting', 'running', 'reached', 'released', 'unchanged', 'failed']),
  steps: z.array(bumpStepSchema),
  /** Repos of the same batch it depends on: their releases come first */
  waitFor: z.array(z.string()),
  /** What came out of that waiting: the update takes these versions */
  released: z.array(z.object({ version: z.string(), packages: z.array(bumpPackageSchema) })),
  localPath: z.string(),
  worktree: z.string(),
  branch: z.string(),
  /** The commit the bump is at */
  head: z.string().nullable(),
  /** Its own commits: the update, then the version */
  commits: z.array(z.string()),
  fromVersion: z.string().nullable(),
  version: z.string().nullable(),
  /** Packages of the release, to update dependents of the same batch */
  packages: z.array(bumpPackageSchema),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** The process that runs it */
  pid: z.number(),
})
export type BumpJob = z.infer<typeof bumpJobSchema>

export interface BumpDiff {
  /** `git diff --stat` */
  stat: string
  /** Without lock files */
  patch: string
}

export const isActive = (job: BumpJob): boolean => job.status === 'waiting' || job.status === 'running'

/** What a job can still be continued to. */
export function openTargets(job: BumpJob): BumpTarget[] {
  if (isActive(job) || job.status === 'released' || job.status === 'unchanged') return []
  const next = job.steps.find((step) => step.status !== 'done')
  if (!next) return BUMP_TARGETS.slice(BUMP_TARGETS.indexOf(job.target) + 1)
  return BUMP_TARGETS.filter((target) => stepsUpTo(target).includes(next.id))
}

export function commitMessage(deps: BumpDep[]): string {
  const line = (dep: BumpDep) => `${dep.name} ${dep.from} -> ${dep.to}`
  if (deps.length === 1) return `chore(deps): update ${deps[0]!.name} to ${deps[0]!.to}`
  return `chore(deps): update ${deps.length} dependencies\n\n${deps.map((dep) => `- ${line(dep)}`).join('\n')}`
}

/** A Python library's lock file is not part of the package people install. */
export function isLockOnlyRelease(deps: BumpDep[]): boolean {
  return deps.length > 0 && deps.every((dep) => dep.mode === 'lock' && dep.ecosystem !== 'crates')
}
