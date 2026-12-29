import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { parse as parseYaml, stringify } from 'yaml'
import { splitCommandLine } from '../lib/command-line'
import type { EvalAgentOptionsResult, EvalEditorData, EvalJobStatus, EvalServerTexts } from '../lib/eval-results-types'
import { evalExperimentSchema, evalOverridesSchema, evalTaskSchema } from '../lib/eval-schema'
import { probeStdioAcpConfigOptions } from './acp-stdio'
import { readMcpServer } from './evals/mcp-probe'
import { hashOf, readSharedAgents, readYaml, resolveCommand, resolveVariants } from './evals/plan'
import { readRepoFile } from './agent-setup'
import { experimentFiles } from './eval-results'
import { getStoredRunner, listRunnerSummaries } from './runners'
import { isServerMirrorMode, listLocalRepoPaths, resolveRepoLocalPath } from './workspaces'

/**
 * Writes experiments into `<repo>/evals/` and runs them. Files are named by repo and experiment id;
 * no path from the client is read or written.
 */

const EVALS_DIR = 'evals'

/**
 * Editing, running and judging belong to a local RepoDeck; a server (`REPODECK_MIRROR=1`) shows
 * synced results only. Checked here as well as in `functions/evals.ts`.
 */
function assertLocal(): void {
  if (isServerMirrorMode()) throw new Error('Evals run on a local RepoDeck only')
}

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

async function repoPath(repoKey: string): Promise<string> {
  const found = await resolveRepoLocalPath(repoKey)
  if (!found) throw new Error(`Repo "${repoKey}" is not in the workspace`)
  return found
}

/** Where a new experiment goes. */
function fileFor(experimentId: string): string {
  if (!ID.test(experimentId))
    throw new Error('The experiment id may have letters, digits, dots, dashes and underscores')
  return `${EVALS_DIR}/${experimentId}.yaml`
}

/** An existing experiment file of the repo, as the results page names it (`evals/<name>.yaml`). */
async function experimentPath(root: string, file: string): Promise<string> {
  if (!(await experimentFiles(root)).includes(file)) throw new Error(`"${file}" is no experiment file in evals/`)
  return path.join(root, file)
}

async function listTasks(root: string): Promise<EvalEditorData['tasks']> {
  const dirs = await fs.readdir(path.join(root, EVALS_DIR), { withFileTypes: true }).catch(() => [])
  const tasks = await Promise.all(
    dirs
      .filter((d) => d.isDirectory() && d.name !== 'results')
      .map(async (d) => {
        const text = await fs.readFile(path.join(root, EVALS_DIR, d.name, 'task.yaml'), 'utf8').catch(() => null)
        if (text === null) return null
        let parsed: ReturnType<typeof evalTaskSchema.safeParse> | null = null
        try {
          parsed = evalTaskSchema.safeParse(parseYaml(text))
        } catch {
          // YAML error, named below
        }
        return {
          id: parsed?.success ? parsed.data.task_id : d.name,
          dir: d.name,
          description: parsed?.success ? parsed.data.description : null,
          problem: parsed?.success ? null : 'task.yaml is not a valid task',
        }
      }),
  )
  return tasks.filter((t) => t !== null).sort((a, b) => a.dir.localeCompare(b.dir))
}

async function readPackages(root: string): Promise<{ packages: EvalEditorData['packages']; name: string | null }> {
  const text = (await readRepoFile(root, 'server.json'))?.text
  if (!text) return { packages: [], name: null }
  try {
    const data = JSON.parse(text) as {
      name?: unknown
      version?: unknown
      packages?: {
        registryType?: unknown
        identifier?: unknown
        version?: unknown
        runtimeHint?: unknown
        packageArguments?: { value?: unknown }[]
      }[]
    }
    const str = (v: unknown) => (typeof v === 'string' && v ? v : null)
    const packages = (Array.isArray(data.packages) ? data.packages : []).flatMap((p) => {
      const registryType = str(p.registryType)
      const identifier = str(p.identifier)
      if (!registryType || !identifier) return []
      return [
        {
          registryType,
          identifier,
          version: str(p.version) ?? str(data.version),
          runtimeHint: str(p.runtimeHint),
          args: (p.packageArguments ?? []).flatMap((a) => (typeof a.value === 'string' ? [a.value] : [])),
        },
      ]
    })
    const name = str(data.name)?.split('/').pop() ?? null
    return { packages, name }
  } catch {
    return { packages: [], name: null }
  }
}

