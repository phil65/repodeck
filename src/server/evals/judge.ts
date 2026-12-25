import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  aggregatePoints,
  answerFromText,
  batchLetters,
  checkAnswer,
  fitPlackettLuce,
  type JudgeAnswer,
  levelsOf,
  planBatches,
  seedOf,
} from '../../lib/eval-judge'
import {
  delegationLimits,
  type EvalAgent,
  type EvalDigest,
  type EvalDigestDelegation,
  type EvalScaleCriterion,
  type EvalTaskJudge,
  type JudgeBatch,
  type Judgments,
  judgmentsSchema,
} from '../../lib/eval-schema'
import { type AgentOutcome, type PromptImage, runAgent } from './agent'
import { ARTIFACTS_DIR } from './digest'
import { acquireExperimentLock } from './lock'
import { agentHash, agentLabel, type EvalPlan, hashOf, type LoadedTask, resolveCommand } from './plan'
import { experimentItems, readItems, type RunItem } from './run'

/**
 * The LLM judge (docs/evals.md, "Judge"): an ACP agent ranks runs of the same task, a few at a
 * time and blind (letters instead of servers and agents, shuffled), by the task's rubric. Its
 * rankings are fitted into one score per run (`fitPlackettLuce`). Everything it needs survives
 * compaction: the digest and `artifacts/`. Judgments go to `results/<experiment>/judgments/<task>.json`.
 */

export const JUDGMENTS_DIR = 'judgments'
export const RANKING_FILE = 'ranking.json'

/** Per judge call: generous, the judge only reads a few files and writes one. */
const JUDGE_LIMITS = { turn_timeout: 900, max_tool_calls: 80 }
/** Images attached to the prompt: formats every image-taking model reads, up to this size */
const ATTACH_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
}
const ATTACH_MAX_BYTES = 3_500_000
/** All images of one prompt together: past this the judge opens the rest itself (requests have a size limit) */
const ATTACH_TOTAL_BYTES = 15_000_000
/** Steps listed in a run's summary.md */
const SUMMARY_STEPS = 80

/** `<server>/<variant>/<repeat>`: how judgments name a run. */
export function runKeyOf(r: { server_id: string; variant_id: string; repeat: number }): string {
  return `${r.server_id}/${r.variant_id}/${r.repeat}`
}

/** The judge of an experiment, as calls use it and batches record it. */
export interface JudgeSetup {
  agent: EvalAgent
  hash: string
  label: string
  batchSize: number
  rounds: number
}

/** Claude Code reads the images and writes the ranking: it gets Read and Write whatever `tools` says. */
function judgeAgent(agent: EvalAgent, baseDir: string): EvalAgent {
  if (agent.type === 'acp') return resolveCommand(agent, baseDir)
  return { ...agent, tools: [...new Set([...agent.tools, 'Read', 'Write'])] }
}

export async function judgeSetup(
  plan: EvalPlan,
  overrides: { batch?: number; rounds?: number } = {},
): Promise<JudgeSetup | null> {
  const judge = plan.experiment.judge
  if (!judge) return null
  return {
    agent: judgeAgent(judge.agent, plan.baseDir),
    hash: await agentHash(judge.agent, plan.baseDir),
    label: agentLabel(judge.agent),
    batchSize: overrides.batch ?? judge.batch_size,
    rounds: overrides.rounds ?? judge.rounds,
  }
}

/**
 * Of what the judge is told to look for: a changed rubric, inputs or scale make older batches
 * stale. Without a scale the hash is what it was before scales existed.
 */
export function rubricHash(judge: EvalTaskJudge): string {
  // Fields added later join the hash only when set, so judgments made before them stay current
  const extra = judge.optional_inputs.length
    ? [judge.scale ?? null, { optional_inputs: judge.optional_inputs }]
    : judge.scale
      ? [judge.scale]
      : []
  return hashOf(judge.rubric, judge.inputs, judge.include_summary, ...extra)
}

