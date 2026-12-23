import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { EvalExperimentResults, EvalRunJudging, EvalSyncSnapshot } from '../../lib/eval-results-types'
import type { EvalRun } from '../../lib/eval-schema'
import { formatBytes, isArtifactName } from '../../lib/eval-artifacts'
import {
  isSyncTarget,
  RUNS_DIR,
  scrubText,
  SNAPSHOT_FILE,
  syncAgentLabel,
  syncFolderName,
  syncJudgeLabel,
  syncRunPath,
} from '../../lib/eval-sync'
import { getCacheDir } from '../config'
import { computeExperimentResults, experimentFiles, listEvalExperiments, runJudgmentsIn } from '../eval-results'
import { listLocalRepoPaths } from '../workspaces'
import { ARTIFACTS_DIR, readFullRun } from './digest'

/**
 * `eval sync` (docs/evals.md, "Remote"): copies what the read-only Evals tab of a server needs into
 * a local staging folder, then rsync sends that folder over SSH. Per experiment: `snapshot.json`
 * (the results as computed here, prompts, judgments) and per run its digest, its run file (without
 * the local work folder) and its artifacts. Not sent: `log.jsonl`, `work/`, task folders, check
 * scripts, environments, command lines (agents and judges by type and model only), the judges'
 * batch folders. Everything written goes through `scrubText` (home folder, secret shapes).
 */

export const DEFAULT_SYNC_TARGET = 'phil65-cloud:/opt/repodeck/eval-sync'

export function syncTarget(): string {
  return process.env.REPODECK_EVAL_SYNC_TARGET?.trim() || DEFAULT_SYNC_TARGET
}

export function stagingDir(): string {
  return path.join(getCacheDir(), 'eval-sync')
}

export interface SyncExperiment {
  repoKey: string
  /** `evals/<name>.yaml` */
  file: string
  /** On disk */
  experimentFile: string
}

/**
 * The experiments to sync: the given files (each in a workspace repo's `evals/`), or all
 * experiments of the workspace that can be read now.
 */
export async function findSyncExperiments(files: readonly string[]): Promise<SyncExperiment[]> {
  const repos = await listLocalRepoPaths()
  if (files.length === 0) {
    const byKey = new Map(repos.map((r) => [r.repoKey, r.path]))
    return (await listEvalExperiments()).flatMap((r) => {
      const repoPath = byKey.get(r.repoKey)
      return repoPath && !r.problem
        ? [{ repoKey: r.repoKey, file: r.file, experimentFile: path.join(repoPath, r.file) }]
        : []
    })
  }
  const out: SyncExperiment[] = []
  for (const f of files) {
    const abs = path.resolve(f)
    const repo = repos.filter((r) => abs.startsWith(r.path + path.sep)).sort((a, b) => b.path.length - a.path.length)[0]
    if (!repo) throw new Error(`${f}: not in a repo of the workspace`)
    const file = path.relative(repo.path, abs).split(path.sep).join('/')
    if (!(await experimentFiles(repo.path)).includes(file))
      throw new Error(`${f}: not an experiment file in ${repo.repoKey}'s evals/`)
    out.push({ repoKey: repo.repoKey, file, experimentFile: abs })
  }
  return out
}

/** The experiment's folder in the staging (and the synced) folder: `<repo>/<file>`. */
export function experimentFolder(repoKey: string, file: string): string {
  return path.join(syncFolderName(repoKey), syncFolderName(path.basename(file)))
}

/** Writes a file only when its content differs: rsync's size-and-time check stays quiet. */
async function writeIfChanged(file: string, content: string): Promise<boolean> {
  const before = await fs.readFile(file, 'utf8').catch(() => null)
  if (before === content) return false
  await fs.mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
  await fs.writeFile(tmp, content)
  await fs.rename(tmp, file)
  return true
}

/** Copies a plain file when its size or time differ, keeping its time. */
async function copyIfChanged(from: string, to: string): Promise<boolean> {
  const [src, dst] = await Promise.all([fs.lstat(from).catch(() => null), fs.stat(to).catch(() => null)])
  if (!src?.isFile()) return false
  if (dst && dst.size === src.size && Math.floor(dst.mtimeMs) === Math.floor(src.mtimeMs)) return false
  await fs.mkdir(path.dirname(to), { recursive: true })
  await fs.copyFile(from, to)
  await fs.utimes(to, src.atime, src.mtime)
  return true
}

