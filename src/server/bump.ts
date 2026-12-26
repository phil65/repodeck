import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { parse as parseToml } from 'smol-toml'
import {
  BUMP_STEPS,
  bumpJobSchema,
  commitMessage,
  isActive,
  openTargets,
  replaceVersion,
  stepsUpTo,
  type BumpDep,
  type BumpDiff,
  type BumpItem,
  type BumpJob,
  type BumpStep,
  type BumpStepId,
  type BumpTarget,
} from '../lib/bump'
import {
  ALL_FILES_CHECK,
  assertBumpAllowed,
  defaultBranch,
  fetchRepo,
  git,
  gitOrNull,
  readBumpInfo,
  readLastRelease,
  releaseOrder,
} from './bump-info'
import { getAllowedHostOwners } from './accounts'
import { onCommandEnd, outputTail } from './command-output'
import { getCacheDir } from './config'
import { minimumOf, raisePythonMinimum, readDirectDeps, updateDepsIn } from './deps'
import { getGithubToken } from './github'
import { readValidatedListStore, updateValidatedListStore } from './json-store'
import { worktreeRootsFor } from './local-activity'
import { readRepoManifest } from './watchers'
import { scanWorkspace } from './workspace'
import { getEnabledWorkspaceRoots, resolveRepoLocalPath } from './workspaces'

/**
 * Bumps dependencies in a worktree at the remote's default branch, and takes them as far as asked: a
 * commit, a push, a patch release. Every step checks what it did before the next one starts, and a job
 * that stopped goes on from the step it stopped at. The owner's checkout is only fast-forwarded.
 */

const MAX_OUTPUT = 12_000
const MAX_PATCH = 200_000
const MINUTE = 60_000
/** Installs and test suites of several repos at a time need a lot of memory */
const MAX_PARALLEL = 3
/** How often GitHub and the registries are asked, and how long workflows have to appear; tests change it */
export const bumpTiming = { pollMs: 15_000, settleMs: 30_000 }

interface Running {
  job: BumpJob
  abort: AbortController
  /** Resolves when it stopped, whatever the result */
  finished: Promise<void>
}

interface State {
  running: Map<string, Running>
  /** Jobs that are in the store as active, but not in `running` yet */
  starting: Set<string>
  busy: number
}

const state = ((globalThis as { __repodeckBumps?: State }).__repodeckBumps ??= {
  running: new Map(),
  starting: new Set(),
  busy: 0,
})

/** Ends a job without an error: the update changed no file git has. */
class NothingToCommit extends Error {}

const now = () => new Date().toISOString()
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err))
const short = (oid: string) => oid.slice(0, 9)

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(new Error('stopped'))
    }
    if (signal.aborted) return onAbort()
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

// ── Store ────────────────────────────────────────────────────────────────────

const storePath = () => path.join(getCacheDir(), 'bump-jobs.json')

/** Always a new time, since it tells whether somebody else changed the job. */
function nextUpdate({ updatedAt }: BumpJob): string {
  const time = now()
  return time > updatedAt ? time : new Date(Date.parse(updatedAt) + 1).toISOString()
}