export function judgmentsFile(plan: EvalPlan, taskId: string): string {
  return path.join(plan.resultsDir, JUDGMENTS_DIR, `${taskId}.json`)
}

export async function readJudgments(plan: EvalPlan, taskId: string): Promise<Judgments> {
  const file = judgmentsFile(plan, taskId)
  let text: string
  try {
    text = await fs.readFile(file, 'utf8')
  } catch (err) {
    // Only a missing file is "not judged yet": any other error must never let a save replace
    // judgments that cost model quota
    if ((err as NodeJS.ErrnoException).code === 'ENOENT')
      return { format: 1, task_id: taskId, batches: [], scores: {}, fitted_at: null }
    throw new Error(
      `${file} can't be read (${(err as Error).message}): fix it or move it away, the judge won't overwrite it`,
      { cause: err },
    )
  }
  try {
    return judgmentsSchema.parse(JSON.parse(text))
  } catch (err) {
    throw new Error(
      `${file} is broken (${err instanceof Error ? err.message.split('\n')[0] : String(err)}): fix it or move it away, the judge won't overwrite it`,
      { cause: err },
    )
  }
}

async function writeJudgments(plan: EvalPlan, judgments: Judgments): Promise<void> {
  const file = judgmentsFile(plan, judgments.task_id)
  await fs.mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  await fs.writeFile(tmp, `${JSON.stringify(judgments, null, 2)}\n`)
  await fs.rename(tmp, file)
}

/** What a stored batch counts for now. */
export type BatchState = 'current' | 'stale' | 'failed' | 'superseded'

/** A judged run as batches need it: its digest and folder. */
export interface JudgeRun {
  key: string
  dir: string
  digest: EvalDigest
}

export function batchState(
  batch: JudgeBatch,
  runs: ReadonlyMap<string, JudgeRun>,
  judgeHash: string | null,
  rubric: string | null,
): BatchState {
  if (batch.superseded) return 'superseded'
  if (batch.status === 'failed') return 'failed'
  if (batch.judge.hash !== judgeHash || batch.rubric_hash !== rubric) return 'stale'
  // A run done again, or no longer in the experiment
  const gone = Object.values(batch.runs).some((r) => runs.get(r.key)?.digest.started_at !== r.started_at)
  return gone ? 'stale' : 'current'
}

/** The run keys of a batch in letter order. */
export function batchKeys(batch: JudgeBatch): string[] {
  return Object.keys(batch.runs)
    .sort()
    .map((l) => batch.runs[l]!.key)
}

/**
 * Scores from the current batches: a fit over their rankings; with the task's scale also each
 * run's points (`aggregatePoints` over the batches it got points in).
 */
export function fitScores(
  batches: readonly JudgeBatch[],
  scale?: readonly EvalScaleCriterion[] | null,
): Judgments['scores'] {
  const rankings = batches.map((b) => b.ranking.map((l) => b.runs[l]!.key))
  const scores: Judgments['scores'] = Object.fromEntries(fitPlackettLuce(rankings))
  if (!scale?.length) return scores
  const given = new Map<string, Record<string, number>[]>()
  for (const b of batches) {
    for (const [letter, points] of Object.entries(b.points ?? {})) {
      const key = b.runs[letter]?.key
      if (key) given.set(key, [...(given.get(key) ?? []), points])
    }
  }
  for (const [key, score] of Object.entries(scores)) {
    const points = aggregatePoints(given.get(key) ?? [], scale)
    if (points) score.points = points
  }
  return scores
}

/** One task, as `judge` sees it: what is there, and the batches still to do. */
export interface JudgeTaskPlan {
  taskId: string
  task: LoadedTask
  /** The task's judge section; null: the task is not judged */
  config: EvalTaskJudge | null
  rubricHash: string | null
  runs: Map<string, JudgeRun>
  /** Graded runs left out, with why */
  skipped: { key: string; why: string }[]
  judgments: Judgments
  states: Map<string, BatchState>
  /** Run keys in letter order */
  todo: string[][]
}

