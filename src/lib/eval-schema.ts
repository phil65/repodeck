import { z } from 'zod'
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
  start: z
    .string()
    .min(1)
    .optional()
    .describe('Folder in the task folder whose contents each run starts with'),
  run_limits: z
    .strictObject({
      turn_timeout: z.number().positive().default(900).describe('Seconds per request'),
      max_tool_calls: z.number().int().positive().default(60).describe('Tool calls per request'),
    })
    .prefault({}),
  success_criteria: z.array(evalCriterionSchema).min(1),
  post_run: z
    .array(evalPostRunSchema)
    .default([])
    .describe(
      'Commands that make artifacts of a graded run (images, animations, video), kept after compaction. Not part of the check hash',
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
  }),
])

/** What adaptive repeats can watch: the pass rate and the metrics of `eval-metrics.ts`. */
const WATCH_KEYS = ['passes', ...EVAL_METRICS.map((m) => m.key)] as ['passes', ...EvalMetricKey[]]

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
      .array(z.strictObject({ variant_id: id, agent: evalAgentSchema }))
      .min(1)
      .describe('The agents to compare'),
  })
  .superRefine((exp, ctx) => {
    for (const [key, ids] of [
      ['servers', exp.servers.map((s) => s.id)],
      ['variants', exp.variants.map((v) => v.variant_id)],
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
  stopped: z
    .string()
    .describe("done, turn_timeout, max_tool_calls, error, or the agent's own stop reason"),
  error: z.string().optional(),
  started_at: z.string(),
  duration_ms: z.number().describe("The agent's time, without setup and checks"),
  work_dir: z.string().optional().describe('The folder the agent worked in (removed after the run; `work/` has a copy)'),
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
  }),
  turns: z.array(z.object({ prompt: z.string(), answer: z.string(), stopped: z.string() })),
  tool_calls: z.array(
    z.object({
      turn: z.number().int(),
      name: z.string(),
      input: z.unknown(),
      output: z.string(),
      status: z.string(),
      duration_ms: z.number().optional(),
      kind: z.string().optional().describe('The ACP tool kind (read, edit, search, execute, ...), when the agent sent one'),
      locations: z.array(z.string()).optional().describe('Paths the agent said the call touches (ACP locations)'),
    }),
  ),
  usage: usageSchema.nullable().describe('null: the agent reported none'),
  cost_usd: z
    .number()
    .nullable()
    .describe('As the agent reports it (with a subscription an estimate); null: unknown, not free'),
  checks: z.array(evalCheckSchema),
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
    .array(z.object({ path: z.string().describe('Relative to the run folder where possible'), op: z.enum(DIGEST_FILE_OPS) }))
    .optional(),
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
})

export type EvalCriterion = z.infer<typeof evalCriterionSchema>
export type EvalPostRun = z.infer<typeof evalPostRunSchema>
export type EvalTask = z.infer<typeof evalTaskSchema>
export type EvalServer = z.infer<typeof evalServerSchema>
export type EvalOverrides = z.infer<typeof evalOverridesSchema>
export type EvalAgent = z.infer<typeof evalAgentSchema>
export type EvalExperiment = z.infer<typeof evalExperimentSchema>
export type EvalCheck = z.infer<typeof evalCheckSchema>
export type EvalRun = z.infer<typeof evalRunSchema>
export type EvalUsage = z.infer<typeof usageSchema>
export type EvalDigest = z.infer<typeof evalDigestSchema>
export type EvalDigestStep = z.infer<typeof digestStepSchema>
export type EvalArtifact = NonNullable<EvalDigest['artifacts']>[number]
export type EvalDigestFileOp = (typeof DIGEST_FILE_OPS)[number]