/** Removes files under `dir` that `keep` (relative paths) doesn't name, then empty folders. */
async function removeOthers(dir: string, keep: ReadonlySet<string>): Promise<number> {
  let removed = 0
  const walk = async (rel: string): Promise<boolean> => {
    const entries = await fs.readdir(path.join(dir, rel), { withFileTypes: true }).catch(() => [])
    let empty = true
    for (const e of entries) {
      const child = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) {
        if (await walk(child)) await fs.rmdir(path.join(dir, child)).catch(() => {})
        else empty = false
      } else if (keep.has(child)) {
        empty = false
      } else {
        await fs.rm(path.join(dir, child), { force: true })
        removed++
      }
    }
    return empty
  }
  await walk('')
  return removed
}

/** JSON as it leaves the machine: home folder and secret shapes scrubbed (`scrubText`). */
const json = (value: unknown) => scrubText(`${JSON.stringify(value, null, 2)}\n`, os.homedir())

/**
 * The results without command lines: agents and the judge by type and model (their arguments
 * can carry secrets), an overrides file by its name only.
 */
function safeResults(
  results: EvalExperimentResults,
  plan: Awaited<ReturnType<typeof computeExperimentResults>>['plan'],
): EvalExperimentResults {
  const agents = new Map(plan.experiment.variants.map((v) => [v.variant_id, v.agent]))
  const judge = plan.experiment.judge?.agent
  return {
    ...results,
    servers: results.servers.map((s) => ({ ...s, overrides: s.overrides ? path.basename(s.overrides) : null })),
    variants: results.variants.map((v) => {
      const agent = agents.get(v.id)
      return { ...v, label: agent ? syncAgentLabel(agent) : v.id }
    }),
    judge: results.judge ? { ...results.judge, label: judge ? syncAgentLabel(judge) : 'judge' } : null,
  }
}

export interface StageResult {
  repoKey: string
  file: string
  experimentId: string
  /** Relative to the staging folder */
  folder: string
  runs: number
  artifacts: number
  /** Files written or copied, and removed, in the staging folder */
  changed: number
  removed: number
}

/** Brings an experiment's folder in the staging folder up to date. `digestsOnly`: no run files. */
export async function stageExperiment(
  exp: SyncExperiment,
  staging: string,
  options: { now?: Date; digestsOnly?: boolean } = {},
): Promise<StageResult> {
  const now = options.now ?? new Date()
  const computed = await computeExperimentResults(exp.repoKey, exp.file, exp.experimentFile)
  const { plan, items } = computed
  const folder = experimentFolder(exp.repoKey, exp.file)
  const root = path.join(staging, folder)
  const keep = new Set<string>([SNAPSHOT_FILE])
  const judging: Record<string, EvalRunJudging> = {}
  const judgeTasks = new Map((computed.judgeTasks ?? []).map((t) => [t.taskId, t]))
  let changed = 0
  let runs = 0
  let artifacts = 0

  for (const { planned, run: digest } of items) {
    if (!digest) continue
    const rel = syncRunPath({
      taskId: planned.task.task.task_id,
      serverId: planned.server.id,
      variantId: planned.variantId,
      repeat: planned.repeat,
    })
    if (!rel) continue
    const runDir = path.join(root, RUNS_DIR, rel)
    runs++
    keep.add(`${RUNS_DIR}/${rel}/digest.json`)
    if (await writeIfChanged(path.join(runDir, 'digest.json'), json(digest))) changed++
    const full = options.digestsOnly ? null : await readFullRun(planned.dir).catch(() => null)
    if (full) {
      // The folder the agent worked in is a local path: not needed to show the run
      const { work_dir: _, ...rest } = full
      keep.add(`${RUNS_DIR}/${rel}/run.json`)
      if (await writeIfChanged(path.join(runDir, 'run.json'), json(rest satisfies Omit<EvalRun, 'work_dir'>))) changed++
    }
    for (const a of digest.artifacts ?? []) {
      if (!isArtifactName(a.name)) continue
      const from = path.join(planned.dir, ARTIFACTS_DIR, a.name)
      if (!(await fs.lstat(from).catch(() => null))?.isFile()) continue
      keep.add(`${RUNS_DIR}/${rel}/${ARTIFACTS_DIR}/${a.name}`)
      artifacts++
      if (await copyIfChanged(from, path.join(runDir, ARTIFACTS_DIR, a.name))) changed++
    }
    judging[rel] = computed.judgeProblem
      ? { judgments: [], judgeScore: null, judgeScale: null, judgeProblem: computed.judgeProblem }
      : runJudgmentsIn(judgeTasks.get(planned.task.task.task_id), digest, syncJudgeLabel)
  }

  const syncedAt = now.toISOString()
  const results = safeResults(computed.results, plan)
  const snapshot: EvalSyncSnapshot = {
    format: 1,
    syncedAt,
    repoKey: exp.repoKey,
    file: exp.file,
    results: { ...results, ref: { ...results.ref, syncedAt } },
    prompts: Object.fromEntries(
      [...new Map(plan.runs.map((r) => [r.task.task.task_id, r.task.task])).values()].map((t) => [
        t.task_id,
        [t.initial_prompt, ...t.turns],
      ]),
    ),
    judging,
  }
  await writeIfChanged(path.join(root, SNAPSHOT_FILE), json(snapshot))
  changed++
  const removed = await removeOthers(root, keep)
  return {
    repoKey: exp.repoKey,
    file: exp.file,
    experimentId: plan.experiment.experiment_id,
    folder,
    runs,
    artifacts,
    changed,
    removed,
  }
}