export interface JudgeOptions {
  taskId?: string
  batch?: number
  rounds?: number
  force?: boolean
}

/** Graded runs of a task (passed and failed) that have every input artifact. */
function judgeRuns(task: LoadedTask, items: readonly RunItem[], config: EvalTaskJudge) {
  const runs = new Map<string, JudgeRun>()
  const skipped: { key: string; why: string }[] = []
  for (const { planned, run, state } of items) {
    if (planned.task !== task || !run || state !== 'done' || (run.status !== 'passed' && run.status !== 'failed'))
      continue
    const key = runKeyOf(run)
    const have = new Set((run.artifacts ?? []).map((a) => a.name))
    const missing = config.inputs.filter((name) => !have.has(name))
    if (missing.length) skipped.push({ key, why: `no ${missing.join(', ')}` })
    else runs.set(key, { key, dir: planned.dir, digest: run })
  }
  return { runs, skipped }
}

/** Per task of the experiment (or `taskId`): its runs, judgments, and the batches still to judge. */
export async function judgePlan(
  plan: EvalPlan,
  setup: JudgeSetup | null,
  options: JudgeOptions = {},
  /** What `readItems` gave, if read already */
  allItems?: readonly RunItem[],
): Promise<JudgeTaskPlan[]> {
  const tasks = [...new Map(plan.runs.map((r) => [r.task.task.task_id, r.task])).values()]
  if (tasks.some((t) => t.task.task_id === JUDGMENTS_DIR)) {
    throw new Error(
      `a task named "${JUDGMENTS_DIR}" can't be judged: its results folder is where judgments go. Rename the task`,
    )
  }
  if (options.taskId !== undefined && !tasks.some((t) => t.task.task_id === options.taskId)) {
    throw new Error(`no task "${options.taskId}" in this experiment (${tasks.map((t) => t.task.task_id).join(', ')})`)
  }
  const items = experimentItems(plan, allItems ?? (await readItems(plan)))
  const out: JudgeTaskPlan[] = []
  for (const task of tasks) {
    const taskId = task.task.task_id
    if (options.taskId !== undefined && taskId !== options.taskId) continue
    const config = task.task.judge ?? null
    const judgments = await readJudgments(plan, taskId)
    const { runs, skipped } = config
      ? judgeRuns(task, items, config)
      : { runs: new Map<string, JudgeRun>(), skipped: [] }
    const rubric = config ? rubricHash(config) : null
    const states = new Map(judgments.batches.map((b) => [b.id, batchState(b, runs, setup?.hash ?? null, rubric)]))
    let todo: string[][] = []
    if (config && setup) {
      const current = options.force
        ? []
        : judgments.batches.filter((b) => states.get(b.id) === 'current').map(batchKeys)
      todo = planBatches([...runs.keys()].sort(), current, {
        size: setup.batchSize,
        rounds: setup.rounds,
        seed: seedOf(taskId),
      })
    }
    out.push({ taskId, task, config, rubricHash: rubric, runs, skipped, judgments, states, todo })
  }
  return out
}