/** Local repos an experiment can be made in: with an `evals/` folder or an MCP `server.json`. */
export async function listEvalRepos(): Promise<string[]> {
  assertLocal()
  const repos = await listLocalRepoPaths()
  const has = async (p: string) =>
    fs.stat(p).then(
      () => true,
      () => false,
    )
  const found = await Promise.all(
    repos.map(async (r) =>
      (await has(path.join(r.path, EVALS_DIR))) || (await has(path.join(r.path, 'server.json'))) ? r.repoKey : null,
    ),
  )
  return found.filter((k) => k !== null).sort()
}

export async function getEvalEditorData(repoKey: string, file: string | null): Promise<EvalEditorData> {
  assertLocal()
  const root = await repoPath(repoKey)
  const [tasks, { packages, name }, runners] = await Promise.all([
    listTasks(root),
    readPackages(root),
    listRunnerSummaries(),
  ])
  let experimentJson: string | null = null
  if (file) {
    const raw = parseYaml(await fs.readFile(await experimentPath(root, file), 'utf8')) as Record<string, unknown>
    // The form edits whole agents: those the file only names come from agents.yaml
    const shared = await readSharedAgents(path.join(root, EVALS_DIR))
    const variants = resolveVariants(raw.variants as Parameters<typeof resolveVariants>[0], shared)
    experimentJson = JSON.stringify({ ...raw, variants })
  }
  return {
    repoKey,
    tasks,
    packages,
    defaultServerName: (name ?? path.basename(root)).replace(/[^A-Za-z0-9_-]/g, '-'),
    runners: runners.flatMap((r) =>
      r.kind === 'acp' && r.transport === 'stdio' && r.enabled ? [{ id: r.id, label: r.label }] : [],
    ),
    experimentJson,
  }
}

/**
 * Saves an experiment as `evals/<id>.yaml`. An agent (of a variant or the judge) `{ type: "runner", runner: <id> }` becomes the
 * runner's command and arguments (not its environment, which can hold secrets). `previousFile` is
 * the file being edited (renamed when the id changed); another existing file is never overwritten.
 */
export async function saveEvalExperiment(
  repoKey: string,
  input: unknown,
  previousFile: string | null,
): Promise<{ file: string }> {
  assertLocal()
  const root = await repoPath(repoKey)
  const draft = structuredClone(input) as {
    experiment_id?: unknown
    variants?: { agent?: Record<string, unknown> }[]
    judge?: { agent?: Record<string, unknown> }
  }
  for (const variant of [...(draft.variants ?? []), ...(draft.judge ? [draft.judge] : [])]) {
    const agent = variant.agent
    if (agent?.type !== 'runner') continue
    const runner = await getStoredRunner(String(agent.runner))
    if (!runner || runner.kind !== 'acp' || !runner.command)
      throw new Error(`No stdio ACP runner "${String(agent.runner)}"`)
    const { type: _type, runner: _runner, ...rest } = agent
    variant.agent = { type: 'acp', command: runner.command, args: runner.args ?? [], ...rest }
  }
  const parsed = evalExperimentSchema.safeParse(draft)
  if (!parsed.success) {
    throw new Error(parsed.error.issues.map((i) => `${i.path.join('.') || '(top)'}: ${i.message}`).join('\n'))
  }
  const previous = previousFile ? await experimentPath(root, previousFile) : null
  const file =
    previousFile &&
    previous &&
    (await readYaml(previous, evalExperimentSchema).catch(() => null))?.experiment_id === parsed.data.experiment_id
      ? previousFile
      : fileFor(parsed.data.experiment_id)
  const target = path.join(root, file)
  if (
    target !== previous &&
    (await fs.stat(target).then(
      () => true,
      () => false,
    ))
  ) {
    throw new Error(`${file} exists already: choose another id`)
  }
  // All checks before the first write: a refused save leaves nothing behind
  const overrideFiles = parsed.data.servers.flatMap((s) =>
    s.overrides ? [overridesPath(root, s.overrides, false)] : [],
  )
  for (const task of parsed.data.tasks) {
    const dir = path.resolve(root, EVALS_DIR, task)
    if (path.dirname(dir) !== path.resolve(root, EVALS_DIR))
      throw new Error(`Task "${task}" must be a folder in evals/`)
  }
  await fs.mkdir(path.dirname(target), { recursive: true })
  // A new text variant starts with an empty overrides file: the texts editor fills it
  for (const file of overrideFiles) {
    if (
      !(await fs.stat(file).then(
        () => true,
        () => false,
      ))
    ) {
      await assertInside(root, path.dirname(file))
      await fs.mkdir(path.dirname(file), { recursive: true })
      await fs.writeFile(file, "# Texts that replace the server's own: see RepoDeck docs/evals.md\ntools: {}\n")
    }
  }
  // The input as given, without the defaults the schema fills in; an agent of agents.yaml stays a name
  const shared = new Map((await readSharedAgents(path.dirname(target))).map((s) => [s.variant_id, hashOf(s.agent)]))
  const variants = parsed.data.variants?.map((v, i) =>
    typeof v !== 'string' && shared.get(v.variant_id) === hashOf(v.agent) ? v.variant_id : draft.variants?.[i],
  )
  await fs.writeFile(target, stringify({ ...draft, variants }, { lineWidth: 0 }))
  if (previous && previous !== target) await fs.rm(previous, { force: true })
  return { file }
}