async function save(job: BumpJob): Promise<void> {
  job.updatedAt = nextUpdate(job)
  await updateValidatedListStore(storePath(), 'jobs', bumpJobSchema, (jobs) => ({
    next: [...jobs.filter((j) => j.id !== job.id), structuredClone(job)],
    result: null,
  }))
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** A job whose process is gone stopped at the step it was in. */
function withoutDeadProcess(job: BumpJob): BumpJob {
  const isAlive = job.pid === process.pid ? state.starting.has(job.id) : isProcessAlive(job.pid)
  if (!isActive(job) || isAlive) return job
  const steps = job.steps.map((step): BumpStep =>
    step.status === 'running' ? { ...step, status: 'failed', summary: 'RepoDeck was stopped here' } : step,
  )
  return { ...job, status: 'failed', steps }
}

/** A stored job as it is now. */
function currentJob(stored: BumpJob): BumpJob {
  // Another process can have gone on with a job that ended here
  const own = state.running.get(stored.id)?.job
  return own && own.updatedAt >= stored.updatedAt ? own : withoutDeadProcess(stored)
}

export async function listBumpJobs(): Promise<BumpJob[]> {
  assertBumpAllowed()
  const { items } = await readValidatedListStore(storePath(), 'jobs', bumpJobSchema)
  return items.map(currentJob).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}

/**
 * Takes a stopped job, so that a second click, another tab or an agent can't work in the same
 * worktree. The caller has to remove it from `state.starting` when it is done.
 */
async function claim(before: BumpJob, changes: Partial<BumpJob>): Promise<BumpJob> {
  const job = structuredClone({ ...before, ...changes })
  Object.assign(job, { status: 'waiting', pid: process.pid, updatedAt: nextUpdate(before) })
  const isMine = await updateValidatedListStore(storePath(), 'jobs', bumpJobSchema, (jobs) => {
    const isUnchanged = jobs.some((j) => j.id === job.id && j.updatedAt === before.updatedAt)
    if (isUnchanged) state.starting.add(job.id)
    return {
      next: jobs.map((j) => (isUnchanged && j.id === job.id ? structuredClone(job) : j)),
      result: isUnchanged,
      skipWrite: !isUnchanged,
    }
  })
  if (!isMine) throw new Error('This bump was changed in the meantime: look again')
  return job
}

async function findJob(id: string): Promise<BumpJob> {
  const job = (await listBumpJobs()).find((j) => j.id === id)
  if (!job) throw new Error('This bump is not there any more')
  return structuredClone(job)
}

// ── Commands ─────────────────────────────────────────────────────────────────

interface StepContext {
  job: BumpJob
  signal: AbortSignal
  log: (text: string) => void
}

/** Runs a command in the job's worktree with its output in the step; throws if it fails. */
async function run(ctx: StepContext, command: string[], timeoutMs: number, cwd = ctx.job.worktree): Promise<void> {
  ctx.signal.throwIfAborted()
  const [bin, ...args] = command as [string, ...string[]]
  ctx.log(`$ ${command.map((arg) => (/^[\w@%+=:,./<>-]+$/.test(arg) ? arg : JSON.stringify(arg))).join(' ')}\n`)
  // The environment RepoDeck runs in is not the one of the repo
  const { VIRTUAL_ENV: _, ...env } = process.env
  const child = spawn(bin, args, {
    cwd,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...env, GIT_TERMINAL_PROMPT: '0', NO_COLOR: '1' },
  })
  const kill = (signal: NodeJS.Signals) => {
    if (!child.pid) return
    try {
      process.kill(-child.pid, signal)
    } catch {
      // It has ended
    }
  }
  let why = ''
  const stop = (reason: string) => {
    why ||= reason
    kill('SIGTERM')
    setTimeout(() => kill('SIGKILL'), 3000).unref()
  }
  const onAbort = () => stop('stopped')
  ctx.signal.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => stop(`took longer than ${timeoutMs / MINUTE} min`), timeoutMs)
  child.stdout?.on('data', (chunk: Buffer) => ctx.log(chunk.toString('utf8')))
  child.stderr?.on('data', (chunk: Buffer) => ctx.log(chunk.toString('utf8')))
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.on('error', reject)
      onCommandEnd(child, resolve)
    })
    if (why) throw new Error(`${bin}: ${why}`)
    if (code !== 0) throw new Error(`${bin} ${args[0] ?? ''} failed (exit ${code ?? 'by signal'})`)
  } finally {
    clearTimeout(timer)
    ctx.signal.removeEventListener('abort', onAbort)
  }
}

const isAncestor = async (cwd: string, ancestor: string, of: string) =>
  (await gitOrNull(cwd, ['merge-base', '--is-ancestor', ancestor, of])) !== null

/** The commit a branch or tag of the remote is at. */
async function remoteRef(cwd: string, ref: string): Promise<string | null> {
  // The second one is the commit of an annotated or signed tag
  const out = await git(cwd, ['ls-remote', 'origin', ref, `${ref}^{}`], 30_000)
  return out.split('\n').at(-1)!.split('\t')[0] || null
}

/** Installs what the hooks and the check need. */
async function install(ctx: StepContext): Promise<void> {
  const dir = ctx.job.worktree
  const has = (file: string) =>
    fs.access(path.join(dir, file)).then(
      () => true,
      () => false,
    )
  if (await has('pyproject.toml')) {
    const data = parseToml(await fs.readFile(path.join(dir, 'pyproject.toml'), 'utf8')) as {
      project?: { 'optional-dependencies'?: Record<string, unknown> }
      tool?: { uv?: { conflicts?: unknown } }
    }
    // Extras that exclude each other can't be installed together
    const extras = !data.tool?.uv?.conflicts
      ? ['--all-extras']
      : data.project?.['optional-dependencies']?.all
        ? ['--extra', 'all']
        : []
    await run(ctx, ['uv', 'sync', ...extras], 15 * MINUTE)
  }
  if (await has('package.json')) {
    if (await has('package-lock.json')) await run(ctx, ['npm', 'ci'], 15 * MINUTE)
    else if (await has('pnpm-lock.yaml')) await run(ctx, ['pnpm', 'install', '--frozen-lockfile'], 15 * MINUTE)
    else await run(ctx, ['bun', 'install'], 15 * MINUTE)
  }
}

/** The installed hook says which of the two tools it belongs to. */
async function hookTool(job: BumpJob): Promise<string> {
  const file = await git(job.worktree, ['rev-parse', '--path-format=absolute', '--git-path', 'hooks/pre-commit'])
  return /\bprek\b/.test(await fs.readFile(file, 'utf8')) ? 'prek' : 'pre-commit'
}

/** Runs a command that runs hooks on the tracked files. Hooks that correct files make the first try fail. */
async function runWithHooks(ctx: StepContext, command: string[]): Promise<void> {
  const { job } = ctx
  const attempt = async () => {
    await git(job.worktree, ['add', '-u'])
    await run(ctx, command, 30 * MINUTE)
  }
  try {
    await attempt()
  } catch (err) {
    const corrected = await gitOrNull(job.worktree, ['diff', '--name-only'])
    if (ctx.signal.aborted || !corrected) throw err
    ctx.log(`\nThe hooks changed ${corrected.split('\n').join(', ')}: trying again with that.\n`)
    await attempt()
  }
}