/** Text for the judge: what the run did, from its digest. No server, agent, model, version or run id. */
export function runSummary(letter: string, d: EvalDigest, requests: number): string {
  const lines = [`# Run ${letter}`, '']
  lines.push(`Checks by code: ${d.checks.passed} of ${d.checks.total} passed`)
  const more = d.checks.total - d.checks.passed - d.checks.failed.length
  for (const c of d.checks.failed) lines.push(`- failed: ${c.name}${c.detail ? `: ${c.detail}` : ''}`)
  if (more > 0) lines.push(`- and ${more} more failed`)
  const failedCalls = d.steps.filter((s) => !s.ok).length
  // The run's own calls are listed; a subagent's are counted under it
  const own = d.steps.filter((s) => !s.delegate)
  const delegated = d.steps.length - own.length
  lines.push(
    '',
    `Requests answered: ${d.turns} of ${requests}`,
    `Tool calls: ${d.steps.length}${failedCalls ? ` (${failedCalls} failed)` : ''}${delegated ? `, ${delegated} of them by subagents` : ''}`,
  )
  if (d.stopped !== 'done') lines.push(`Stopped early: ${d.stopped}`)
  if (own.length) lines.push('', '## Tool calls')
  let turn = -1
  own.slice(0, SUMMARY_STEPS).forEach((s, i) => {
    if (s.turn !== turn && requests > 1) lines.push(`Request ${s.turn + 1}:`)
    turn = s.turn
    const what = s.ok ? (s.summary ?? '') : `failed: ${s.code ? `[${s.code}] ` : ''}${s.error ?? ''}`
    lines.push(`${i + 1}. ${s.tool}${what ? `: ${what}` : ''}`)
  })
  if (own.length > SUMMARY_STEPS) lines.push(`... and ${own.length - SUMMARY_STEPS} more calls`)
  if (d.delegation) lines.push('', ...delegationSummary(d.delegation, requests))
  return `${lines.join('\n')}\n`
}

/** The subagents of a run for the judge: each brief and final message, as the run's agent wrote and got them. */
function delegationSummary(delegation: EvalDigestDelegation, requests: number): string[] {
  const lines = ['## Subagents', '']
  if (delegation.count === 0) return [...lines, 'None: the run did everything itself.']
  lines.push(`${delegation.count} subagents, at most ${delegation.max_parallel} at once.`)
  for (const d of delegation.delegates) {
    const calls = `${d.tool_calls} tool calls${d.failed_calls ? ` (${d.failed_calls} failed)` : ''}`
    const when = requests > 1 ? `, asked for in request ${d.turn + 1}` : ''
    lines.push(
      '',
      `### ${d.id}${d.label ? `: ${d.label}` : ''}`,
      '',
      `${d.status}${d.stopped && d.status === 'stopped' ? ` (${d.stopped})` : ''}, ${calls}${when}`,
    )
    lines.push('', 'Brief:', '', quote(d.brief), '', 'Its final message:', '', quote(d.final_text || '(none)'))
  }
  return lines
}

function quote(text: string): string {
  return text
    .trim()
    .split('\n')
    .map((l) => `> ${l}`)
    .join('\n')
}

/** A level from the middle of a criterion's scale: the example answer's, so it suggests no end. */
function middleLevel(c: EvalScaleCriterion): number {
  const levels = levelsOf(c)
  return levels[Math.floor((levels.length - 1) / 2)]!
}

