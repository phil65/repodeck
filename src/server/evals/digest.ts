import fs from 'node:fs/promises'
import path from 'node:path'
import { parse as parseShell, type Step as ShellStep, type Target } from 'shlens'
import { artifactType, isArtifactName } from '../../lib/eval-artifacts'
import { toolName, toolOutputCharCount } from '../../lib/eval-metrics'
import {
  type EvalArtifact,
  type EvalDelegate,
  type EvalDigest,
  type EvalDigestDelegation,
  type EvalDigestFileOp,
  type EvalDigestStep,
  type EvalRun,
  evalDigestSchema,
  evalRunSchema,
} from '../../lib/eval-schema'

/**
 * A run's digest (`digest.json`): what stays of it long term. Most of a run is noise (the stream
 * log, the agent's folder, full tool inputs and outputs); the flow of tool calls, which files they
 * touched, success and errors, cost and the checks' verdict is what later comparisons need. The
 * runner writes it with every run file; a run without one (recorded earlier) gets it when first
 * read. Compaction (`compactRun`) deletes the rest.
 */

export const RUN_FILE = 'run.json'
export const DIGEST_FILE = 'digest.json'
/** What a task's `post_run` commands write: survives compaction. */
export const ARTIFACTS_DIR = 'artifacts'
/** What compaction deletes; anything else in a run's folder (`artifacts/`) stays. `delegates`: subagents' logs. */
const BULKY = [RUN_FILE, 'log.jsonl', 'work', 'delegates'] as const

const MAX_LINE = 160
const MAX_DETAIL = 200
/** Failed checks kept by name: a broken part can fail a hundred probes; the first ones say enough */
const MAX_FAILED = 20
const MAX_SUMMARY = 120
/** A subagent's brief and final message as a digest keeps them (the judge reads them there) */
const MAX_DELEGATE_TEXT = 4000

function cutLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