/** Commits the tracked files that changed. */
async function commit(ctx: StepContext, message: string): Promise<void> {
  const { job } = ctx
  await runWithHooks(ctx, ['git', 'commit', '-m', message])
  const [head, subject] = (await git(job.worktree, ['log', '-1', '--format=%H%x1f%s'])).split('\x1f')
  if (subject !== message.split('\n')[0]) throw new Error(`the last commit is "${subject}", not the new one`)
  job.head = head!
  job.commits.push(head!)
  await save(job)
}

/** Pushes the worktree's commits and makes sure that they arrived. */
async function push(ctx: StepContext, onMoved: 'rebase' | 'fail'): Promise<string> {
  const { job } = ctx
  const dir = job.worktree
  await fetchRepo(dir)
  const upstream = `refs/remotes/origin/${job.branch}`
  if (await isAncestor(dir, job.head!, upstream)) {
    return `${short(job.head!)} is on ${job.branch}; ${await fastForward(job)}`
  }
  if (!(await isAncestor(dir, upstream, 'HEAD'))) {
    if (onMoved === 'fail') throw new Error(`${job.branch} has new commits: look at them and go on`)
    ctx.log(`${job.branch} has new commits: moving the update on top of them\n`)
    try {
      await run(ctx, ['git', 'rebase', upstream], 2 * MINUTE)
    } catch (err) {
      await gitOrNull(dir, ['rebase', '--abort'])
      throw err
    }
  }
  const own = (await git(dir, ['rev-list', `${upstream}..HEAD`])).split('\n').filter(Boolean)
  // The rebase drops a commit whose changes are there already, and HEAD is somebody else's
  if (own.length === 0) throw new NothingToCommit(`${job.branch} has the same update already`)
  if (own.length > 1) throw new Error(`${own.length} commits to push instead of one: look at ${dir}`)
  if (own[0] !== job.head) {
    job.head = own[0]!
    job.commits = [...job.commits.slice(0, -1), job.head]
    await save(job)
  }
  await run(ctx, ['git', 'push', 'origin', `${job.head}:refs/heads/${job.branch}`], 20 * MINUTE)
  await fetchRepo(dir)
  if (!(await isAncestor(dir, job.head, upstream))) throw new Error(`${job.head} did not arrive on ${job.branch}`)
  return `${short(job.head)} on ${job.branch}; ${await fastForward(job)}`
}

/** Brings the owner's local branch up. Git refuses if that would touch uncommitted changes. */
async function fastForward({ localPath, branch }: BumpJob): Promise<string> {
  try {
    const current = await gitOrNull(localPath, ['symbolic-ref', '--short', '-q', 'HEAD'])
    if (current === branch) {
      await git(localPath, ['fetch', '-q', 'origin'], MINUTE)
      await git(localPath, ['merge', '--ff-only', '-q', `refs/remotes/origin/${branch}`], MINUTE)
    } else {
      await git(localPath, ['fetch', '-q', 'origin', `${branch}:${branch}`], MINUTE)
    }
    return `local ${branch} is up to date`
  } catch (err) {
    return `local ${branch} was not updated (${errorText(err).split('\n')[0]})`
  }
}

// ── GitHub and registries ────────────────────────────────────────────────────

interface WorkflowRun {
  name: string
  path: string
  event: string
  status: string
  conclusion: string | null
  head_branch: string | null
  html_url: string
}

async function githubRepo(job: BumpJob): Promise<string> {
  const url = await git(job.localPath, ['remote', 'get-url', 'origin'])
  const name = /github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(url)?.[1]
  if (!name) throw new Error('releases need a repo on GitHub')
  return name
}