/**
 * After a full sync: experiment folders of the staging folder that weren't staged now go only
 * when their file is gone from a repo of the workspace. One that can't be read now (a YAML error)
 * or whose repo isn't found (an unmounted disk) stays, and so does what was sent of it.
 */
export async function pruneStaging(
  staging: string,
  staged: readonly string[],
  onKept: (line: string) => void = () => {},
): Promise<string[]> {
  const keep = new Set(staged.map((f) => f.split(path.sep).join('/')))
  const repos = new Map((await listLocalRepoPaths()).map((r) => [r.repoKey, r.path]))
  const gone: string[] = []
  for (const repo of await fs.readdir(staging, { withFileTypes: true }).catch(() => [])) {
    if (!repo.isDirectory()) continue
    for (const exp of await fs.readdir(path.join(staging, repo.name), { withFileTypes: true }).catch(() => [])) {
      const rel = `${repo.name}/${exp.name}`
      if (keep.has(rel)) continue
      let sent: { repoKey?: unknown; file?: unknown } | null = null
      try {
        sent = JSON.parse(await fs.readFile(path.join(staging, rel, SNAPSHOT_FILE), 'utf8'))
      } catch {
        // Not a snapshot of ours: goes
      }
      if (sent && typeof sent.repoKey === 'string' && typeof sent.file === 'string') {
        const repoPath = repos.get(sent.repoKey)
        const exists = repoPath
          ? await fs.stat(path.join(repoPath, sent.file)).then(
              () => true,
              () => false,
            )
          : true
        if (exists) {
          onKept(
            `kept ${sent.repoKey} ${sent.file}: ${repoPath ? "can't be read now" : 'its repo is not in the workspace'}`,
          )
          continue
        }
      }
      await fs.rm(path.join(staging, rel), { recursive: true, force: true })
      gone.push(rel)
    }
    if ((await fs.readdir(path.join(staging, repo.name)).catch(() => [])).length === 0)
      await fs.rmdir(path.join(staging, repo.name)).catch(() => {})
  }
  return gone
}

export interface RsyncOptions {
  dryRun?: boolean
  /** Only these experiment folders (relative to the staging folder); else all, and what the staging folder lacks goes */
  folders?: readonly string[]
  onLine?: (line: string) => void
  timeoutMs?: number
}

/** Per file: what changes (`>f` sent, `*deleting`), its size, its path. */
const OUT_FORMAT = '%i %l %n'