/** The first line that says something: code fences and empty lines skipped. */
function firstLine(text: string): string {
  const line = text.split('\n').find((l) => l.trim() && !/^\s*```/.test(l)) ?? ''
  return line.replace(/<\/?tool_use_error>/g, '').trim()
}

/** `[VALIDATION_ERROR] Step "x" ...` gives code `VALIDATION_ERROR` and the rest. */
function errorOf(output: string): { error: string; code?: string } {
  const line = firstLine(output)
  const coded = /^\[([A-Z][A-Z0-9_]{2,})\]\s*(.*)$/.exec(line)
  if (coded) return { code: coded[1], error: cutLine(coded[2] || line, MAX_LINE) }
  return { error: cutLine(line || '(no output)', MAX_LINE) }
}

/** The folder the agent worked in: recorded, or the `mcp-eval-*` folder its paths name (older runs). */
export function workDirOf(run: Pick<EvalRun, 'work_dir' | 'tool_calls'>): string | null {
  if (run.work_dir) return run.work_dir
  for (const call of run.tool_calls) {
    const m = /(\/[^\s"']*\/mcp-eval-[A-Za-z0-9]+)(?=[/"'\s]|$)/.exec(JSON.stringify(call.input ?? ''))
    if (m) return m[1]
  }
  return null
}

/** Relative to the run's folder where possible; outside paths stay absolute. */
function relative(file: string, workDir: string | null): string {
  if (!workDir) return file
  const abs = path.resolve(workDir, file)
  const rel = path.relative(workDir, abs)
  if (rel === '') return '.'
  const outside = rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)
  return outside ? abs : rel
}

const SHELL_TOOLS = new Set([
  'bash',
  'shell',
  'terminal',
  'run_command',
  'execute_command',
  'exec',
  'run_shell_command',
])

function str(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null
}

/** The static folder part of a glob pattern: `src/**\/*.ts` is `src`. */
function globBase(pattern: string): string {
  const parts = pattern.split('/')
  const i = parts.findIndex((p) => /[*?[{]/.test(p))
  return (i < 0 ? parts.slice(0, -1) : parts.slice(0, i)).join('/') || '.'
}

/** What a shell step does with its path inputs and outputs. */
function inputOp(category: string): EvalDigestFileOp | null {
  switch (category) {
    case 'search':
      return 'search'
    case 'find':
      return 'list'
    case 'edit':
      return 'edit'
    case 'delete':
    case 'move':
      return 'delete'
    case 'navigate':
    case 'print':
      return null
    default:
      return 'read'
  }
}

function outputOp(category: string): EvalDigestFileOp {
  if (category === 'delete') return 'delete'
  if (category === 'edit') return 'edit'
  return 'write'
}

function targetPath(t: Target): string | null {
  if (t.kind === 'path') return t.resolved || t.path
  if (t.kind === 'matching') {
    const base = t.resolved || t.path
    return t.patterns.length === 1 ? `${base}/${t.recursive ? '**/' : ''}${t.patterns[0]}` : base
  }
  return null
}

/**
 * Files of a shell command, as shlens reads it. A command that works on the files another one lists
 * (`rg -l x src | xargs sed -i ...`, `find src -exec rm {} +`) works on what that one looked through.
 */
export function shellFiles(
  command: string,
  workDir: string | null,
): { summary: string; files: { path: string; op: EvalDigestFileOp }[] } {
  let flow: ReturnType<typeof parseShell>
  try {
    flow = parseShell(command, workDir ?? undefined)
  } catch {
    // shlens never throws on a command, but a digest must never fail on one either
    return { summary: cutLine(command, MAX_SUMMARY), files: [] }
  }
  const steps = flow.steps()
  const byId = new Map(steps.map((s) => [s.id, s]))
  const out: { path: string; op: EvalDigestFileOp }[] = []
  const add = (p: string | null, op: EvalDigestFileOp | null) => {
    if (p && op) out.push({ path: relative(p, workDir), op })
  }
  const pathInputs = (s: ShellStep | undefined) =>
    (s?.op?.inputs ?? []).map(targetPath).filter((p): p is string => p !== null)
  for (const step of steps) {
    const op = step.op
    if (!op) continue
    const inputs = op.inputs.map(targetPath).filter((p): p is string => p !== null)
    const outputs = op.outputs.map(targetPath).filter((p): p is string => p !== null)
    if (op.category === 'move') {
      for (const p of inputs) add(p, 'delete')
      for (const p of outputs) if (!inputs.includes(p)) add(p, 'write')
      continue
    }
    for (const p of inputs) add(p, inputOp(op.category))
    for (const p of outputs) add(p, outputOp(op.category))
    // `ls`, `find` without a folder: the folder they run in
    if (op.category === 'find' && inputs.length === 0) add(step.cwd ?? workDir ?? '.', 'list')
    // Works on a list another step made: that step's folders
    if ((op.category === 'edit' || op.category === 'delete') && inputs.length === 0 && outputs.length === 0) {
      const inner = [...step.blocks].reverse().find((b) => b.kind === 'inner')
      const from =
        step.condition.kind === 'pipe'
          ? byId.get(step.condition.from)
          : inner?.kind === 'inner'
            ? byId.get(inner.of)
            : undefined
      for (const p of pathInputs(from)) add(p, outputOp(op.category))
    }
  }
  return { summary: cutLine(flow.summary(), MAX_SUMMARY), files: dedupe(out) }
}

function dedupe(files: { path: string; op: EvalDigestFileOp }[]) {
  const seen = new Set<string>()
  return files.filter((f) => {
    const key = `${f.op}\u0000${f.path}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/** A short label for a call that is not a shell command: its short scalar inputs. */
function inputLabel(input: unknown): string | undefined {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return undefined
  const parts: string[] = []
  for (const [key, value] of Object.entries(input)) {
    if (typeof value === 'string') parts.push(`${key}: ${cutLine(value, 40)}`)
    else if (typeof value === 'number' || typeof value === 'boolean') parts.push(`${key}: ${value}`)
    else if (Array.isArray(value) && value.every((v) => typeof v === 'string' || typeof v === 'number')) {
      parts.push(`${key}: ${cutLine(value.join(', '), 40)}`)
    }
    // Objects (a whole recipe) say nothing in one line
  }
  return parts.length ? cutLine(parts.join(' · '), MAX_SUMMARY) : undefined
}

const ACP_KIND_OP: Record<string, EvalDigestFileOp> = {
  read: 'read',
  edit: 'edit',
  delete: 'delete',
  move: 'write',
  search: 'search',
}

/** What a call did to which files, and a one-line summary. */
export function describeCall(
  call: Pick<EvalRun['tool_calls'][number], 'name' | 'input' | 'kind' | 'locations'>,
  workDir: string | null,
): Pick<EvalDigestStep, 'summary' | 'files' | 'shell'> {
  const name = toolName(call.name)
  const input = (call.input && typeof call.input === 'object' ? call.input : {}) as Record<string, unknown>
  // A tool of an MCP server (`mcp__docs__grep`) is never the agent's own Grep or shell
  const lower = /^mcp__/.test(call.name) ? '' : name.toLowerCase()
  const file = (p: string | null, op: EvalDigestFileOp) => (p ? [{ path: relative(p, workDir), op }] : [])
  const command = str(input.command) ?? (Array.isArray(input.command) ? input.command.join(' ') : null)
  if ((SHELL_TOOLS.has(lower) || call.kind === 'execute') && command) {
    const { summary, files } = shellFiles(command, workDir)
    return { shell: true, summary: summary || cutLine(command, MAX_SUMMARY), ...(files.length ? { files } : {}) }
  }
  const at = str(input.file_path) ?? str(input.notebook_path) ?? str(input.path)
  let files: { path: string; op: EvalDigestFileOp }[] = []
  let summary: string | undefined
  switch (lower) {
    case 'read':
      files = file(at, 'read')
      break
    case 'edit':
    case 'multiedit':
    case 'notebookedit':
      files = file(at, 'edit')
      break
    case 'write':
      files = file(at, 'write')
      break
    case 'grep': {
      const pattern = str(input.pattern)
      files = file(at ?? workDir ?? '.', 'search')
      summary = cutLine(`search for \`${pattern ?? ''}\`${str(input.glob) ? ` in ${input.glob}` : ''}`, MAX_SUMMARY)
      break
    }
    case 'glob': {
      const pattern = str(input.pattern) ?? '*'
      const base = globBase(pattern)
      files = file(at ? (base === '.' ? at : path.join(at, base)) : base, 'list')
      summary = cutLine(`find \`${pattern}\``, MAX_SUMMARY)
      break
    }
    case 'ls':
      files = file(at ?? workDir ?? '.', 'list')
      break
  }
  // Another agent's file tools: the locations it named, by the kind of the call
  if (files.length === 0 && call.locations?.length && call.kind && ACP_KIND_OP[call.kind]) {
    files = call.locations.flatMap((p) => file(p, ACP_KIND_OP[call.kind as string]))
  }
  if (!summary) summary = files.length === 1 ? files[0].path : inputLabel(call.input)
  return { ...(summary ? { summary } : {}), ...(files.length ? { files: dedupe(files) } : {}) }
}

function cutText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

function stepOf(call: EvalRun['tool_calls'][number], workDir: string | null): EvalDigestStep {
  const ok = call.status !== 'failed'
  return {
    turn: call.turn,
    tool: toolName(call.name),
    ok,
    ...(ok ? {} : errorOf(call.output)),
    output_chars: toolOutputCharCount(call.output),
    ...(call.duration_ms !== undefined ? { duration_ms: call.duration_ms } : {}),
    ...describeCall(call, workDir),
  }
}

/**
 * Most subagents working at once, from their start and end times (milliseconds). At the same
 * moment ends come first (one taking over from another isn't parallel), then subagents that
 * started and ended in it (they were working, if only briefly), then starts.
 */
export function maxParallel(delegates: readonly Pick<EvalDelegate, 'started_at' | 'ended_at'>[]): number {
  // [time, order at that time]: 0 an end, 1 a subagent that started and ended then, 2 a start
  const events: [number, 0 | 1 | 2][] = []
  for (const d of delegates) {
    if (!d.started_at) continue
    const start = Date.parse(d.started_at)
    const end = d.ended_at ? Date.parse(d.ended_at) : Number.POSITIVE_INFINITY
    if (end === start) events.push([start, 1])
    else events.push([start, 2], [end, 0])
  }
  events.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  let now = 0
  let most = 0
  for (const [, kind] of events) {
    if (kind === 0) now--
    else if (kind === 2) now++
    // A blip counts while it lasts, then is gone again
    most = Math.max(most, kind === 1 ? now + 1 : now)
  }
  return most
}

/** The delegation metrics and what the judge reads of each subagent. */
export function delegationDigest(delegates: readonly EvalDelegate[]): EvalDigestDelegation {
  return {
    count: delegates.length,
    max_parallel: maxParallel(delegates),
    brief_chars: delegates.reduce((sum, d) => sum + d.brief.length, 0),
    sub_duration_ms: delegates.reduce((sum, d) => sum + d.duration_ms, 0),
    delegates: delegates.map((d) => ({
      id: d.id,
      ...(d.label ? { label: d.label } : {}),
      turn: d.turn,
      status: d.status,
      ...(d.stopped ? { stopped: d.stopped } : {}),
      duration_ms: d.duration_ms,
      cost_usd: d.cost_usd,
      brief: cutText(d.brief, MAX_DELEGATE_TEXT),
      brief_chars: d.brief.length,
      final_text: cutText(d.final_text, MAX_DELEGATE_TEXT),
      tool_calls: d.tool_calls.length,
      failed_calls: d.tool_calls.filter((c) => c.status === 'failed').length,
    })),
  }
}

export function makeDigest(run: EvalRun): EvalDigest {
  const workDir = workDirOf(run)
  const failed = run.checks.filter((c) => !c.pass)
  // A subagent's calls count with the run's (metrics, files touched), marked, in the request it was asked for in
  const delegated = (run.delegates ?? []).flatMap((d) =>
    d.tool_calls.map((call): EvalDigestStep => ({ ...stepOf(call, workDir), turn: d.turn, delegate: d.id })),
  )
  return {
    format: 1,
    experiment_id: run.experiment_id,
    task_id: run.task_id,
    server_id: run.server_id,
    variant_id: run.variant_id,
    repeat: run.repeat,
    run_hash: run.run_hash,
    check_hash: run.check_hash,
    status: run.status,
    stopped: run.stopped,
    ...(run.error ? { error: run.error.slice(0, 1500) } : {}),
    started_at: run.started_at,
    duration_ms: run.duration_ms,
    agent: run.agent,
    server: run.server,
    usage: run.usage,
    cost_usd: run.cost_usd,
    turns: run.turns.length,
    checks: {
      passed: run.checks.length - failed.length,
      total: run.checks.length,
      failed: failed.slice(0, MAX_FAILED).map((c) => ({
        name: cutLine(c.name, MAX_LINE),
        ...(c.detail ? { detail: cutLine(c.detail, MAX_DETAIL) } : {}),
      })),
    },
    // By request: the run's own calls of a request, then those of the subagents asked for in it
    steps: [...run.tool_calls.map((call) => stepOf(call, workDir)), ...delegated].sort((a, b) => a.turn - b.turn),
    ...(run.delegates ? { delegation: delegationDigest(run.delegates) } : {}),
  }
}

async function writeJson(file: string, value: unknown): Promise<void> {
  // Several readers may write the same digest at once (the runner, the web UI): each its own tmp
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
  await fs.writeFile(tmp, `${JSON.stringify(value)}\n`)
  await fs.rename(tmp, file)
}

/** Whether a run's `artifacts/` is a real folder: a link to one (elsewhere on disk) doesn't count. */
export async function isArtifactsFolder(dir: string): Promise<boolean> {
  const stat = await fs.lstat(path.join(dir, ARTIFACTS_DIR)).catch(() => null)
  return Boolean(stat?.isDirectory())
}

/**
 * The files in a run's `artifacts/` (null: no such folder, its post_run never ran): plain files
 * with plain names only, no folders or links, by name.
 */
export async function listArtifacts(dir: string): Promise<EvalArtifact[] | null> {
  const folder = path.join(dir, ARTIFACTS_DIR)
  if (!(await isArtifactsFolder(dir))) return null
  let names: string[]
  try {
    names = await fs.readdir(folder)
  } catch {
    return null
  }
  // lstat decides, not the dirent type (DT_UNKNOWN on some file systems)
  const files = names.filter(isArtifactName).sort()
  const out: EvalArtifact[] = []
  for (const name of files) {
    const stat = await fs.lstat(path.join(folder, name)).catch(() => null)
    if (stat?.isFile()) out.push({ name, bytes: stat.size, type: artifactType(name) })
  }
  return out
}

/** The artifact fields of a digest: the folder as it is, and the last post_run error, if any. */
async function artifactFields(
  dir: string,
  error: string | undefined,
): Promise<Pick<EvalDigest, 'artifacts' | 'artifacts_error'>> {
  const artifacts = await listArtifacts(dir)
  return { ...(artifacts ? { artifacts } : {}), ...(error ? { artifacts_error: error.slice(0, 1500) } : {}) }
}

/** The post_run error a digest on disk has: a run file written again (grading) keeps it. */
async function previousArtifactsError(dir: string): Promise<string | undefined> {
  try {
    const raw = JSON.parse(await fs.readFile(path.join(dir, DIGEST_FILE), 'utf8')) as { artifacts_error?: unknown }
    return typeof raw.artifacts_error === 'string' ? raw.artifacts_error : undefined
  } catch {
    return undefined
  }
}

export async function writeDigest(dir: string, run: EvalRun): Promise<EvalDigest> {
  const digest = { ...makeDigest(run), ...(await artifactFields(dir, await previousArtifactsError(dir))) }
  await writeJson(path.join(dir, DIGEST_FILE), digest)
  return digest
}

/**
 * After a run's post_run commands: its digest lists the artifacts now in its folder and the error
 * (none: the commands went through). Works on compacted runs too. Null: the run has no digest.
 */
export async function recordArtifacts(dir: string, error: string | null): Promise<EvalDigest | null> {
  const digest = await readDigest(dir)
  if (!digest) return null
  const { artifacts: _a, artifacts_error: _e, ...rest } = digest
  const next: EvalDigest = { ...rest, ...(await artifactFields(dir, error ?? undefined)) }
  await writeJson(path.join(dir, DIGEST_FILE), next)
  return next
}

async function mtime(file: string): Promise<number | null> {
  return fs.stat(file).then(
    (s) => s.mtimeMs,
    () => null,
  )
}

/**
 * A run's digest: from `digest.json`, or made from `run.json` when there is none or the run file
 * is newer (written by an older RepoDeck), and saved. Null: not run.
 *
 * A digest without a run file is compacted, whatever its `compacted_at` says: the runner always
 * writes the run file first, so only compaction leaves a digest alone. That also holds when a
 * reader wrote a digest from the run file while it was being compacted.
 */
export async function readDigest(dir: string): Promise<EvalDigest | null> {
  const digestFile = path.join(dir, DIGEST_FILE)
  const runFile = path.join(dir, RUN_FILE)
  // Twice at most: the run file may go (compaction) between looking and reading
  for (let attempt = 0; attempt < 2; attempt++) {
    const [runTime, digestTime] = await Promise.all([mtime(runFile), mtime(digestFile)])
    if (digestTime !== null && (runTime === null || runTime <= digestTime)) {
      let digest: EvalDigest | null = null
      try {
        digest = evalDigestSchema.parse(JSON.parse(await fs.readFile(digestFile, 'utf8')))
      } catch (err) {
        if (runTime === null)
          throw new Error(`${digestFile}: ${err instanceof Error ? err.message : String(err)}`, { cause: err })
      }
      if (digest) {
        if (runTime === null && !digest.compacted_at)
          return { ...digest, compacted_at: new Date(digestTime).toISOString() }
        return digest
      }
    }
    if (runTime === null) return null
    const run = await readFullRun(dir)
    if (run) {
      const digest = await writeDigest(dir, run)
      // Compacted meanwhile: the digest just written stands alone now
      if ((await mtime(runFile)) === null) return { ...digest, compacted_at: new Date().toISOString() }
      return digest
    }
  }
  return null
}

/** The full run file, null when not run or compacted. */
export async function readFullRun(dir: string): Promise<EvalRun | null> {
  let text: string
  try {
    text = await fs.readFile(path.join(dir, RUN_FILE), 'utf8')
  } catch {
    return null
  }
  return evalRunSchema.parse(JSON.parse(text))
}

/** Bytes under a path, one entry at a time; what can't be read counts as nothing (it's a size shown). */
async function sizeOf(target: string): Promise<number> {
  const stat = await fs.lstat(target).catch(() => null)
  if (!stat) return 0
  if (!stat.isDirectory()) return stat.size
  const entries = await fs.readdir(target).catch(() => [])
  let total = 0
  for (const e of entries) total += await sizeOf(path.join(target, e))
  return total
}

/** What compacting a run would free, in bytes (0: nothing left to delete). */
export async function compactableBytes(dir: string): Promise<number> {
  let total = 0
  for (const f of BULKY) total += await sizeOf(path.join(dir, f))
  return total
}

/**
 * Deletes a run's bulk (`run.json`, `log.jsonl`, `work/`) and keeps its digest, marked as
 * compacted. The run counts as before but can't be graded again. Returns the bytes freed.
 */
export async function compactRun(dir: string): Promise<number> {
  const digest = await readDigest(dir)
  if (!digest) return 0
  const bytes = await compactableBytes(dir)
  if (!digest.compacted_at)
    await writeJson(path.join(dir, DIGEST_FILE), { ...digest, compacted_at: new Date().toISOString() })
  // The digest first: a run is never left without both
  for (const f of BULKY) await fs.rm(path.join(dir, f), { recursive: true, force: true })
  return bytes
}

/** Days a run keeps its full files before automatic compaction; `REPODECK_EVAL_KEEP_DAYS`, 0: never. */
export const DEFAULT_KEEP_DAYS = 14

export function keepDays(): number {
  const raw = process.env.REPODECK_EVAL_KEEP_DAYS
  if (raw === undefined || raw.trim() === '') return DEFAULT_KEEP_DAYS
  const days = Number(raw)
  if (!Number.isFinite(days) || days < 0)
    throw new Error(`REPODECK_EVAL_KEEP_DAYS must be a number of days (0: never), not "${raw}"`)
  return days
}