async function github(url: string, init?: { method: string; body: unknown }): Promise<Response> {
  return fetch(`https://api.github.com/repos/${url}`, {
    method: init?.method,
    body: init && JSON.stringify(init.body),
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${await getGithubToken()}`,
      'User-Agent': 'repodeck',
    },
    signal: AbortSignal.timeout(20_000),
  })
}

/** Asks again until there is an answer; single failed requests don't end an hour of waiting. */
async function poll<T>(
  ctx: StepContext,
  options: { everyMs: number; forMs: number; what: string },
  ask: () => Promise<T | null>,
): Promise<T> {
  const deadline = Date.now() + options.forMs
  let failures = 0
  while (true) {
    ctx.signal.throwIfAborted()
    try {
      const answer = await ask()
      if (answer !== null) return answer
      failures = 0
    } catch (err) {
      if (err instanceof FinalError || ++failures >= 5) throw err
      ctx.log(`${errorText(err)}: asking again\n`)
    }
    if (Date.now() > deadline) throw new Error(`${options.what}: no result after ${options.forMs / MINUTE} min`)
    await sleep(options.everyMs, ctx.signal)
  }
}

/** Asking again can't change it */
class FinalError extends Error {}

const PASSED = ['success', 'neutral', 'skipped']

/** Waits until the workflow runs of a commit have ended, and throws if one failed. */
async function waitForRuns(
  ctx: StepContext,
  options: { sha: string; isMine: (run: WorkflowRun) => boolean; files: string[] },
): Promise<string> {
  const repo = await githubRepo(ctx.job)
  const startedAt = Date.now()
  let last = ''
  const runs = await poll(ctx, { everyMs: bumpTiming.pollMs, forMs: 90 * MINUTE, what: 'CI' }, async () => {
    const res = await github(`${repo}/actions/runs?head_sha=${options.sha}&per_page=100`)
    if (!res.ok) throw new Error(`GitHub answers HTTP ${res.status}`)
    const mine = ((await res.json()) as { workflow_runs: WorkflowRun[] }).workflow_runs.filter(options.isMine)
    const view = mine.map((r) => `${r.name}: ${r.conclusion ?? r.status}`).join(', ')
    if (view !== last) ctx.log(`${view || 'no runs yet'}\n`)
    last = view
    const failed = mine.find((r) => r.status === 'completed' && !PASSED.includes(r.conclusion ?? ''))
    if (failed) throw new FinalError(`${failed.name}: ${failed.conclusion} (${failed.html_url})`)
    const missing = options.files.filter((file) => !mine.some((r) => r.path.includes(`/${file}`)))
    if (mine.length === 0 || missing.length > 0) {
      if (Date.now() - startedAt < 5 * MINUTE) return null
      throw new FinalError(`GitHub started no run of ${missing.join(', ') || 'any workflow'}`)
    }
    // Several workflows of one push don't appear at the same moment
    const isSettled = Date.now() - startedAt >= bumpTiming.settleMs
    return isSettled && mine.every((r) => r.status === 'completed') ? mine : null
  })
  return runs.map((r) => `${r.name} ✓`).join(', ')
}

type RegistryPackage = BumpJob['packages'][number]

async function isPublished({ ecosystem, name }: RegistryPackage, version: string): Promise<boolean> {
  const url = {
    pypi: `https://pypi.org/pypi/${encodeURIComponent(name)}/${version}/json`,
    crates: `https://crates.io/api/v1/crates/${encodeURIComponent(name)}/${version}`,
    npm: `https://registry.npmjs.org/${encodeURIComponent(name)}/${version}`,
  }[ecosystem]
  const res = await fetch(url, { headers: { 'User-Agent': 'repodeck' }, signal: AbortSignal.timeout(10_000) })
  if (res.status === 404) return false
  if (!res.ok) throw new Error(`${ecosystem}: HTTP ${res.status}`)
  return true
}

/** The packages of the repo a registry has in the version before: those must get the new one too. */
async function publishedPackages(ctx: StepContext, version: string): Promise<RegistryPackage[]> {
  const [roots, owners] = await Promise.all([getEnabledWorkspaceRoots(), getAllowedHostOwners()])
  const { repos } = await scanWorkspace(roots, owners.size > 0 ? owners : null)
  const provided = repos.find((r) => r.localPath === ctx.job.localPath)?.providedPackages ?? []
  const found: RegistryPackage[] = []
  for (const entry of provided) {
    const [ecosystem, name] = [entry.slice(0, entry.indexOf(':')), entry.slice(entry.indexOf(':') + 1)]
    if (ecosystem !== 'pypi' && ecosystem !== 'crates' && ecosystem !== 'npm') continue
    const pkg: RegistryPackage = { ecosystem, name }
    const isThere = await poll(ctx, { everyMs: 5000, forMs: MINUTE, what: name }, () => isPublished(pkg, version))
    if (isThere) found.push(pkg)
  }
  return found
}

// ── Steps ────────────────────────────────────────────────────────────────────

/** Creates the worktree at a commit, or brings the one the job has to it. */
async function ensureWorktree(job: BumpJob, at: string): Promise<void> {
  const exists = await fs.stat(job.worktree).catch(() => null)
  if (exists) {
    // Somebody else's work can be in it
    if (!job.head) throw new Error(`${job.worktree} exists already, and not from this bump: remove it first`)
    await git(job.worktree, ['checkout', '-q', '--force', '--detach', at])
    return
  }
  await fs.mkdir(path.dirname(job.worktree), { recursive: true })
  await git(job.localPath, ['worktree', 'prune'])
  await git(job.localPath, ['worktree', 'add', '--detach', job.worktree, at], 2 * MINUTE)
}

async function removeWorktree(job: BumpJob): Promise<void> {
  // Without a commit, the job never had one
  if (!job.head) return
  await gitOrNull(job.localPath, ['worktree', 'remove', '--force', job.worktree])
}

/** Adds the releases this job waited for to what it updates. */
async function addReleasedDeps(job: BumpJob): Promise<void> {
  if (job.released.length === 0) return
  const direct = await readDirectDeps(job.worktree)
  const { lockTracked } = await readBumpInfo(job.repoKey, job.worktree, 'HEAD')
  for (const { version, packages } of job.released) {
    for (const pkg of packages) {
      const dep = direct.find((d) => d.ecosystem === pkg.ecosystem && d.name.toLowerCase() === pkg.name.toLowerCase())
      if (!dep) continue
      const planned = job.deps.find((d) => d.ecosystem === dep.ecosystem && d.name === dep.name)
      if (planned) {
        planned.to = version
      } else {
        const { ecosystem, name, group, depGroupName } = dep
        const mode = lockTracked[ecosystem] ? 'lock' : 'raise'
        // Without a lock file and a version in the manifest, there is nothing to change
        if (mode === 'raise' && ecosystem === 'pypi' && !minimumOf(dep.spec)) continue
        const from = dep.locked ?? minimumOf(dep.spec) ?? dep.spec
        job.deps.push({ ecosystem, name, mode, from, to: version, group, depGroupName, isMajor: false })
      }
    }
  }
}

/** `uv add` would leave out all but one of the extras and groups that name the package. */
async function raiseInPyprojects(dir: string, dep: BumpDep): Promise<void> {
  const files = (await git(dir, ['ls-files', 'pyproject.toml', '**/pyproject.toml'])).split('\n').filter(Boolean)
  let isChanged = false
  for (const file of files) {
    const text = await fs.readFile(path.join(dir, file), 'utf8')
    const raised = raisePythonMinimum(text, dep.name, dep.to)
    if (raised === null) continue
    await fs.writeFile(path.join(dir, file), raised)
    isChanged = true
  }
  if (!isChanged) throw new Error(`no pyproject.toml asks for a version of ${dep.name}`)
}

const STEPS: Record<BumpStepId, (ctx: StepContext) => Promise<string>> = {
  async prepare(ctx) {
    const { job } = ctx
    await fetchRepo(job.localPath)
    await ensureWorktree(job, `refs/remotes/origin/${job.branch}`)
    job.head = await git(job.worktree, ['rev-parse', 'HEAD'])
    const { manifest } = await readRepoManifest(job.worktree)
    if (manifest?.bump?.setup) await run(ctx, ['bash', '-lc', manifest.bump.setup], 15 * MINUTE)
    return `worktree at ${short(job.head)}`
  },

  async update(ctx) {
    const { job } = ctx
    const dir = job.worktree
    // What a try before this one left
    await git(dir, ['reset', '-q', '--hard', 'HEAD'])
    await addReleasedDeps(job)

    for (const dep of job.deps) {
      ctx.signal.throwIfAborted()
      const isPythonRaise = dep.ecosystem === 'pypi' && dep.mode === 'raise'
      if (isPythonRaise) await raiseInPyprojects(dir, dep)
      const update = () =>
        updateDepsIn(dir, {
          repoKey: job.repoKey,
          ecosystem: dep.ecosystem,
          packageName: dep.name,
          // After the manifest was changed the lock file follows it
          mode: dep.mode === 'raise' && !isPythonRaise ? 'latest' : 'in-range',
          targetVersion: dep.to,
          group: dep.group,
          depGroupName: dep.depGroupName,
        })
      let result = await update()
      // A registry's index can be behind its website after a release
      for (let i = 0; i < 4 && !result.ok && job.released.length > 0; i++) {
        ctx.log(`${result.output}\nTrying again: the release may not be in the index yet\n`)
        await sleep(30_000, ctx.signal)
        result = await update()
      }
      ctx.log(`$ ${result.cmd}\n${result.output}\n`)
      if (!result.ok) throw new Error(`${dep.name} could not be updated`)
    }

    const after = await readDirectDeps(dir)
    const held: string[] = []
    const updated = job.deps.flatMap((dep): BumpDep[] => {
      const locked = after.find((d) => d.ecosystem === dep.ecosystem && d.name === dep.name)?.locked
      const to = (dep.ecosystem === 'blood' ? locked?.slice(0, 12) : dep.mode === 'lock' ? locked : null) ?? dep.to
      if (to === dep.from && dep.mode === 'lock') {
        held.push(dep.name)
        return []
      }
      return [{ ...dep, to }]
    })
    const changed = await git(dir, ['status', '--porcelain', '--untracked-files=no'])
    const heldBack = held.length > 0 ? `; held back by other packages: ${held.join(', ')}` : ''
    if (!changed) throw new NothingToCommit(`no file in git changed${heldBack}`)
    if (updated.length === 0) throw new NothingToCommit(`only other packages changed${heldBack}`)
    job.deps = updated
    return `${updated.length} updated, ${changed.split('\n').length} file(s) changed${heldBack}`
  },

  async commit(ctx) {
    const { job } = ctx
    if (!(await git(job.worktree, ['status', '--porcelain', '--untracked-files=no'])) && job.commits.length > 0) {
      return `${short(job.head!)} was committed before`
    }
    const { checks } = await readBumpInfo(job.repoKey, job.worktree, 'HEAD')
    const { manifest, error } = await readRepoManifest(job.worktree)
    // Its check may be missing because of the error
    if (error && (!manifest || /\bbump\b/.test(error))) throw new Error(`.repodeck.toml: ${error}`)
    if (checks.length > 0) await install(ctx)
    if (checks.includes(ALL_FILES_CHECK)) await runWithHooks(ctx, [await hookTool(job), 'run', '--all-files'])
    if (manifest?.bump?.check) await run(ctx, ['bash', '-lc', manifest.bump.check], 30 * MINUTE)
    await commit(ctx, commitMessage(job.deps))
    return `${short(job.head!)}${checks.length > 0 ? `, passed: ${checks.join(', ')}` : ', nothing checked it'}`
  },

  push: (ctx) => push(ctx, 'rebase'),

  ci: ({ job, ...ctx }) =>
    waitForRuns(
      { job, ...ctx },
      { sha: job.head!, isMine: (r) => r.event === 'push' && r.head_branch === job.branch, files: [] },
    ),

  async version(ctx) {
    const { job } = ctx
    const dir = job.worktree
    const subject = await git(dir, ['log', '-1', '--format=%s'])
    // Committed by a try whose push failed
    const isCommitted = job.version !== null && subject === `chore: bump version ${job.fromVersion} -> ${job.version}`
    if (!isCommitted) {
      // What a try before this one left
      await git(dir, ['reset', '-q', '--hard', 'HEAD'])
      await fetchRepo(dir)
      const remote = await git(dir, ['rev-parse', `refs/remotes/origin/${job.branch}`])
      if (remote !== job.head) throw new Error(`${job.branch} has new commits: look at them and go on`)
      const unseen = (await git(dir, ['log', '--no-merges', '--format=%H %s', `${job.seenHead}..HEAD`]))
        .split('\n')
        .filter((line) => line && !job.commits.includes(line.split(' ')[0]!))
      if (unseen.length > 0) {
        throw new Error(`${unseen.length} commit(s) came in since you looked: ${unseen[0]!.slice(41)}. Look and go on`)
      }

      const info = await readBumpInfo(job.repoKey, dir, 'HEAD')
      const blocked = info.notes.find((note) => note.level === 'block')
      if (blocked) throw new Error(blocked.text)
      const open = info.notes.find((note) => note.level === 'confirm')
      const major = job.deps.filter((dep) => dep.isMajor).map((dep) => dep.name)
      const reason = open?.text ?? (major.length > 0 ? `major update of ${major.join(', ')}` : null)
      if (reason && !job.isConfirmed) throw new Error(`${reason}: needs your confirmation`)

      job.fromVersion = info.version!
      job.version = info.nextVersion!
      const plan = await readLastRelease(dir, info.lastTag!)
      for (const file of new Set(plan.lines.map((l) => l.file))) {
        const lines = plan.lines.filter((l) => l.file === file).map((l) => l.line)
        const text = await fs.readFile(path.join(dir, file), 'utf8')
        const changed = replaceVersion(text, lines, job.fromVersion, job.version)
        if (changed === null) throw new Error(`${file} does not have the version where the last release had it`)
        await fs.writeFile(path.join(dir, file), changed)
        ctx.log(`${file}: ${job.version}\n`)
      }
      for (const lock of plan.locks) {
        const command = {
          'uv.lock': ['uv', 'lock'],
          'Cargo.lock': ['cargo', 'update', '--workspace'],
          'bun.lock': ['bun', 'install', '--lockfile-only'],
          'package-lock.json': ['npm', 'install', '--package-lock-only', '--ignore-scripts'],
          'pnpm-lock.yaml': ['pnpm', 'install', '--lockfile-only'],
        }[path.basename(lock)]
        if (command) await run(ctx, command, 5 * MINUTE, path.join(dir, path.dirname(lock)))
      }
      // The worktree can be a new one since the update was committed
      if (info.checks.length > 0) await install(ctx)
      await commit(ctx, `chore: bump version ${job.fromVersion} -> ${job.version}`)
    }
    return `${job.fromVersion} → ${job.version}, ${await push(ctx, 'fail')}`
  },

  async tag(ctx) {
    const { job } = ctx
    const dir = job.worktree
    const tag = `v${job.version}`
    const existing = await remoteRef(dir, `refs/tags/${tag}`)
    if (existing && existing !== job.head) throw new Error(`the tag ${tag} exists at ${short(existing)}`)
    if (!existing) {
      // The tag belongs on the version's commit, and only when the branch has it
      if ((await remoteRef(dir, `refs/heads/${job.branch}`)) !== job.head) {
        throw new Error(`${job.branch} moved on after the version was pushed: set the tag by hand`)
      }
      const local = await gitOrNull(dir, ['rev-parse', '--verify', '-q', `refs/tags/${tag}^{commit}`])
      if (local && local !== job.head) throw new Error(`your checkout has a tag ${tag} at another commit`)
      if (!local) await git(dir, ['-c', 'tag.gpgSign=false', 'tag', tag, job.head!])
      await run(ctx, ['git', 'push', 'origin', `refs/tags/${tag}`], 20 * MINUTE)
      if ((await remoteRef(dir, `refs/tags/${tag}`)) !== job.head) throw new Error(`the tag ${tag} did not arrive`)
    }

    const { route } = await readBumpInfo(job.repoKey, dir, 'HEAD')
    if (!route?.release.length) return tag
    const repo = await githubRepo(job)
    const known = await github(`${repo}/releases/tags/${tag}`)
    if (known.status === 404) {
      const body = { tag_name: tag, name: tag, generate_release_notes: true }
      const res = await github(`${repo}/releases`, { method: 'POST', body })
      if (!res.ok) throw new Error(`GitHub refused the release: HTTP ${res.status}`)
    } else if (!known.ok) {
      throw new Error(`GitHub answers HTTP ${known.status}`)
    }
    return `${tag} and its GitHub release`
  },

  async published(ctx) {
    const { job } = ctx
    const tag = `v${job.version}`
    const { route } = await readBumpInfo(job.repoKey, job.worktree, 'HEAD')
    const done = await waitForRuns(ctx, {
      sha: job.head!,
      isMine: (r) => r.head_branch === tag || r.event === 'release',
      files: [...(route?.tag ?? []), ...(route?.release ?? [])],
    })
    job.packages = await publishedPackages(ctx, job.fromVersion!)
    for (const pkg of job.packages) {
      await poll(
        ctx,
        { everyMs: bumpTiming.pollMs, forMs: 15 * MINUTE, what: `${pkg.name} ${job.version}` },
        async () => ((await isPublished(pkg, job.version!)) ? true : null),
      )
      ctx.log(`${pkg.ecosystem}: ${pkg.name} ${job.version}\n`)
    }
    const where = job.packages.map((p) => `${p.name} (${p.ecosystem})`).join(', ')
    return `${done}; ${where ? `published: ${where}` : 'no registry had the version before, so none was checked'}`
  },
}

// ── Running ──────────────────────────────────────────────────────────────────

async function runSteps(entry: Running): Promise<void> {
  const { job, abort } = entry
  // Tags and versions are made in the worktree, which is removed after the push
  if (job.steps.some((s) => s.id === 'push' && s.status === 'done')) await ensureWorktree(job, job.head!)
  for (const id of stepsUpTo(job.target)) {
    const step = job.steps.find((s) => s.id === id)!
    if (step.status === 'done') continue
    const output = outputTail(MAX_OUTPUT)
    Object.assign(step, { status: 'running', startedAt: now(), endedAt: null, summary: '', output: '' })
    await save(job)
    const log = (text: string) => {
      output.append(text)
      step.output = output.toString()
    }
    try {
      step.summary = await STEPS[id]({ job, signal: abort.signal, log })
      step.status = 'done'
    } catch (err) {
      step.status = err instanceof NothingToCommit ? 'done' : 'failed'
      step.summary = abort.signal.aborted ? 'stopped' : errorText(err)
      throw err
    } finally {
      step.endedAt = now()
    }
  }
}

const releaseOf = ({ status, version, packages }: BumpJob): BumpJob['released'] =>
  status === 'released' && version ? [{ version, packages }] : []

async function runJob(entry: Running): Promise<void> {
  const { job, abort } = entry
  let hasSlot = false
  try {
    const before = [...state.running.values()].filter((r) => r !== entry && job.waitFor.includes(r.job.repoKey))
    await Promise.race([
      Promise.all(before.map((r) => r.finished)),
      new Promise((_, reject) => abort.signal.addEventListener('abort', () => reject(new Error('stopped')))),
    ])
    const failed = before.find((r) => r.job.status === 'failed')
    if (failed) throw new Error(`waited for ${failed.job.repoKey}, which failed`)
    job.released.push(...before.flatMap((r) => releaseOf(r.job)))
    job.waitFor = []
    while (state.busy >= MAX_PARALLEL) await sleep(300, abort.signal)
    state.busy++
    hasSlot = true
    job.status = 'running'
    await runSteps(entry)
    job.status = job.target === 'release' ? 'released' : 'reached'
    if (job.target === 'push' || job.target === 'release') await removeWorktree(job)
  } catch (err) {
    if (err instanceof NothingToCommit) {
      job.status = 'unchanged'
      await removeWorktree(job)
    } else {
      job.status = 'failed'
      const step = job.steps.find((s) => s.status !== 'done')
      if (step && step.status !== 'failed') {
        Object.assign(step, { status: 'failed', summary: errorText(err), endedAt: now() })
      }
    }
  } finally {
    if (hasSlot) state.busy--
    await save(job).catch((err) => console.warn(`[repodeck:bump] ${job.repoKey}: ${errorText(err)}`))
  }
}

function launch(jobs: BumpJob[]): void {
  const entries = jobs.map((job): Running => ({ job, abort: new AbortController(), finished: Promise.resolve() }))
  // A job from before has its result in the store
  for (const [id, { job }] of state.running) if (!isActive(job)) state.running.delete(id)
  for (const entry of entries) state.running.set(entry.job.id, entry)
  // In their order: a job waits for the ones that are started before it
  for (const entry of entries) entry.finished = runJob(entry)
}

export async function startBumps(params: {
  items: BumpItem[]
  target: BumpTarget
}): Promise<{ started: string[]; errors: Array<{ repoKey: string; error: string }> }> {
  assertBumpAllowed()
  const { target } = params
  const order = await releaseOrder(params.items.map((item) => item.repoKey))
  const jobs: BumpJob[] = []
  const errors: Array<{ repoKey: string; error: string }> = []
  for (const [repoKey, waitFor] of order) {
    const item = params.items.find((i) => i.repoKey === repoKey)!
    try {
      if (item.deps.some((d) => d.ecosystem === 'blood' && d.mode === 'raise')) {
        throw new Error('Blood pins its compiler and Git tags exactly: change them by hand')
      }
      const localPath = await resolveRepoLocalPath(repoKey)
      if (!localPath) throw new Error('no local checkout')
      const [worktrees] = worktreeRootsFor([path.dirname(localPath)])
      jobs.push({
        ...item,
        id: crypto.randomUUID(),
        target,
        status: 'waiting',
        steps: BUMP_STEPS.map((id) => ({
          id,
          status: 'pending',
          startedAt: null,
          endedAt: null,
          summary: '',
          output: '',
        })),
        // Without a release there is no new version to wait for
        waitFor: target === 'release' ? waitFor : [],
        released: [],
        localPath,
        worktree: path.join(worktrees!, `${path.basename(localPath)}-bump`),
        branch: await defaultBranch(localPath),
        head: null,
        commits: [],
        fromVersion: null,
        version: null,
        packages: [],
        createdAt: now(),
        updatedAt: now(),
        pid: process.pid,
      })
    } catch (err) {
      errors.push({ repoKey, error: errorText(err) })
    }
  }

  const started = await updateValidatedListStore(storePath(), 'jobs', bumpJobSchema, (stored) => {
    const isOver = (job: BumpJob) => job.status === 'released' || job.status === 'unchanged' || isPushed(job)
    const current = stored.map(currentJob)
    const fresh = jobs.filter((job) => {
      const open = current.find((other) => other.repoKey === job.repoKey && !isOver(other))
      if (open) errors.push({ repoKey: job.repoKey, error: 'has an unfinished bump: go on with it or discard it' })
      return !open
    })
    for (const job of fresh) state.starting.add(job.id)
    const replaced = new Set(fresh.map((job) => job.repoKey))
    return { next: [...current.filter((job) => !replaced.has(job.repoKey)), ...fresh], result: fresh }
  })
  const startedKeys = new Set(started.map((job) => job.repoKey))
  for (const job of started) job.waitFor = job.waitFor.filter((key) => startedKeys.has(key))
  launch(started)
  for (const job of started) state.starting.delete(job.id)
  return { started: started.map((job) => job.id), errors }
}

/** Everything it was asked for is on the remote; a new bump can take its place. */
const isPushed = (job: BumpJob) => job.status === 'reached' && job.target === 'push'

/** Goes on from the step a job stopped at. */
export async function continueBump(params: {
  id: string
  target: BumpTarget
  seenHead: string
  isConfirmed: boolean
}): Promise<void> {
  const known = await listBumpJobs()
  const before = known.find((j) => j.id === params.id)
  if (!before) throw new Error('This bump is not there any more')
  if (!openTargets(before).includes(params.target)) throw new Error(`This bump can't go on to "${params.target}"`)
  // A library that failed at first can have been released since
  const released = known.filter((j) => before.waitFor.includes(j.repoKey)).flatMap(releaseOf)
  const job = await claim(before, {
    target: params.target,
    seenHead: params.seenHead,
    isConfirmed: params.isConfirmed,
    waitFor: [],
    released: [...before.released, ...released],
  })
  try {
    await prepareToGoOn(job, params.seenHead)
    await save(job)
    launch([job])
  } catch (err) {
    await save(before)
    throw err
  } finally {
    state.starting.delete(job.id)
  }
}

/** Brings the worktree of a pushed update to the commit its release is made from. */
async function prepareToGoOn(job: BumpJob, seenHead: string): Promise<void> {
  const step = (id: BumpStepId) => job.steps.find((s) => s.id === id)!
  if (step('push').status === 'done' && step('version').status !== 'done') {
    await ensureWorktree(job, job.head!)
    await fetchRepo(job.worktree)
    if (job.commits.length > 1 && !(await isAncestor(job.worktree, job.head!, `refs/remotes/origin/${job.branch}`))) {
      // The version's commit never arrived: it is made again
      job.commits.pop()
      Object.assign(job, { head: job.commits[0], version: null, fromVersion: null })
      await git(job.worktree, ['checkout', '-q', '--force', '--detach', job.head!])
    }
    if (job.commits.length === 1 && seenHead !== job.head) {
      // Others pushed since. The user has seen their commits, so the release is made from there
      if (!(await isAncestor(job.worktree, job.head!, seenHead))) {
        throw new Error(`the update is not in ${short(seenHead)}: reload and look again`)
      }
      await git(job.worktree, ['checkout', '-q', '--force', '--detach', seenHead])
      job.head = seenHead
      step('ci').status = 'pending'
    }
  }
}

export async function stopBump(id: string): Promise<void> {
  assertBumpAllowed()
  const entry = state.running.get(id)
  if (!entry || !isActive(entry.job)) throw new Error('This bump does not run in this process')
  entry.abort.abort()
  await entry.finished
}

/** Removes a job and its worktree, with commits that were not pushed. */
export async function discardBump(id: string): Promise<void> {
  if (isActive(await findJob(id))) await stopBump(id)
  const job = await claim(await findJob(id), {})
  try {
    await removeWorktree(job)
    state.running.delete(id)
    await updateValidatedListStore(storePath(), 'jobs', bumpJobSchema, (jobs) => ({
      next: jobs.filter((j) => j.id !== id),
      result: null,
    }))
  } finally {
    state.starting.delete(id)
  }
}

const LOCK_FILES = ['*.lock', '*package-lock.json', '*pnpm-lock.yaml'].map((glob) => `:(exclude,glob)**/${glob}`)

/** What the bump changes, or changed. */
export async function readBumpDiff(id: string): Promise<BumpDiff> {
  const job = await findJob(id)
  if (job.commits.length === 0) {
    if (!(await fs.stat(job.worktree).catch(() => null))) return { stat: '', patch: '' }
    return {
      stat: await git(job.worktree, ['diff', '--stat', 'HEAD']),
      patch: (await git(job.worktree, ['diff', '--no-ext-diff', 'HEAD', '--', '.', ...LOCK_FILES])).slice(0, MAX_PATCH),
    }
  }
  const show = (...args: string[]) => git(job.localPath, ['show', '--no-ext-diff', '--format=%h %s', ...args])
  const all = await Promise.all(
    job.commits.map(async (oid) => ({
      stat: await show('--stat', oid),
      patch: await show(oid, '--', '.', ...LOCK_FILES),
    })),
  )
  return {
    stat: all.map((d) => d.stat).join('\n\n'),
    patch: all
      .map((d) => d.patch)
      .join('\n\n')
      .slice(0, MAX_PATCH),
  }
}

/** For callers that want the result, not the progress. */
export async function waitForBump(id: string): Promise<BumpJob> {
  await state.running.get(id)?.finished
  return findJob(id)
}