const TEXTS_DIR = 'texts'

/**
 * An overrides file the editor may write: a .yaml file in `evals/texts/`, so it can't overwrite a
 * task or an experiment. Others (written by hand) are read; with `forWriting` they are refused.
 */
function overridesPath(root: string, relative: string, forWriting = true): string {
  const evals = path.resolve(root, EVALS_DIR)
  const file = path.resolve(evals, relative)
  const texts = path.join(evals, TEXTS_DIR)
  if (!file.startsWith(`${evals}${path.sep}`) || !/\.ya?ml$/.test(file)) {
    throw new Error(`overrides must be a .yaml file inside evals/, not "${relative}"`)
  }
  if (forWriting && !file.startsWith(`${texts}${path.sep}`)) {
    throw new Error(`The editor writes overrides only in evals/${TEXTS_DIR}/; "${relative}" is edited by hand`)
  }
  return file
}

/** Refuses a folder that a symlink leads out of the repo. */
async function assertInside(root: string, dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true })
  const [realRoot, realDir] = await Promise.all([fs.realpath(root), fs.realpath(dir)])
  if (realDir !== realRoot && !realDir.startsWith(`${realRoot}${path.sep}`))
    throw new Error(`${dir} leads out of the repo`)
}

async function savedServer(repoKey: string, file: string, serverId: string) {
  const root = await repoPath(repoKey)
  const experiment = await readYaml(await experimentPath(root, file), evalExperimentSchema)
  const server = experiment.servers.find((s) => s.id === serverId)
  if (!server) throw new Error(`The saved experiment has no server "${serverId}": save it first`)
  return { root, server }
}

/**
 * The texts an agent reads of a server of a saved experiment: started without its overrides, as
 * the experiment's file says (never a command from the client).
 */
export async function getEvalServerTexts(repoKey: string, file: string, serverId: string): Promise<EvalServerTexts> {
  assertLocal()
  const { root, server } = await savedServer(repoKey, file, serverId)
  const plain = resolveCommand(server, path.join(root, EVALS_DIR))
  // Outside the repo, as in a run: in it, `npx formcad` would take the repo's own unbuilt package
  const read = await readMcpServer(plain, os.tmpdir())
  const overrides = server.overrides
    ? await readYaml(overridesPath(root, server.overrides, false), evalOverridesSchema, {}).catch(() => ({ tools: {} }))
    : { tools: {} }
  return {
    serverId,
    overridesFile: server.overrides ?? null,
    name: read.name ?? null,
    version: read.version ?? null,
    instructions: read.instructions ?? null,
    tools: read.tools.map((t) => {
      const props = (t.inputSchema?.properties ?? {}) as Record<string, { description?: unknown }>
      return {
        name: t.name,
        description: typeof t.description === 'string' ? t.description : null,
        params: Object.entries(props).map(([name, p]) => ({
          name,
          description: typeof p?.description === 'string' ? p.description : null,
        })),
      }
    }),
    overridesJson: JSON.stringify(overrides),
  }
}