/** What rsync sent (or would send) per experiment folder: files and bytes sent, files deleted. */
export function summarizeRsync(lines: readonly string[]): {
  folders: Map<string, { sent: number; bytes: number; deleted: number }>
  other: string[]
} {
  const folders = new Map<string, { sent: number; bytes: number; deleted: number }>()
  const other: string[] = []
  for (const line of lines) {
    const m = /^(\S+)\s+(\d+) (.*)$/.exec(line)
    if (!m) {
      if (line.trim()) other.push(line)
      continue
    }
    const [, change, size, name] = m as unknown as [string, string, string, string]
    const sent = change.startsWith('>f') || change.startsWith('<f')
    const deleted = change === '*deleting'
    if (!sent && !deleted) continue
    const folder = name.split('/').slice(0, 2).join('/')
    const f = folders.get(folder) ?? { sent: 0, bytes: 0, deleted: 0 }
    if (sent) {
      f.sent++
      f.bytes += Number(size)
    } else {
      f.deleted++
    }
    folders.set(folder, f)
  }
  return { folders, other }
}

/**
 * The rsync call: `-rtc` (times kept, files compared by checksum, so a sync sends only what changed), files readable by the
 * app's user, `--delete-delay` within what is sent, `--delay-updates` so a snapshot and its runs land
 * together. SSH in batch mode: a missing key fails instead of asking for a password.
 */
export function rsyncArgs(
  staging: string,
  target: string,
  options: Pick<RsyncOptions, 'dryRun' | 'folders'> = {},
): string[] {
  if (!isSyncTarget(target)) throw new Error(`not a sync target: "${target}" (an absolute folder or [user@]host:/path)`)
  if (options.folders && options.folders.length === 0) throw new Error('no experiment folder to send')
  // -s: paths reach the remote side as they are, not split or expanded by its shell
  // -c: by content, not size and time: a snapshot rewritten within the second of the last sync has
  // the same size and (to rsync) the same time, and would be skipped
  const args = [
    '-rtc',
    '-s',
    '--delete-delay',
    '--delay-updates',
    '--chmod=D755,F644',
    '-e',
    'ssh -o BatchMode=yes -o ConnectTimeout=15',
    `--out-format=${OUT_FORMAT}`,
  ]
  if (options.dryRun) args.push('--dry-run')
  const dest = target.endsWith('/') ? target : `${target}/`
  if (options.folders) {
    // `staging/./repo/exp`: -R recreates `repo/exp` at the target, --delete stays inside it
    args.push('--relative', '--', ...options.folders.map((f) => `${staging}/./${f.split(path.sep).join('/')}`), dest)
  } else {
    args.push('--', `${staging}/`, dest)
  }
  return args
}

export async function rsyncStaging(
  staging: string,
  target: string,
  options: RsyncOptions = {},
): Promise<{ code: number; output: string[] }> {
  const args = rsyncArgs(staging, target, options)
  const output: string[] = []
  return new Promise((resolve, reject) => {
    const child = spawn('rsync', args, { stdio: ['ignore', 'pipe', 'pipe'] })
    const timer = setTimeout(() => child.kill('SIGTERM'), options.timeoutMs ?? 10 * 60_000)
    // One partial line per stream: a warning on stderr must not land inside a line of stdout
    const rest = { stdout: '', stderr: '' }
    const reader = (stream: 'stdout' | 'stderr') => (chunk: Buffer) => {
      const lines = (rest[stream] + chunk.toString()).split('\n')
      rest[stream] = lines.pop() ?? ''
      for (const line of lines) {
        output.push(line)
        options.onLine?.(line)
      }
    }
    child.stdout.on('data', reader('stdout'))
    child.stderr.on('data', reader('stderr'))
    child.on('error', (err) => {
      clearTimeout(timer)
      reject(new Error(`rsync: ${err.message} (is rsync installed?)`))
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      for (const tail of [rest.stdout, rest.stderr]) {
        if (!tail) continue
        output.push(tail)
        options.onLine?.(tail)
      }
      resolve({ code: code ?? 1, output })
    })
  })
}

export interface SyncOptions {
  dryRun?: boolean
  /** Digests and artifacts, no run files (no tool inputs and outputs) */
  digestsOnly?: boolean
  target?: string
  onLine?: (line: string) => void
}

