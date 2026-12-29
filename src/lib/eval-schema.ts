import { z } from 'zod'
import { JUDGE_BATCH_MAX, JUDGE_BATCH_MIN } from './eval-judge'
import { DEFAULT_WATCH, EVAL_METRICS, type EvalMetricKey } from './eval-metrics'

/**
 * The three formats of MCP server evals (v1): a task (what to ask and how to check it), an
 * experiment (which servers, agents and how often) and a run (what happened). The formats are the
 * contract between RepoDeck, the repos with the tasks and other runners. Names follow UiPath's
 * coder_eval where it has the same thing; see `docs/evals.md`.
 */

const id = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'Letters, digits, dots, dashes and underscores (it names a folder)')

export const evalCriterionSchema = z.strictObject({
  type: z.literal('run_command'),
  command: z
    .string()
    .min(1)
    .describe(
      'Shell command, run in the task folder. EVAL_RUN is the path of the run file (prompts, answers, tool calls), EVAL_WORKDIR the folder the agent worked in',
    ),
  description: z.string().min(1).describe('What it checks; names the check in results'),
  json: z
    .boolean()
    .default(false)
    .describe(
      'The command prints {"checks": [{"name", "pass", "detail"?}]} as its last line. Without it, exit code 0 passes and 1 fails; anything else is an error of the check',
    ),
  timeout: z.number().positive().default(120).describe('Seconds'),
})

export const evalPostRunSchema = z.strictObject({
  command: z
    .string()
    .min(1)
    .describe(
      'Shell command, run in the task folder after a run is graded. EVAL_RUN is the path of the run file, EVAL_WORKDIR the folder the agent worked in, EVAL_ARTIFACTS the folder to write images, animations or videos to. It never changes the verdict',
    ),
  description: z.string().min(1).describe('What it makes'),
  timeout: z.number().positive().default(300).describe('Seconds'),
})

/** A level of a scale criterion: an integer key (YAML `3:` and `"3":` both give "3"). */
const levelKey = z.string().regex(/^(0|[1-9][0-9]*)$/, 'A level is a whole number (0, 1, 2, ...)')

export const evalScaleCriterionSchema = z.strictObject({
  id: id.describe('Names the criterion in the answer and the judgments, e.g. mechanism'),
  label: z.string().min(1).describe('What it is about, for people and the judge, e.g. "Mechanism"'),
  levels: z
    .record(levelKey, z.string().min(1))
    .refine((l) => Object.keys(l).length >= 2, { message: 'A criterion needs at least 2 levels' })
    .describe(
      'Points by what a run shows, e.g. {1: "nothing moves", 3: "it moves but isn\'t plausibly connected", 5: "a convincing drive chain with bearings"}. The judge gives one of these levels; the lowest and highest key are the ends of the scale',
    ),
})

export const evalTaskJudgeSchema = z
  .strictObject({
    rubric: z
      .string()
      .min(1)
      .describe(
        'What makes a run better, in plain text. The judge ranks runs of the task by it; hard checks stay in success_criteria',
      ),
    inputs: z
      .array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "A file name in the run's artifacts/"))
      .default([])
      .describe(
        "Artifacts the judge gets of each run (names in the run's artifacts/, e.g. final.png). A run without one of them is not judged",
      ),
    optional_inputs: z
      .array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "A file name in the run's artifacts/"))
      .default([])
      .describe(
        'Artifacts the judge gets of the runs that have them, e.g. inside.png made only when a housing hides the model; say in the rubric what they show',
      ),
    include_summary: z
      .boolean()
      .default(true)
      .describe("Give the judge each run's summary.md from its digest: the flow of tool calls and the checks passed"),
    scale: z
      .array(evalScaleCriterionSchema)
      .min(1)
      .optional()
      .describe(
        'Besides the ranking, the judge gives each run points per criterion on this fixed scale (a level with a description each), so runs compare across experiments',
      ),
  })
  .refine((j) => new Set((j.scale ?? []).map((c) => c.id)).size === (j.scale ?? []).length, {
    message: 'Two scale criteria have the same id',
    path: ['scale'],
  })
  .refine((j) => !j.optional_inputs.some((name) => j.inputs.includes(name)), {
    message: 'A file is in both inputs and optional_inputs',
    path: ['optional_inputs'],
  })
  .refine((j) => !(j.include_summary && [...j.inputs, ...j.optional_inputs].includes('summary.md')), {
    message:
      'An input named summary.md would be replaced by the run summary: rename the artifact, or set include_summary: false',
    path: ['inputs'],
  })