/** The judge's request: the task as the agents got it, the rubric, the runs, the answer format. */
export function judgePrompt(
  task: LoadedTask,
  config: EvalTaskJudge,
  letters: readonly string[],
  workDir: string,
): string {
  const { initial_prompt, turns } = task.task
  const files = [...config.inputs, ...(config.include_summary ? ['summary.md'] : [])]
  const optional = config.optional_inputs.length
    ? ` Some also have ${config.optional_inputs.join(', ')} (not every run makes ${config.optional_inputs.length > 1 ? 'them' : 'it'}; its absence alone says nothing).`
    : ''
  const asked = turns.length
    ? [initial_prompt.trim(), ...turns.map((t, i) => `Follow-up request ${i + 2}:\n${t.trim()}`)].join('\n\n')
    : initial_prompt.trim()
  const scale = config.scale ?? []
  const example = {
    ranking: [...letters].reverse(),
    reasons: Object.fromEntries(letters.map((l) => [l, 'what decided its place'])),
    ...(scale.length
      ? {
          points: Object.fromEntries(
            letters.map((l) => [l, Object.fromEntries(scale.map((c) => [c.id, middleLevel(c)]))]),
          ),
        }
      : {}),
  }
  const scaleText = scale.length
    ? [
        '',
        '## Points on a fixed scale',
        '',
        'Besides the ranking, give every run points on each criterion below: the level whose description fits the run best, one of the levels listed. The scale is absolute, the same for runs of other batches and experiments: compare each run with the descriptions, not with the other runs here. Use the whole scale: the lowest level when a run shows nothing of it, the highest only when it fully fits.',
        ...scale.flatMap((c) => [
          '',
          `### ${c.id}: ${c.label.trim()}`,
          '',
          ...Object.entries(c.levels).map(([level, text]) => `- ${level}: ${text.trim()}`),
        ]),
      ]
    : []
  return [
    `You judge ${letters.length} results of the same task. AI agents did the task with a tool; each run is one attempt. Compare them and rank them by the rubric below.`,
    '',
    '## The task the agents were given',
    '',
    asked,
    '',
    '## What makes a run better',
    '',
    config.rubric.trim(),
    ...scaleText,
    '',
    '## The runs',
    '',
    `In ${workDir}: ${letters.map((l) => `run-${l}/`).join(', ')}. Each folder has ${files.join(', ')}.${optional}${config.include_summary ? ` summary.md lists the tool calls of the run and how many automatic checks passed${delegationLimits(task.task) ? ", and the subagents the run's agent could delegate subtasks to: each brief it wrote and the subagent's final message" : ''}.` : ''}`,
    'Look at every file of every run before you decide: open the images with your file reading tool, unless they are attached to this message (each after its file name). The letters and their order are random: they say nothing about the runs.',
    'Automatic checks have graded the runs already; judge what they cannot: the quality the rubric asks for.',
    '',
    '## Your answer',
    '',
    `Write the file ${path.join(workDir, RANKING_FILE)} with this JSON and nothing else:`,
    '',
    JSON.stringify(example, null, 2),
    '',
    `"ranking": all ${letters.length} letters (${letters.join(', ')}), each exactly once, the best run first. "reasons": per letter one or two sentences on what decided its place.${scale.length ? ` "points": per letter the level on each criterion (${scale.map((c) => c.id).join(', ')}), a number from its list.` : ''}`,
  ].join('\n')
}

/** What the judge answered: `ranking.json` in its folder, else JSON in its text answer. */
async function readAnswer(
  workDir: string,
  text: string,
  letters: readonly string[],
  scale: readonly EvalScaleCriterion[] | undefined,
): Promise<JudgeAnswer | { error: string }> {
  let raw: unknown = null
  let fileError: string | null = null
  try {
    raw = JSON.parse(await fs.readFile(path.join(workDir, RANKING_FILE), 'utf8'))
  } catch (err) {
    fileError =
      (err as NodeJS.ErrnoException).code === 'ENOENT'
        ? `${RANKING_FILE} was not written`
        : `${RANKING_FILE} is no valid JSON`
  }
  if (raw === null) raw = answerFromText(text)
  if (raw === null) return { error: fileError ?? 'no answer' }
  return checkAnswer(raw, letters, scale)
}

export interface BatchJob {
  plan: EvalPlan
  setup: JudgeSetup
  taskPlan: JudgeTaskPlan
  /** Run keys in letter order */
  keys: readonly string[]
  id: string
  signal?: AbortSignal
  /** The judge's log (one entry per update), for `--verbose` or nothing */
  log?: (entry: Record<string, unknown>) => void
}

/**
 * One judge call: a fresh folder with the runs' inputs as `run-A/...`, the prompt, and one retry
 * in the same conversation when the answer is not valid. Never throws on what the judge did:
 * a failed batch has `status: "failed"` and the error. Throws only when interrupted.
 */
