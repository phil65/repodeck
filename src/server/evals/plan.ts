import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'
import type { z } from 'zod'
import {
  DELEGATION_SERVER_NAME,
  delegationLimits,
  type EvalAgent,
  type EvalExperiment,
  type EvalServer,
  type EvalTask,
  type EvalVariant,
  evalAgentsFileSchema,
  evalExperimentSchema,
  evalTaskSchema,
} from '../../lib/eval-schema'
import { loadOverrides } from './overrides'

export interface LoadedTask {
  dir: string
  task: EvalTask
  /** Of what the agent gets from the task. */
  promptHash: string
  /** Of the criteria and every file outside the start folder. */
  checkHash: string
}

export interface PlannedRun {
  task: LoadedTask
  server: EvalServer
  variantId: string
  agent: EvalAgent
  repeat: number
  runHash: string
  /** `<results>/<task>/<server>/<variant>/<repeat>` */
  dir: string
}

export interface EvalPlan {
  experiment: EvalExperiment
  /** The experiment's folder: `./` and `../` in commands start here */
  baseDir: string
  resultsDir: string
  runs: PlannedRun[]
}

export async function readYaml<T extends z.ZodType>(file: string, schema: T, empty?: unknown): Promise<z.output<T>> {
  let raw: unknown
  try {
    raw = parseYaml(await fs.readFile(file, 'utf8')) ?? empty
  } catch (err) {
    throw new Error(`${file}: ${err instanceof Error ? err.message : String(err)}`, { cause: err })
  }
  const parsed = schema.safeParse(raw)
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join('.') || '(top)'}: ${i.message}`)
    throw new Error(`${file}:\n${issues.join('\n')}`)
  }
  return parsed.data
}

/** JSON with sorted keys, so reordering a file doesn't change its hash. */
function stable(value: unknown): string {
  return JSON.stringify(value, (_key, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
      : v,
  )
}

export function hashOf(...parts: unknown[]): string {
  return crypto.createHash('sha256').update(stable(parts)).digest('hex').slice(0, 16)
}

const HASH_IGNORE_SEGMENTS = new Set([
  'node_modules',
  '__pycache__',
  '.pytest_cache',
  '.ruff_cache',
  '.mypy_cache',
  '.DS_Store',
])

/** `[relative path, content hash]` of every file under `dir`, sorted; `skip` names top-level entries. */
async function hashFiles(dir: string, skip: readonly string[] = []): Promise<[string, string][]> {
  const entries = await fs.readdir(dir, { recursive: true, withFileTypes: true })
  const files = entries
    .filter((e) => e.isFile())
    .map((e) => path.relative(dir, path.join(e.parentPath, e.name)))
    .filter((f) => {
      const parts = f.split(path.sep)
      return !skip.includes(parts[0]) && !parts.some((p) => HASH_IGNORE_SEGMENTS.has(p))
    })
    .sort()
  return Promise.all(
    files.map(async (f): Promise<[string, string]> => {
      const data = await fs.readFile(path.join(dir, f))
      return [f, crypto.createHash('sha256').update(data).digest('hex')]
    }),
  )
}

export async function loadTask(dir: string): Promise<LoadedTask> {
  const task = await readYaml(path.join(dir, 'task.yaml'), evalTaskSchema)
  let startFiles: [string, string][] = []
  if (task.start) {
    const start = path.resolve(dir, task.start)
    if (path.dirname(start) !== path.resolve(dir)) {
      throw new Error(`${dir}/task.yaml: start must be a folder directly in the task folder`)
    }
    startFiles = await hashFiles(start).catch(() => {
      throw new Error(`${dir}/task.yaml: no start folder "${task.start}"`)
    })
  }
  const { initial_prompt, turns, run_limits, success_criteria } = task
  const checkFiles = await hashFiles(dir, ['task.yaml', ...(task.start ? [task.start] : [])])
  // Only when on: a task without it (or with `false`) keeps the hash its runs were recorded with
  const delegation = delegationLimits(task)
  return {
    dir,
    task,
    promptHash: hashOf(initial_prompt, turns, run_limits, startFiles, ...(delegation ? [{ delegation }] : [])),
    checkHash: hashOf(success_criteria, checkFiles),
  }
}

/**
 * Agents and servers start in the run's folder, but `./` and `../` in their command mean files next
 * to the experiment (a local build, an agentpool manifest).
 */
export function resolveCommand<T extends { command: string; args: string[] }>(spec: T, baseDir: string): T {
  const full = (s: string) => (/^\.\.?\//.test(s) ? path.resolve(baseDir, s) : s)
  return { ...spec, command: full(spec.command), args: spec.args.map(full) }
}

/**
 * Content hashes of the files in a command and its arguments: a changed manifest must not pass for a changed
 * server, nor a new local build for the old one (as far as one file shows it).
 */
export async function fileHashes(
  { command, args }: { command: string; args: readonly string[] },
  baseDir: string,
): Promise<string[]> {
  const contents = await Promise.all(
    [command, ...args].map((arg) => fs.readFile(path.resolve(baseDir, arg)).catch(() => null)),
  )
  return contents.flatMap((c) => (c ? [crypto.createHash('sha256').update(c).digest('hex')] : []))
}

/** A script of RepoDeck's `scripts/`, found upwards from here (this file may be bundled elsewhere). */
export async function repodeckScript(name: string): Promise<string> {
  let dir = path.dirname(fileURLToPath(import.meta.url))
  for (;;) {
    const script = path.join(dir, 'scripts', name)
    if (
      await fs.stat(script).then(
        () => true,
        () => false,
      )
    )
      return script
    const parent = path.dirname(dir)
    if (parent === dir) throw new Error(`can't find RepoDeck's scripts/${name}`)
    dir = parent
  }
}

/** What runs RepoDeck's TypeScript scripts: Bun itself, or `bun` on the PATH under Node (vite dev). */
export function scriptRuntime(): string {
  return process.versions.bun ? process.execPath : 'bun'
}

/**
 * A server as the agent gets it: with `overrides`, behind the proxy that changes its texts. `hashed`
 * is what of it goes into the run hash; a server without `overrides` hashes as it always did.
 */
async function planServer(server: EvalServer, baseDir: string, experimentFile: string) {
  const resolved = resolveCommand(server, baseDir)
  const hashed: unknown[] = [server, ...(await fileHashes(server, baseDir))]
  if (server.overrides === undefined) return { server: resolved, hashed }
  const file = path.resolve(baseDir, server.overrides)
  try {
    await fs.access(file)
  } catch {
    throw new Error(`${experimentFile}: server "${server.id}": no overrides file ${file}`)
  }
  // Parsed, so a typo in the format shows now, and a comment or new order is no other experiment
  hashed.push(await loadOverrides(file))
  return {
    server: {
      ...resolved,
      overrides: file,
      command: scriptRuntime(),
      args: [await repodeckScript('mcp-overrides.ts'), file, '--', resolved.command, ...resolved.args],
    },
    hashed,
  }
}

/** An agent as people read it: `Claude Code · haiku`, `agentpool serve-acp ...`. */
export function agentLabel(agent: EvalAgent): string {
  const who = agent.type === 'claude-code' ? 'Claude Code' : [agent.command, ...agent.args].join(' ')
  return agent.model ? `${who} · ${agent.model}` : who
}

/** The hash of an agent as runs record it: its settings and the files among its arguments. */
export async function agentHash(agent: EvalAgent, baseDir: string): Promise<string> {
  return hashOf(agent, ...(agent.type === 'acp' ? await fileHashes(agent, baseDir) : []))
}

/** The most repeats a run can have: `max_repeats` with adaptive repeats, else `repeats`. */
export function maxRepeats(experiment: EvalExperiment): number {
  return experiment.max_repeats ?? experiment.repeats
}

export const AGENTS_FILE = 'agents.yaml'

/** The agents of `agents.yaml` in an experiment's folder; none without the file. */
export async function readSharedAgents(baseDir: string): Promise<EvalVariant[]> {
  const file = path.join(baseDir, AGENTS_FILE)
  const there = await fs.stat(file).then(
    () => true,
    () => false,
  )
  if (!there) return []
  const { agents } = await readYaml(file, evalAgentsFileSchema)
  return Object.entries(agents).map(([variant_id, agent]) => ({ variant_id, agent }))
}

/** Puts the agents that an experiment only names (or leaves out: all of them) in from `agents.yaml`. */
export function resolveVariants(
  variants: readonly (string | EvalVariant)[] | undefined,
  shared: readonly EvalVariant[],
): EvalVariant[] {
  if (!variants) {
    if (shared.length === 0) throw new Error(`no variants, and no agents in ${AGENTS_FILE} beside the experiment`)
    return [...shared]
  }
  return variants.map((v) => {
    if (typeof v !== 'string') return v
    const found = shared.find((s) => s.variant_id === v)
    if (!found) throw new Error(`variant "${v}" is not in ${AGENTS_FILE} beside the experiment`)
    return found
  })
}

/** Reads an experiment file, with the agents it names. */
export async function readExperiment(file: string): Promise<EvalExperiment> {
  const { variants, ...experiment } = await readYaml(file, evalExperimentSchema)
  // agents.yaml only when it is needed: a broken one is no matter of an experiment without it
  const needed = !variants || variants.some((v) => typeof v === 'string')
  const shared = needed ? await readSharedAgents(path.dirname(path.resolve(file))) : []
  try {
    return { ...experiment, variants: resolveVariants(variants, shared) }
  } catch (err) {
    throw new Error(`${file}: ${err instanceof Error ? err.message : String(err)}`, { cause: err })
  }
}

/** The part of a plan with these agents and tasks (by id); an id it doesn't have is an error. */
export function selectRuns(plan: EvalPlan, pick: { agents?: readonly string[]; tasks?: readonly string[] }): EvalPlan {
  const check = (what: string, wanted: readonly string[] | undefined, has: string[]) => {
    const unknown = wanted?.filter((w) => !has.includes(w)) ?? []
    if (unknown.length) throw new Error(`no ${what} "${unknown.join('", "')}" here: there are ${has.join(', ')}`)
  }
  const { agents, tasks } = pick
  check(
    'agent',
    agents,
    plan.experiment.variants.map((v) => v.variant_id),
  )
  check('task', tasks, [...new Set(plan.runs.map((r) => r.task.task.task_id))])
  return {
    ...plan,
    experiment: {
      ...plan.experiment,
      variants: plan.experiment.variants.filter((v) => !agents || agents.includes(v.variant_id)),
    },
    runs: plan.runs.filter(
      (r) => (!agents || agents.includes(r.variantId)) && (!tasks || tasks.includes(r.task.task.task_id)),
    ),
  }
}

/**
 * Reads an experiment and its tasks, and lists its runs: repeats last, so a first answer comes early.
 * With adaptive repeats the list goes up to `max_repeats`; those beyond `repeats` are done only when
 * a round asks for them (`run.ts`).
 */
export async function planExperiment(file: string): Promise<EvalPlan> {
  const baseDir = path.dirname(path.resolve(file))
  const experiment = await readExperiment(file)
  const tasks = await Promise.all(experiment.tasks.map((t) => loadTask(path.resolve(baseDir, t))))
  const twice = tasks.find((t, i) => tasks.findIndex((o) => o.task.task_id === t.task.task_id) !== i)
  if (twice) throw new Error(`${file}: task "${twice.task.task_id}" is there twice`)
  const delegating = tasks.find((t) => delegationLimits(t.task))
  if (delegating && experiment.server_name === DELEGATION_SERVER_NAME) {
    throw new Error(
      `${file}: server_name "${DELEGATION_SERVER_NAME}" is taken by delegation (task "${delegating.task.task_id}")`,
    )
  }

  const resultsDir = path.join(baseDir, 'results', experiment.experiment_id)
  const variants = await Promise.all(
    experiment.variants.map(async ({ variant_id: variantId, agent }) => ({
      variantId,
      agent: agent.type === 'acp' ? resolveCommand(agent, baseDir) : agent,
      hash: await agentHash(agent, baseDir),
    })),
  )
  const servers = await Promise.all(experiment.servers.map((server) => planServer(server, baseDir, file)))
  const runs: PlannedRun[] = []
  for (let repeat = 1; repeat <= maxRepeats(experiment); repeat++) {
    for (const task of tasks) {
      for (const { variantId, agent, hash } of variants) {
        for (const { server, hashed } of servers) {
          runs.push({
            task,
            server,
            variantId,
            agent,
            repeat,
            runHash: hashOf(task.promptHash, experiment.server_name, ...hashed, hash),
            dir: path.join(resultsDir, task.task.task_id, server.id, variantId, String(repeat)),
          })
        }
      }
    }
  }
  return { experiment, baseDir, resultsDir, runs }
}