/** RepoDeck's delegation MCP server, as the agent sees it (`mcp__delegation__delegate`). */
export const DELEGATION_SERVER_NAME = 'delegation'

/** Defaults of `delegation: true`. */
export const DELEGATION_DEFAULTS = { max: 6, concurrency: 3 } as const

export const evalDelegationSchema = z
  .union([
    z.boolean(),
    z.strictObject({
      max: z
        .number()
        .int()
        .positive()
        .default(DELEGATION_DEFAULTS.max)
        .describe('Subagents the performer may start in one run'),
      concurrency: z
        .number()
        .int()
        .positive()
        .default(DELEGATION_DEFAULTS.concurrency)
        .describe('Subagents working at once; more wait in a queue'),
    }),
  ])
  .describe(
    "The performer may delegate subtasks to subagents (the same agent and model, the same server and folder, the brief as its only prompt) through RepoDeck's delegation MCP server. true: the defaults (max 6, concurrency 3). Part of the run hash when on",
  )

/** A task's delegation limits, null when off. */
export function delegationLimits(task: { delegation?: z.output<typeof evalDelegationSchema> }): {
  max: number
  concurrency: number
} | null {
  const d = task.delegation
  if (!d) return null
  return d === true ? { ...DELEGATION_DEFAULTS } : { max: d.max, concurrency: d.concurrency }
}

export const evalTaskSchema = z.strictObject({
  task_id: id,
  description: z.string().min(1),
  tags: z.array(z.string().min(1)).default([]),
  initial_prompt: z
    .string()
    .min(1)
    .describe('What the user asks for. Never names a tool: finding it is part of the task'),
  turns: z
    .array(z.string().min(1))
    .default([])
    .describe('Follow-up requests, sent one by one in the same conversation'),
  start: z.string().min(1).optional().describe('Folder in the task folder whose contents each run starts with'),
  run_limits: z
    .strictObject({
      turn_timeout: z.number().positive().default(900).describe('Seconds per request'),
      max_tool_calls: z.number().int().positive().default(60).describe('Tool calls per request'),
    })
    .prefault({}),
  success_criteria: z.array(evalCriterionSchema).min(1),
  delegation: evalDelegationSchema.optional(),
  post_run: z
    .array(evalPostRunSchema)
    .default([])
    .describe(
      'Commands that make artifacts of a graded run (images, animations, video), kept after compaction. Not part of the check hash',
    ),
  judge: evalTaskJudgeSchema
    .optional()
    .describe(
      "How an LLM judge compares runs of this task (the experiment's judge). Not part of the run or check hash",
    ),
})

export const evalServerSchema = z.strictObject({
  id: id.describe('The version or build under test, e.g. "0.34.0"'),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).default({}),
  overrides: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Overrides file (relative to the experiment): the agent gets the server through a proxy that replaces its instructions and tool descriptions',
    ),
})

/**
 * Texts of an MCP server that an eval replaces without changing the server: its `initialize`
 * instructions, tool descriptions and descriptions of a tool's top-level parameters.
 */
export const evalOverridesSchema = z.strictObject({
  instructions: z.string().optional().describe("Replaces the server's instructions (initialize)"),
  tools: z
    .record(
      z.string().min(1),
      z.strictObject({
        description: z.string().optional().describe("Replaces the tool's description"),
        params: z
          .record(z.string().min(1), z.string())
          .default({})
          .describe("Replace descriptions of the tool's top-level parameters (inputSchema properties)"),
      }),
    )
    .default({})
    .describe('By tool name. A tool or parameter the server lacks is an error'),
})

const agentOptions = {
  model: z.string().min(1).optional().describe("A value of the agent's model option, e.g. haiku"),
  config_options: z
    .record(z.string().min(1), z.union([z.string().min(1), z.boolean()]))
    .optional()
    .describe(
      'Extra ACP session config options to set (e.g. thought_level, reasoning_effort, fast-mode), keyed by configId or category',
    ),
  system_prompt: z
    .string()
    .min(1)
    .optional()
    .describe("Replaces the agent's own system prompt, if the agent allows that"),
}