export async function judgeBatch(job: BatchJob): Promise<JudgeBatch> {
  const { taskPlan, setup, keys } = job
  const config = taskPlan.config!
  const letters = batchLetters(keys.length)
  const workDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-judge-')))
  const startedAt = new Date().toISOString()
  const requests = 1 + taskPlan.task.task.turns.length
  const runs = Object.fromEntries(
    keys.map((key, i) => [letters[i]!, { key, started_at: taskPlan.runs.get(key)!.digest.started_at }]),
  )
  const judge = { hash: setup.hash, label: setup.label }
  try {
    const images: PromptImage[] = []
    let attachedBytes = 0
    try {
      for (const [i, key] of keys.entries()) {
        const run = taskPlan.runs.get(key)!
        const folder = path.join(workDir, `run-${letters[i]}`)
        await fs.mkdir(folder)
        for (const name of [...config.inputs, ...config.optional_inputs]) {
          const required = config.inputs.includes(name)
          const data = await fs
            .readFile(path.join(run.dir, ARTIFACTS_DIR, name))
            .catch((err: NodeJS.ErrnoException) => {
              if (!required && err.code === 'ENOENT') return null
              throw err
            })
          if (!data) continue
          await fs.writeFile(path.join(folder, name), data)
          const type = ATTACH_TYPES[path.extname(name).toLowerCase()]
          if (type && data.length <= ATTACH_MAX_BYTES && attachedBytes + data.length <= ATTACH_TOTAL_BYTES) {
            attachedBytes += data.length
            images.push({ name: `run-${letters[i]}/${name}`, mimeType: type, data: data.toString('base64') })
          }
        }
        if (config.include_summary)
          await fs.writeFile(path.join(folder, 'summary.md'), runSummary(letters[i]!, run.digest, requests))
      }
    } catch (err) {
      // An input gone since planning (artifacts made again): this batch fails, the others go on
      return {
        id: job.id,
        runs,
        status: 'failed',
        ranking: [],
        reasons: {},
        error: `the inputs could not be prepared: ${err instanceof Error ? err.message : String(err)}`.slice(0, 1500),
        attempts: 0,
        judge,
        rubric_hash: taskPlan.rubricHash!,
        started_at: startedAt,
        duration_ms: 0,
        usage: null,
        cost_usd: null,
      }
    }
    let attempts = 1
    let attached = 0
    let answer: JudgeAnswer | { error: string } = { error: 'no answer' }
    const outcome: AgentOutcome = await runAgent({
      agent: setup.agent,
      workDir,
      server: null,
      serverName: 'judge',
      prompts: [judgePrompt(taskPlan.task, config, letters, workDir)],
      images,
      limits: JUDGE_LIMITS,
      log: (entry) => {
        if (entry.type === 'images' && typeof entry.attached === 'number') attached = entry.attached
        job.log?.(entry)
      },
      signal: job.signal,
      followUp: async (text) => {
        answer = await readAnswer(workDir, text, letters, config.scale)
        if (!('error' in answer) || attempts >= 2) return null
        attempts++
        await fs.rm(path.join(workDir, RANKING_FILE), { force: true })
        const points = config.scale?.length
          ? `, "points": {letter: {${config.scale.map((c) => `"${c.id}": one of ${Object.keys(c.levels).join('/')}`).join(', ')}}} for every letter`
          : ''
        return `Your answer can't be used: ${answer.error}. Write ${path.join(workDir, RANKING_FILE)} again: {"ranking": [all of ${letters.join(', ')}, each once, best first], "reasons": {letter: reason}${points}}.`
      },
    })
    if (job.signal?.aborted) throw new Error('interrupted')
    if (!outcome.error) answer = await readAnswer(workDir, outcome.turns.at(-1)?.answer ?? '', letters, config.scale)
    // A judge stopped by a limit may have left a draft: not a judgment
    const stopped =
      !outcome.error && outcome.stopped !== 'done' ? `the judge stopped early (${outcome.stopped})` : undefined
    const ok = !outcome.error && !stopped && !('error' in answer)
    const error =
      outcome.error ?? stopped ?? ('error' in answer ? `the judge's answer is not valid: ${answer.error}` : undefined)
    return {
      id: job.id,
      runs,
      status: ok ? 'ok' : 'failed',
      ranking: ok ? (answer as JudgeAnswer).ranking : [],
      reasons: 'reasons' in answer ? answer.reasons : {},
      ...(ok && (answer as JudgeAnswer).points ? { points: (answer as JudgeAnswer).points } : {}),
      ...(error ? { error: error.slice(0, 1500) } : {}),
      attempts,
      images_attached: attached,
      tool_calls: outcome.tool_calls.length,
      judge: {
        ...judge,
        ...(outcome.agent.name ? { name: outcome.agent.name } : {}),
        ...(outcome.agent.version ? { version: outcome.agent.version } : {}),
        ...(outcome.agent.model ? { model: outcome.agent.model } : {}),
      },
      rubric_hash: taskPlan.rubricHash!,
      started_at: startedAt,
      duration_ms: outcome.duration_ms,
      usage: outcome.usage,
      cost_usd: outcome.cost_usd,
    }
  } finally {
    await fs.rm(workDir, { recursive: true, force: true })
  }
}