/** Writes a server's overrides file (only texts that differ from the server's own belong in it). */
export async function saveEvalOverrides(
  repoKey: string,
  file: string,
  serverId: string,
  overrides: unknown,
): Promise<void> {
  assertLocal()
  const { root, server } = await savedServer(repoKey, file, serverId)
  if (!server.overrides) throw new Error(`Server "${serverId}" has no overrides file`)
  const parsed = evalOverridesSchema.safeParse(overrides)
  if (!parsed.success) throw new Error(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('\n'))
  const target = overridesPath(root, server.overrides)
  await assertInside(root, path.dirname(target))
  await fs.writeFile(target, stringify(overrides, { lineWidth: 0, blockQuote: 'literal' }))
}

// ---------------------------------------------------------------------------------------------
// Runs started from the UI: one runner process per experiment, in this server process.

interface Job {
  command: EvalJobCommand
  child: ChildProcess
  startedAt: string
  /** Set when the runner process ends */
  endedAt?: string | null
  exitCode: number | null
  output: string[]
  /** Every line so far, also those dropped from `output` */
  lines: number
}

/** On globalThis: a reloaded module (vite dev) still knows the jobs it started. */
const jobs: Map<string, Job> = ((globalThis as { __repodeckEvalJobs?: Map<string, Job> }).__repodeckEvalJobs ??=
  new Map())
const MAX_LINES = 200
const starting = new Set<string>()

const jobKey = (repoKey: string, file: string) => `${repoKey}::${file}`

/** What a job does: `eval run` (the agents) or `eval judge` (the judge). One job per experiment. */
export type EvalJobCommand = 'run' | 'judge'

/**
 * Runs `bun scripts/eval.ts <run|judge> <file>` for the experiment. In RepoDeck's process group:
 * Ctrl-C on RepoDeck stops it too, and the runner ends its agents itself.
 */