export const evalAgentSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('claude-code'),
    ...agentOptions,
    tools: z
      .array(z.string().min(1))
      .default([])
      .describe("Claude Code's built-in tools it may use (default: none, only the MCP server)"),
  }),
  z.strictObject({
    type: z.literal('acp'),
    ...agentOptions,
    command: z.string().min(1).describe('Starts an ACP agent on stdio'),
    args: z.array(z.string()).default([]),
    env: z.record(z.string(), z.string()).default({}),
    session_meta: z
      .record(z.string(), z.unknown())
      .optional()
      .describe(
        "The `_meta` of ACP's session/new: extensions the agent reads there, e.g. Antigravity's { antigravity: { eagerMcpServers: [<server_name>] } }",
      ),
  }),
])

export const evalJudgeSchema = z.strictObject({
  agent: evalAgentSchema.describe(
    "The ACP agent that judges, as a variant's agent. Claude Code always gets Read and Write",
  ),
  batch_size: z
    .number()
    .int()
    .min(JUDGE_BATCH_MIN)
    .max(JUDGE_BATCH_MAX)
    .default(2)
    .describe('Runs per judge call: 2 compares pairs, more are ranked at once'),
  rounds: z
    .number()
    .int()
    .min(1)
    .max(10)
    .default(2)
    .describe('In how many batches each run is judged, with other companions each time'),
})

/** What adaptive repeats can watch: the pass rate and the metrics of `eval-metrics.ts`. */
const WATCH_KEYS = ['passes', ...EVAL_METRICS.map((m) => m.key)] as ['passes', ...EvalMetricKey[]]

/** `agents.yaml` beside the experiments: agents they name instead of describing each again. */
export const evalAgentsFileSchema = z.strictObject({
  agents: z.record(id, evalAgentSchema).describe('Agents by the id their runs are filed under'),
})

const evalVariantSchema = z.strictObject({ variant_id: id, agent: evalAgentSchema })

/** An experiment as its file has it; `readExperiment` (server) puts the named agents in. */
export const evalExperimentSchema = z
  .strictObject({
    experiment_id: id,
    description: z.string().optional(),
    server_name: z
      .string()
      .regex(/^[A-Za-z0-9_-]+$/)
      .describe('The MCP server under test, as the agent sees it'),
    tasks: z.array(z.string().min(1)).min(1).describe('Task folders, relative to this file'),
    repeats: z
      .number()
      .int()
      .positive()
      .default(1)
      .describe('Runs per task, server and agent; with max_repeats the minimum'),
    max_repeats: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        'Adaptive repeats: after `repeats`, a task and agent whose watched verdicts against the first server are still unclear gets one more repeat on all servers, round by round, up to this many',
      ),
    watch: z
      .array(z.enum(WATCH_KEYS))
      .min(1)
      .default(DEFAULT_WATCH)
      .describe('The verdicts adaptive repeats wait for: "passes" (the pass rate) and metric names'),
    servers: z.array(evalServerSchema).min(1),
    variants: z
      .array(z.union([id, evalVariantSchema]))
      .min(1)
      .optional()
      .describe(
        'The agents to compare: ids from agents.yaml beside this file, or described here. Without it: all of agents.yaml',
      ),
    judge: evalJudgeSchema
      .optional()
      .describe("An LLM judge that ranks runs of the same task by the task's judge.rubric (`eval judge`)"),
  })
  .superRefine((exp, ctx) => {
    for (const [key, ids] of [
      ['servers', exp.servers.map((s) => s.id)],
      ['variants', (exp.variants ?? []).map((v) => (typeof v === 'string' ? v : v.variant_id))],
    ] as const) {
      const twice = ids.find((value, i) => ids.indexOf(value) !== i)
      if (twice) ctx.addIssue({ code: 'custom', path: [key], message: `"${twice}" is there twice` })
    }
    if (exp.max_repeats !== undefined && exp.max_repeats < exp.repeats) {
      ctx.addIssue({ code: 'custom', path: ['max_repeats'], message: 'Less than repeats' })
    }
  })

export const evalCheckSchema = z.object({
  name: z.string(),
  pass: z.boolean(),
  detail: z.string().optional(),
})