/**
 * `eval sync [files...]`: stages the experiments, then sends them. With no files every experiment
 * of the workspace goes, and the server loses the ones that are gone here; with files only those
 * are sent (the rest on the server stays). `dryRun` stages (a local cache folder) and lists what
 * rsync would send, without sending.
 */
export async function syncExperiments(
  files: readonly string[],
  options: SyncOptions = {},
): Promise<{ staged: StageResult[]; code: number }> {
  const log = options.onLine ?? (() => {})
  const experiments = await findSyncExperiments(files)
  // Nothing found (a wrong REPODECK_ROOT, an unmounted disk): a full sync must not empty the server
  if (files.length === 0 && experiments.length === 0) {
    throw new Error(
      'found no experiment in the workspace that can be read: nothing sent (check REPODECK_ROOT, or name the files)',
    )
  }
  const staging = stagingDir()
  await fs.mkdir(staging, { recursive: true })
  const release = await lockStaging(staging)
  try {
    const staged: StageResult[] = []
    const seen = new Map<string, string>()
    for (const exp of experiments) {
      const folder = experimentFolder(exp.repoKey, exp.file)
      const other = seen.get(folder)
      if (other) throw new Error(`${exp.repoKey} ${exp.file} and ${other} would share the folder ${folder}`)
      seen.set(folder, `${exp.repoKey} ${exp.file}`)
      const r = await stageExperiment(exp, staging, { digestsOnly: options.digestsOnly })
      staged.push(r)
      log(
        `staged ${r.repoKey} ${r.file}: ${r.runs} runs, ${r.artifacts} artifacts${r.changed > 1 ? `, ${r.changed - 1} files changed` : ''}${r.removed ? `, ${r.removed} removed` : ''}`,
      )
    }
    if (files.length === 0) {
      for (const gone of await pruneStaging(
        staging,
        staged.map((s) => s.folder),
        log,
      ))
        log(`no longer here, removed: ${gone}`)
    }
    if (files.length > 0 && staged.length === 0) return { staged, code: 0 }
    return { staged, code: await send(staging, staged, files.length > 0, options, log) }
  } finally {
    await release()
  }
}

/**
 * One sync at a time per staging folder (a job's `--sync` and a sync in a terminal): a lock file
 * with the pid; one of a process that is gone is taken over.
 */
async function lockStaging(staging: string): Promise<() => Promise<void>> {
  const lock = `${staging}.lock`
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await fs.writeFile(lock, String(process.pid), { flag: 'wx' })
      return () => fs.rm(lock, { force: true })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
      const pid = Number((await fs.readFile(lock, 'utf8').catch(() => '')).trim())
      let alive: boolean
      try {
        alive = Number.isInteger(pid) && pid > 0 && process.kill(pid, 0)
      } catch (e) {
        alive = (e as NodeJS.ErrnoException).code === 'EPERM'
      }
      if (alive) throw new Error(`another eval sync is running (pid ${pid}); try again when it is done`, { cause: err })
      await fs.rm(lock, { force: true })
    }
  }
  throw new Error(`can't take the sync lock ${lock}`)
}

async function send(
  staging: string,
  staged: StageResult[],
  partial: boolean,
  options: SyncOptions,
  log: (line: string) => void,
): Promise<number> {
  const target = options.target ?? syncTarget()
  log(`${options.dryRun ? 'would send' : 'sending'} to ${target}`)
  const { code, output } = await rsyncStaging(staging, target, {
    dryRun: options.dryRun,
    folders: partial ? staged.map((s) => s.folder) : undefined,
  })
  const { folders, other } = summarizeRsync(output)
  for (const line of other) log(`  ${line}`)
  for (const [folder, f] of [...folders].sort(([a], [b]) => a.localeCompare(b))) {
    const sent = f.sent ? `${f.sent} files (${formatBytes(f.bytes)})` : 'nothing'
    log(
      `  ${folder}: ${options.dryRun ? 'would send' : 'sent'} ${sent}${f.deleted ? `, ${f.deleted} ${options.dryRun ? 'would be ' : ''}deleted` : ''}`,
    )
  }
  if (code === 0 && folders.size === 0) log('  nothing changed')
  return code
}