export async function startEvalJob(
  repoKey: string,
  file: string,
  command: EvalJobCommand = 'run',
): Promise<EvalJobStatus> {
  assertLocal()
  const key = jobKey(repoKey, file)
  const running = jobs.get(key)
  if (running && running.exitCode === null) throw new Error('This experiment is running already')
  // Taken before the first await: a second click can't start it twice
  if (starting.has(key)) throw new Error('This experiment is starting already')
  starting.add(key)
  let experiment: string
  try {
    experiment = await experimentPath(await repoPath(repoKey), file)
  } finally {
    starting.delete(key)
  }
  // The runner is TypeScript for Bun; `vite dev` itself may run under Node
  const runtime = process.versions.bun ? process.execPath : 'bun'
  const child = spawn(runtime, [path.join(process.cwd(), 'scripts', 'eval.ts'), command, experiment], {
    cwd: process.cwd(),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const job: Job = { command, child, startedAt: new Date().toISOString(), exitCode: null, output: [], lines: 0 }
  const take = (chunk: Buffer) => {
    const lines = chunk
      .toString()
      .split('\n')
      .filter((l) => l.trim())
    job.lines += lines.length
    job.output.push(...lines)
    if (job.output.length > MAX_LINES) job.output.splice(0, job.output.length - MAX_LINES)
  }
  child.stdout?.on('data', take)
  child.stderr?.on('data', take)
  child.on('error', (err) => {
    job.output.push(err.message)
    job.lines++
    job.exitCode = -1
    job.endedAt ??= new Date().toISOString()
  })
  child.on('close', (code) => {
    job.exitCode = code ?? -1
    job.endedAt ??= new Date().toISOString()
  })
  jobs.set(key, job)
  return statusOf(job)
}

function statusOf(job: Job | undefined): EvalJobStatus {
  if (!job) return { command: null, running: false, startedAt: null, exitCode: null, output: [], lines: 0 }
  return {
    command: job.command,
    running: job.exitCode === null,
    startedAt: job.startedAt,
    exitCode: job.exitCode,
    output: job.output.slice(-40),
    lines: job.lines,
  }
}

/** Every job this server process started: times and exit codes only, no output. */
export function listEvalJobs(): Array<{
  repoKey: string
  file: string
  startedAt: string
  endedAt: string | null
  exitCode: number | null
}> {
  return [...jobs.entries()].map(([key, job]) => {
    const sep = key.indexOf('::')
    return {
      repoKey: key.slice(0, sep),
      file: key.slice(sep + 2),
      startedAt: job.startedAt,
      endedAt: job.endedAt ?? null,
      exitCode: job.exitCode,
    }
  })
}

export function getEvalJobStatus(repoKey: string, file: string): EvalJobStatus {
  assertLocal()
  return statusOf(jobs.get(jobKey(repoKey, file)))
}

/**
 * Like Ctrl-C: the run in progress stops and counts as broken, the next start does it again. A
 * runner that doesn't end within 30 s is killed.
 */
export function stopEvalJob(repoKey: string, file: string): EvalJobStatus {
  assertLocal()
  const job = jobs.get(jobKey(repoKey, file))
  if (job && job.exitCode === null) {
    job.child.kill('SIGINT')
    const kill = setTimeout(() => job.exitCode === null && job.child.kill('SIGKILL'), 30_000)
    kill.unref?.()
  }
  return statusOf(job)
}

// ---------------------------------------------------------------------------------------------
// Live ACP config options discovery for the experiment editor

export type EvalAgentOptionsProbeInput =
  | { kind: 'claude-code'; refresh?: boolean }
  | { kind: 'runner'; runnerId: string; refresh?: boolean }
  | { kind: 'agentpool'; repoKey: string; manifest: string; agentName: string; refresh?: boolean }
  | { kind: 'acp'; repoKey: string; commandLine: string; refresh?: boolean }

const PROBE_CACHE_TTL_MS = 5 * 60_000
const CLAUDE_UNSET_ENV = ['ANTHROPIC_API_KEY', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ID']

interface CachedAgentOptions {
  at: number
  result: EvalAgentOptionsResult
}

const agentOptionsCache: Map<string, CachedAgentOptions> = ((
  globalThis as { __repodeckEvalAgentOptionsCache?: Map<string, CachedAgentOptions> }
).__repodeckEvalAgentOptionsCache ??= new Map())

export async function probeEvalAgentOptions(input: EvalAgentOptionsProbeInput): Promise<EvalAgentOptionsResult> {
  assertLocal()
  let cacheKey: string
  let command: string
  let args: string[] = []
  let env: Record<string, string> | undefined
  let unsetEnv: string[] | undefined
  let sessionMeta: Record<string, unknown> | undefined

  if (input.kind === 'claude-code') {
    command = 'claude-agent-acp'
    env = { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' }
    unsetEnv = CLAUDE_UNSET_ENV
    sessionMeta = {
      claudeCode: {
        options: {
          tools: [],
          settingSources: [],
          strictMcpConfig: true,
          persistSession: false,
        },
      },
    }
    cacheKey = 'claude-code'
  } else if (input.kind === 'runner') {
    const runner = await getStoredRunner(input.runnerId)
    if (!runner || runner.kind !== 'acp' || runner.transport !== 'stdio' || !runner.command) {
      throw new Error(`No stdio ACP runner "${input.runnerId}"`)
    }
    command = runner.command
    args = runner.args ?? []
    env = runner.env
    unsetEnv = runner.unsetEnv
    cacheKey = `runner:${runner.id}:${JSON.stringify([command, args])}`
  } else if (input.kind === 'agentpool') {
    const root = await repoPath(input.repoKey)
    const evalsDir = path.join(root, EVALS_DIR)
    const resolved = resolveCommand(
      { command: 'agentpool', args: ['serve-acp', input.manifest.trim(), '--agent', input.agentName.trim()] },
      evalsDir,
    )
    command = resolved.command
    args = resolved.args
    cacheKey = `acp:${JSON.stringify([command, args])}`
  } else {
    const [cmd = '', ...rest] = splitCommandLine(input.commandLine)
    if (!cmd) throw new Error('Enter an ACP command before loading options')
    const root = await repoPath(input.repoKey)
    const resolved = resolveCommand({ command: cmd, args: rest }, path.join(root, EVALS_DIR))
    command = resolved.command
    args = resolved.args
    cacheKey = `acp:${JSON.stringify([command, args])}`
  }

  if (!input.refresh) {
    const cached = agentOptionsCache.get(cacheKey)
    if (cached && Date.now() - cached.at < PROBE_CACHE_TTL_MS) {
      return cached.result
    }
  }

  const result = await probeStdioAcpConfigOptions({
    command,
    args,
    cwd: os.tmpdir(),
    env,
    unsetEnv,
    sessionMeta,
  })
  agentOptionsCache.set(cacheKey, { at: Date.now(), result })
  return result
}