const usageSchema = z.object({
  input_tokens: z.number(),
  output_tokens: z.number(),
  cached_read_tokens: z.number(),
  cached_write_tokens: z.number(),
})

const toolCallSchema = z.object({
  turn: z.number().int(),
  name: z.string(),
  input: z.unknown(),
  output: z.string(),
  status: z.string(),
  duration_ms: z.number().optional(),
  kind: z.string().optional().describe('The ACP tool kind (read, edit, search, execute, ...), when the agent sent one'),
  locations: z.array(z.string()).optional().describe('Paths the agent said the call touches (ACP locations)'),
})

/** What became of a subagent: `cancelled` when the run ended before it was done (or before it started). */
export const DELEGATE_STATUSES = ['queued', 'running', 'done', 'stopped', 'error', 'cancelled'] as const

/** One subagent the performer started through the delegation server. */
export const evalDelegateSchema = z.object({
  id: z.string().describe('d1, d2, ... in the order they were asked for'),
  label: z.string().optional(),
  brief: z.string().describe("The subagent's only prompt"),
  turn: z.number().int().describe('The request of the run during which it was asked for'),
  queued_at: z.string(),
  started_at: z.string().optional().describe('None: cancelled while still in the queue'),
  ended_at: z.string().optional(),
  status: z.enum(DELEGATE_STATUSES).describe('stopped: it hit a run limit (see stopped)'),
  stopped: z.string().optional().describe("done, turn_timeout, max_tool_calls, error, or the agent's own stop reason"),
  error: z.string().optional(),
  final_text: z.string().describe('Its last answer, as the performer got it'),
  duration_ms: z.number().describe("The subagent's time, without setup"),
  tool_calls: z.array(toolCallSchema),
  usage: usageSchema.nullable(),
  cost_usd: z.number().nullable(),
})

export const evalRunSchema = z.object({
  format: z.literal(1),
  experiment_id: z.string(),
  task_id: z.string(),
  server_id: z.string(),
  variant_id: z.string(),
  repeat: z.number().int().positive(),
  run_hash: z.string().describe('Of what the agent got: prompts, start folder, limits, server, agent'),
  check_hash: z.string().describe('Of the criteria and the files in the task folder'),
  status: z
    .enum(['passed', 'failed', 'error', 'ungraded'])
    .describe('error: the runner, agent or check broke. It says nothing about the server'),
  stopped: z.string().describe("done, turn_timeout, max_tool_calls, error, or the agent's own stop reason"),
  error: z.string().optional(),
  started_at: z.string(),
  duration_ms: z.number().describe("The agent's time, without setup and checks"),
  work_dir: z
    .string()
    .optional()
    .describe('The folder the agent worked in (removed after the run; `work/` has a copy)'),
  server: z.object({
    name: z.string().optional(),
    version: z.string().optional(),
    tools: z.array(z.string()),
    tools_hash: z.string().describe('Of the tool names, descriptions and schemas'),
  }),
  agent: z.object({
    type: z.string(),
    name: z.string().optional(),
    version: z.string().optional(),
    model: z.string().optional().describe('As the agent reports it, else as asked for'),
    config_options: z.record(z.string(), z.union([z.string(), z.boolean()])).optional(),
  }),
  turns: z.array(z.object({ prompt: z.string(), answer: z.string(), stopped: z.string() })),
  tool_calls: z.array(toolCallSchema).describe("The performer's own calls (a subagent's are under delegates)"),
  usage: usageSchema
    .nullable()
    .describe(
      'null: the agent reported none, or only a total without input and output. With delegates: theirs included',
    ),
  cost_usd: z
    .number()
    .nullable()
    .describe(
      'As the agent reports it (with a subscription an estimate); null: unknown, not free. With delegates: theirs included',
    ),
  checks: z.array(evalCheckSchema),
  delegates: z
    .array(evalDelegateSchema)
    .optional()
    .describe('Subagents the performer started (tasks with delegation); their usage and cost are in the totals'),
})

/** What a step of a digest did to a file. */
export const DIGEST_FILE_OPS = ['read', 'search', 'list', 'edit', 'write', 'delete'] as const