export interface JudgeRunOptions extends JudgeOptions {
  signal?: AbortSignal
  onBatchStart?: (task: JudgeTaskPlan, id: string, keys: readonly string[], index: number, total: number) => void
  onBatchDone?: (task: JudgeTaskPlan, batch: JudgeBatch) => void
  log?: (entry: Record<string, unknown>) => void
}

/** The next free batch id of a task: b1, b2, ... */
function nextId(judgments: Judgments): string {
  const n = judgments.batches.reduce((m, b) => Math.max(m, Number(/^b(\d+)$/.exec(b.id)?.[1] ?? 0)), 0)
  return `b${n + 1}`
}

/**
 * Judges what is missing, one batch at a time, and saves after each (scores fitted again): an
 * interrupted judge keeps what it did. `force` marks every earlier batch of the selected tasks
 * superseded (kept, not counted) and judges all runs again.
 */
export async function runJudging(plan: EvalPlan, options: JudgeRunOptions = {}): Promise<JudgeTaskPlan[]> {
  const release = await acquireExperimentLock(plan.resultsDir)
  try {
    const setup = await judgeSetup(plan, options)
    if (!setup) throw new Error('the experiment has no judge: (docs/evals.md, "Judge")')
    const tasks = await judgePlan(plan, setup, options)
    const total = tasks.reduce((n, t) => n + t.todo.length, 0)
    let index = 0
    for (const t of tasks) {
      if (!t.config) continue
      const judgments = t.judgments
      if (t.todo.length === 0 && !options.force) {
        // Nothing to judge, but batches may have gone stale since the scores were saved
        const scores = fitScores(
          judgments.batches.filter((b) => t.states.get(b.id) === 'current'),
          t.config.scale,
        )
        if (judgments.batches.length > 0 && JSON.stringify(scores) !== JSON.stringify(judgments.scores)) {
          judgments.scores = scores
          judgments.fitted_at = new Date().toISOString()
          await writeJudgments(plan, judgments)
        }
        continue
      }
      if (options.force) {
        for (const b of judgments.batches) {
          if (t.states.get(b.id) !== 'superseded') {
            b.superseded = true
            t.states.set(b.id, 'superseded')
          }
        }
      }
      const save = async () => {
        const current = judgments.batches.filter((b) => t.states.get(b.id) === 'current')
        judgments.scores = fitScores(current, t.config!.scale)
        judgments.fitted_at = new Date().toISOString()
        await writeJudgments(plan, judgments)
      }
      // Stale batches stay as they are, marked by their hashes; the scores count current ones only
      await save()
      for (const keys of t.todo) {
        if (options.signal?.aborted) return tasks
        const id = nextId(judgments)
        options.onBatchStart?.(t, id, keys, ++index, total)
        let batch: JudgeBatch
        try {
          batch = await judgeBatch({ plan, setup, taskPlan: t, keys, id, signal: options.signal, log: options.log })
        } catch (err) {
          if (options.signal?.aborted) return tasks
          throw err
        }
        judgments.batches.push(batch)
        t.states.set(batch.id, batch.status === 'ok' ? 'current' : 'failed')
        await save()
        options.onBatchDone?.(t, batch)
      }
    }
    return tasks
  } finally {
    await release()
  }
}
