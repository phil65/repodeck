/**
 * What a run cost the agent: tool calls, failed calls, tokens, the size of the tool output it read,
 * time and money. Computed from the run file or its digest, so runs recorded before these metrics have them too.
 * A cell's value is the median of its passed runs: a quick failure must not look efficient.
 */

export const EVAL_METRICS = [
  { key: 'toolCalls', label: 'Tool calls', short: 'calls', hint: 'All calls of the MCP server, failed ones included' },
  { key: 'failedCalls', label: 'Failed calls', short: 'failed', hint: 'Calls the server answered with an error' },
  { key: 'outputTokens', label: 'Output tokens', short: 'output', hint: 'What the model wrote, thinking included' },
  {
    key: 'contextTokens',
    label: 'Context read',
    short: 'context',
    hint: 'Input tokens over all model calls, cached ones included: grows with every call and every long tool answer',
  },
  {
    key: 'toolOutputChars',
    label: 'Tool output',
    short: 'tool output',
    hint: 'Characters of all tool answers the agent got',
  },
  { key: 'durationMs', label: 'Time', short: 'time', hint: "The agent's time, without setup and checks" },
  { key: 'costUsd', label: 'Cost', short: 'cost', hint: 'As the agent reports it (with a subscription an estimate)' },
] as const

export type EvalMetricKey = (typeof EVAL_METRICS)[number]['key']

/** What adaptive repeats wait for unless an experiment says otherwise (`watch`). */
export const DEFAULT_WATCH: ('passes' | EvalMetricKey)[] = ['passes', 'toolCalls', 'contextTokens']

export interface EvalToolUse {
  tool: string
  calls: number
  failed: number
  outputChars: number
}

export interface EvalRunMetrics {
  values: Record<EvalMetricKey, number | null>
  /** By tool, most calls first */
  tools: EvalToolUse[]
}

/** What `runMetrics` reads of a run (the browser gets runs with their inputs as text). */
export interface MetricsSource {
  tool_calls: readonly { name: string; status: string; output: string }[]
  usage: { input_tokens: number; output_tokens: number; cached_read_tokens: number; cached_write_tokens: number } | null
  duration_ms: number
  cost_usd: number | null
  /** Subagents' calls count with the run's (their usage and cost are in the run's already) */
  delegates?: readonly { tool_calls: MetricsSource['tool_calls'] }[]
}

/** `mcp__formcad__build_recipe` and `formcad/build_recipe` are `build_recipe`. */
export function toolName(name: string): string {
  const mcp = /^mcp__.+?__(.+)$/.exec(name)
  if (mcp) return mcp[1]
  const slash = name.lastIndexOf('/')
  return slash >= 0 ? name.slice(slash + 1) : name
}

/** What a digest keeps of a run: enough for every metric. */
export interface DigestMetricsSource {
  steps: readonly { tool: string; ok: boolean; output_chars: number }[]
  usage: MetricsSource['usage']
  duration_ms: number
  cost_usd: number | null
}

const CUT_OUTPUT_RE = /\n\[cut, (\d+) characters\]$/

/** Full character count of a tool output, recovering the original length when truncated by `cut()`. */
export function toolOutputCharCount(output: string): number {
  const match = CUT_OUTPUT_RE.exec(output)
  if (match) {
    const full = Number(match[1])
    if (Number.isFinite(full) && full >= 0) return full
  }
  return output.length
}

export function runMetrics(run: MetricsSource): EvalRunMetrics {
  return digestMetrics({
    ...run,
    steps: [...run.tool_calls, ...(run.delegates ?? []).flatMap((d) => d.tool_calls)].map((c) => ({
      tool: toolName(c.name),
      ok: c.status !== 'failed',
      output_chars: toolOutputCharCount(c.output),
    })),
  })
}

/** The metrics of a run from its digest (`eval-digest.ts`): the same numbers as from the run file. */
export function digestMetrics(run: DigestMetricsSource): EvalRunMetrics {
  const byTool = new Map<string, EvalToolUse>()
  let failed = 0
  let chars = 0
  for (const step of run.steps) {
    const use = byTool.get(step.tool) ?? { tool: step.tool, calls: 0, failed: 0, outputChars: 0 }
    use.calls++
    use.outputChars += step.output_chars
    if (!step.ok) {
      use.failed++
      failed++
    }
    chars += step.output_chars
    byTool.set(step.tool, use)
  }
  const u = run.usage
  return {
    values: {
      toolCalls: run.steps.length,
      failedCalls: failed,
      outputTokens: u ? u.output_tokens : null,
      contextTokens: u ? u.input_tokens + u.cached_read_tokens + u.cached_write_tokens : null,
      toolOutputChars: chars,
      durationMs: run.duration_ms,
      costUsd: run.cost_usd,
    },
    tools: [...byTool.values()].sort((a, b) => b.calls - a.calls || a.tool.localeCompare(b.tool)),
  }
}