const digestStepSchema = z.object({
  turn: z.number().int(),
  tool: z.string().describe('Without the server prefix (`build_recipe`, `Read`, `Bash`)'),
  ok: z.boolean(),
  error: z.string().optional().describe('First line of a failed call'),
  code: z.string().optional().describe('Error code of a failed call (`[VALIDATION_ERROR]`), if it had one'),
  output_chars: z.number().int(),
  duration_ms: z.number().optional(),
  summary: z.string().optional().describe('One line: what the call did (a shell command as shlens reads it)'),
  shell: z.boolean().optional().describe('A shell command'),
  files: z
    .array(
      z.object({ path: z.string().describe('Relative to the run folder where possible'), op: z.enum(DIGEST_FILE_OPS) }),
    )
    .optional(),
  delegate: z
    .string()
    .optional()
    .describe("A subagent's call: its id (d1, ...); turn is the request it was asked for in"),
})

/** What a digest keeps of a subagent: enough for the judge and the delegation metrics. */
const digestDelegateSchema = z.object({
  ...evalDelegateSchema.pick({
    id: true,
    label: true,
    turn: true,
    status: true,
    stopped: true,
    duration_ms: true,
    cost_usd: true,
  }).shape,
  brief: z.string().describe('Cut to 4000 characters'),
  brief_chars: z.number().int().describe('The whole brief'),
  final_text: z.string().describe('Cut to 4000 characters'),
  tool_calls: z.number().int(),
  failed_calls: z.number().int(),
})

const digestDelegationSchema = z.object({
  count: z.number().int().describe('Subagents asked for'),
  max_parallel: z.number().int().describe('Most subagents working at once'),
  brief_chars: z.number().int().describe('All briefs together'),
  sub_duration_ms: z.number().describe("The subagents' time, summed"),
  delegates: z.array(digestDelegateSchema),
})

/**
 * What stays of a run long term (`digest.json`): who ran what, the verdict, cost, and the flow of
 * tool calls without their inputs and outputs. Everything the results table, the metrics and the
 * verdicts need is here, so a compacted run (without `run.json`) counts like any other.
 */
export const evalDigestSchema = z.object({
  format: z.literal(1),
  ...evalRunSchema.pick({
    experiment_id: true,
    task_id: true,
    server_id: true,
    variant_id: true,
    repeat: true,
    run_hash: true,
    check_hash: true,
    status: true,
    stopped: true,
    error: true,
    started_at: true,
    duration_ms: true,
    agent: true,
    usage: true,
    cost_usd: true,
  }).shape,
  server: evalRunSchema.shape.server,
  turns: z.number().int().describe('Requests the agent got an answer to'),
  checks: z.object({
    passed: z.number().int(),
    total: z.number().int(),
    failed: z
      .array(z.object({ name: z.string(), detail: z.string().optional() }))
      .describe('The first failed checks, with a short detail (passed + failed.length < total: more failed)'),
  }),
  steps: z.array(digestStepSchema),
  compacted_at: z
    .string()
    .optional()
    .describe('When run.json, log.jsonl and work/ were deleted: the run cannot be graded again'),
  artifacts: z
    .array(
      z.object({
        name: z.string().describe("File name in the run folder's `artifacts/`"),
        bytes: z.number().int(),
        type: z.string().describe('MIME type by the file extension (application/octet-stream: unknown)'),
      }),
    )
    .optional()
    .describe("What the task's post_run commands made (artifacts/ survives compaction)"),
  artifacts_error: z.string().optional().describe('Why a post_run command failed (its artifacts so far stay)'),
  delegation: digestDelegationSchema
    .optional()
    .describe("The run's subagents (tasks with delegation); their calls are among the steps, marked with delegate"),
})

/** One judge call: which runs it saw under which letters, and its ranking. */
export const judgeBatchSchema = z.object({
  id: z.string().describe('b1, b2, ... in the order they were planned'),
  runs: z
    .record(z.string(), z.object({ key: z.string().describe('<server>/<variant>/<repeat>'), started_at: z.string() }))
    .describe('By letter: the run and when it started (a run done again makes the batch stale)'),
  status: z.enum(['ok', 'failed']),
  ranking: z.array(z.string()).describe('Letters, best first (empty when failed)'),
  reasons: z.record(z.string(), z.string()).describe('By letter'),
  points: z
    .record(z.string(), z.record(z.string(), z.number().int()))
    .optional()
    .describe("By letter: the level per scale criterion (when the task's judge has a scale)"),
  error: z.string().optional(),
  attempts: z.number().int().describe('2: the first answer was not valid'),
  images_attached: z
    .number()
    .int()
    .optional()
    .describe('Inputs sent as images with the prompt (the judge takes images)'),
  tool_calls: z.number().int().optional().describe("The judge's tool calls (reading files, writing the ranking)"),
  judge: z.object({
    hash: z.string(),
    label: z.string(),
    name: z.string().optional(),
    version: z.string().optional(),
    model: z.string().optional(),
  }),
  rubric_hash: z.string().describe('Of the rubric, the inputs, include_summary and the scale'),
  superseded: z.boolean().optional().describe('Replaced by `judge --force`: kept, not counted'),
  started_at: z.string(),
  duration_ms: z.number(),
  usage: usageSchema.nullable(),
  cost_usd: z.number().nullable(),
})

/** A run's points on the task's fixed scale: the mean level per criterion over its batches. */
export const judgePointsSchema = z.object({
  criteria: z
    .record(z.string(), z.object({ mean: z.number(), n: z.number().int().describe('Batches that gave it points') }))
    .describe('By criterion id'),
  total: z
    .number()
    .describe('Mean of the criteria, each as (mean - lowest level) / (highest - lowest) * 100: 0 to 100'),
})

/** A run's place in the judge's rankings of its task, fitted over all current batches. */
export const judgeScoreSchema = z.object({
  score: z.number().describe('Plackett-Luce log-strength, centred on the task (0: typical; +1: e^1 times as strong)'),
  rank: z.number().int().describe('1: best of the task'),
  wins: z.number().int().describe('Runs it was ranked above, over its batches'),
  comparisons: z.number().int().describe('Runs it was ranked with, over its batches'),
  batches: z.number().int(),
  points: judgePointsSchema
    .optional()
    .describe("On the task's fixed scale, over its current batches (when it has one)"),
})

/** `results/<experiment>/judgments/<task>.json` */
export const judgmentsSchema = z.object({
  format: z.literal(1),
  task_id: z.string(),
  batches: z.array(judgeBatchSchema),
  scores: z.record(z.string(), judgeScoreSchema).describe('By run key; only runs in current batches'),
  fitted_at: z.string().nullable(),
})

export type EvalCriterion = z.infer<typeof evalCriterionSchema>
export type EvalPostRun = z.infer<typeof evalPostRunSchema>
export type EvalTask = z.infer<typeof evalTaskSchema>
export type EvalDelegate = z.infer<typeof evalDelegateSchema>
export type EvalDelegateStatus = (typeof DELEGATE_STATUSES)[number]
export type EvalDigestDelegation = z.infer<typeof digestDelegationSchema>
export type EvalServer = z.infer<typeof evalServerSchema>
export type EvalOverrides = z.infer<typeof evalOverridesSchema>
export type EvalAgent = z.infer<typeof evalAgentSchema>
export type EvalVariant = z.infer<typeof evalVariantSchema>
export type EvalExperiment = Omit<z.infer<typeof evalExperimentSchema>, 'variants'> & { variants: EvalVariant[] }
export type EvalCheck = z.infer<typeof evalCheckSchema>
export type EvalRun = z.infer<typeof evalRunSchema>
export type EvalUsage = z.infer<typeof usageSchema>
export type EvalDigest = z.infer<typeof evalDigestSchema>
export type EvalDigestStep = z.infer<typeof digestStepSchema>
export type EvalArtifact = NonNullable<EvalDigest['artifacts']>[number]
export type EvalTaskJudge = z.infer<typeof evalTaskJudgeSchema>
export type EvalScaleCriterion = z.infer<typeof evalScaleCriterionSchema>
export type JudgePoints = z.infer<typeof judgePointsSchema>
export type EvalJudge = z.infer<typeof evalJudgeSchema>
export type JudgeBatch = z.infer<typeof judgeBatchSchema>
export type JudgeScore = z.infer<typeof judgeScoreSchema>
export type Judgments = z.infer<typeof judgmentsSchema>
export type EvalDigestFileOp = (typeof DIGEST_FILE_OPS)[number]