export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null
  const s = [...values].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

/** The runs a metric is read from: passed ones with metrics. */
interface MeasuredRun {
  taskId: string
  state: string
  metrics: EvalRunMetrics | null
}

/** Median of the passed runs of each task, by task id (tasks without a passed run left out). */
export function taskMedians(runs: readonly MeasuredRun[], key: EvalMetricKey): Map<string, number> {
  const byTask = new Map<string, number[]>()
  for (const r of runs) {
    const v = r.state === 'passed' ? r.metrics?.values[key] : null
    if (v === null || v === undefined) continue
    const list = byTask.get(r.taskId) ?? []
    list.push(v)
    byTask.set(r.taskId, list)
  }
  const out = new Map<string, number>()
  for (const [task, list] of byTask) out.set(task, median(list) as number)
  return out
}

export interface MetricCell {
  /** One task: its median; several: the sum of their medians */
  value: number | null
  /** The baseline's value over the same tasks, null without a baseline or a common task */
  baseline: number | null
  /** value / baseline - 1 */
  change: number | null
  /** Tasks counted (those with a passed run, on both sides when compared) */
  tasks: number
}

/**
 * A cell's metric, compared with the baseline cell (the same agent on the baseline server). Over
 * several tasks only those with a passed run on both sides count, so a task one side failed
 * doesn't make it look cheaper.
 */
export function metricCell(
  runs: readonly MeasuredRun[],
  baselineRuns: readonly MeasuredRun[] | null,
  key: EvalMetricKey,
): MetricCell {
  const mine = taskMedians(runs, key)
  const base = baselineRuns ? taskMedians(baselineRuns, key) : null
  const tasks = base ? [...mine.keys()].filter((t) => base.has(t)) : [...mine.keys()]
  const sum = (m: Map<string, number>, ts: string[]) => ts.reduce((a, t) => a + (m.get(t) as number), 0)
  if (!base) return { value: mine.size ? sum(mine, tasks) : null, baseline: null, change: null, tasks: tasks.length }
  if (tasks.length === 0) {
    return { value: mine.size ? sum(mine, [...mine.keys()]) : null, baseline: null, change: null, tasks: 0 }
  }
  const value = sum(mine, tasks)
  const baseline = sum(base, tasks)
  return { value, baseline, change: baseline > 0 ? value / baseline - 1 : null, tasks: tasks.length }
}

/** Median calls per tool over the passed runs, most first. */
export function medianToolMix(runs: readonly MeasuredRun[]): { tool: string; calls: number }[] {
  const passed = runs.filter((r) => r.state === 'passed' && r.metrics)
  if (passed.length === 0) return []
  const tools = new Set(passed.flatMap((r) => r.metrics!.tools.map((t) => t.tool)))
  return [...tools]
    .map((tool) => ({
      tool,
      calls: median(passed.map((r) => r.metrics!.tools.find((t) => t.tool === tool)?.calls ?? 0)) as number,
    }))
    .filter((t) => t.calls > 0)
    .sort((a, b) => b.calls - a.calls || a.tool.localeCompare(b.tool))
}

function compact(n: number): string {
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M`
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}k`
  return String(Math.round(n * 10) / 10)
}

export function formatMetric(key: EvalMetricKey, value: number | null): string {
  if (value === null) return '–'
  switch (key) {
    case 'durationMs': {
      const s = value / 1000
      return s < 90 ? `${Math.round(s)} s` : `${(s / 60).toFixed(1)} min`
    }
    case 'costUsd':
      return `$${value < 0.1 ? value.toFixed(3) : value.toFixed(2)}`
    case 'toolOutputChars':
      return `${compact(value)} chars`
    case 'outputTokens':
    case 'contextTokens':
      return `${compact(value)} tok`
    default:
      return compact(value)
  }
}

export function formatChange(change: number | null): string {
  if (change === null) return ''
  const pct = Math.round(change * 100)
  return pct === 0 ? '±0 %' : `${pct > 0 ? '+' : '−'}${Math.abs(pct)} %`
}
