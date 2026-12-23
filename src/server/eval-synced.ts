import fs from 'node:fs/promises'
import path from 'node:path'
import type {
  EvalExperimentRef,
  EvalExperimentResults,
  EvalRunDetail,
  EvalSyncSnapshot,
} from '../lib/eval-results-types'
import { artifactType, isArtifactName } from '../lib/eval-artifacts'
import { experimentOverview, type EvalOverviewEntry } from '../lib/eval-overview'
import { evalDigestSchema, evalRunSchema } from '../lib/eval-schema'
import { RUNS_DIR, SNAPSHOT_FILE, syncRunPath, type SyncRunKey } from '../lib/eval-sync'
import { browserRun, type EvalArtifactFile } from './eval-results'

/**
 * The Evals tab of a server (`REPODECK_MIRROR=1`) reads what `eval sync` sent from a laptop
 * (docs/evals.md, "Remote"): `<REPODECK_EVALS_DIR>/<repo>/<file>/snapshot.json` and the runs beside
 * it. Read-only (the folder is mounted so); experiments are found by scanning the folder, and the
 * client names them by repo key and file, a run by its key, an artifact by a name its digest lists:
 * no path from the client is read.
 */

export function getSyncedEvalsDir(): string {
  return path.resolve(process.env.REPODECK_EVALS_DIR?.trim() || '/data/evals')
}

interface Found {
  /** The experiment's folder */
  dir: string
  snapshot: EvalSyncSnapshot
}

const cache = new Map<string, { mtimeMs: number; size: number; snapshot: EvalSyncSnapshot | null }>()

const isObject = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v)

/**
 * The shape the tab reads, checked down to what the overview and the tables index by: a snapshot
 * of another format (an older RepoDeck on the laptop) is left out instead of breaking the page.
 */
function isSnapshot(raw: unknown): raw is EvalSyncSnapshot {
  if (!isObject(raw)) return false
  const s = raw as Partial<EvalSyncSnapshot>
  const r = s.results as Partial<EvalExperimentResults> | undefined
  return (
    s.format === 1 &&
    typeof s.syncedAt === 'string' &&
    typeof s.repoKey === 'string' &&
    typeof s.file === 'string' &&
    isObject(r) &&
    isObject(r.ref) &&
    typeof r.experimentId === 'string' &&
    typeof r.serverName === 'string' &&
    Array.isArray(r.tasks) &&
    r.tasks.every((t) => isObject(t) && typeof t.id === 'string') &&
    Array.isArray(r.servers) &&
    r.servers.every(
      (v) => isObject(v) && typeof v.id === 'string' && Array.isArray(v.tools) && Array.isArray(v.toolsHashes),
    ) &&
    Array.isArray(r.variants) &&
    r.variants.every((v) => isObject(v) && typeof v.id === 'string') &&
    Array.isArray(r.runs) &&
    r.runs.every(
      (x) =>
        isObject(x) &&
        typeof x.taskId === 'string' &&
        typeof x.serverId === 'string' &&
        typeof x.variantId === 'string' &&
        typeof x.repeat === 'number' &&
        typeof x.state === 'string',
    ) &&
    isObject(s.prompts) &&
    isObject(s.judging)
  )
}

/** A snapshot file, parsed once per change; null: not one. */
async function readSnapshot(file: string): Promise<EvalSyncSnapshot | null> {
  const stat = await fs.lstat(file).catch(() => null)
  if (!stat?.isFile()) return null
  const hit = cache.get(file)
  if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.snapshot
  let snapshot: EvalSyncSnapshot | null = null
  try {
    const raw: unknown = JSON.parse(await fs.readFile(file, 'utf8'))
    snapshot = isSnapshot(raw) ? raw : null
  } catch {
    // Half written or not ours: left out
  }
  cache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, snapshot })
  return snapshot
}

/** Every synced experiment: `<root>/<repo>/<file>/snapshot.json`, real folders only (no links). */
async function findSnapshots(): Promise<Found[]> {
  const root = getSyncedEvalsDir()
  const out: Found[] = []
  const seen = new Set<string>()
  for (const repo of await fs.readdir(root, { withFileTypes: true }).catch(() => [])) {
    if (!repo.isDirectory() || repo.name.startsWith('.')) continue
    for (const exp of await fs.readdir(path.join(root, repo.name), { withFileTypes: true }).catch(() => [])) {
      if (!exp.isDirectory() || exp.name.startsWith('.')) continue
      const dir = path.join(root, repo.name, exp.name)
      const file = path.join(dir, SNAPSHOT_FILE)
      seen.add(file)
      const snapshot = await readSnapshot(file)
      if (snapshot) out.push({ dir, snapshot })
    }
  }
  // Experiments removed by a sync leave the cache too
  for (const file of cache.keys()) if (!seen.has(file)) cache.delete(file)
  // Directory order is the file system's: by repo and file, as a local RepoDeck lists them
  return out.sort(
    (a, b) => a.snapshot.repoKey.localeCompare(b.snapshot.repoKey) || a.snapshot.file.localeCompare(b.snapshot.file),
  )
}

async function findSnapshot(repoKey: string, file: string): Promise<Found> {
  const found = (await findSnapshots()).find((f) => f.snapshot.repoKey === repoKey && f.snapshot.file === file)
  if (!found) throw new Error(`"${file}" of ${repoKey} has not been synced`)
  return found
}

export async function listSyncedExperiments(): Promise<EvalExperimentRef[]> {
  return (await findSnapshots()).map(({ snapshot: s }) => ({
    ...s.results.ref,
    repoKey: s.repoKey,
    file: s.file,
    syncedAt: s.syncedAt,
  }))
}

function resultsOf(s: EvalSyncSnapshot): EvalExperimentResults {
  return { ...s.results, ref: { ...s.results.ref, repoKey: s.repoKey, file: s.file, syncedAt: s.syncedAt } }
}

export async function getSyncedResults(repoKey: string, file: string): Promise<EvalExperimentResults> {
  return resultsOf((await findSnapshot(repoKey, file)).snapshot)
}

/** The overview of the synced experiments; one that can't be summed up says why, the rest show. */
export async function getSyncedOverview(): Promise<EvalOverviewEntry[]> {
  return (await findSnapshots()).map(({ snapshot }) => {
    const results = resultsOf(snapshot)
    try {
      return { ref: results.ref, overview: experimentOverview(results), problem: null }
    } catch (err) {
      return { ref: results.ref, overview: null, problem: err instanceof Error ? err.message : String(err) }
    }
  })
}

/** The run's folder, for a run the snapshot lists as done. */
async function runFolder(found: Found, key: SyncRunKey): Promise<{ dir: string; rel: string }> {
  const rel = syncRunPath(key)
  const listed = found.snapshot.results.runs.some(
    (r) =>
      r.taskId === key.taskId &&
      r.serverId === key.serverId &&
      r.variantId === key.variantId &&
      r.repeat === key.repeat &&
      r.state !== 'missing',
  )
  if (!rel || !listed) throw new Error('No such run in this experiment')
  const base = path.join(found.dir, RUNS_DIR)
  const dir = path.join(base, ...rel.split('/'))
  if (path.relative(base, dir).startsWith('..')) throw new Error('No such run in this experiment')
  return { dir, rel }
}

async function readJson(file: string): Promise<unknown | null> {
  const stat = await fs.lstat(file).catch(() => null)
  if (!stat?.isFile()) return null
  return JSON.parse(await fs.readFile(file, 'utf8'))
}

export async function getSyncedRunDetail(repoKey: string, file: string, key: SyncRunKey): Promise<EvalRunDetail> {
  const found = await findSnapshot(repoKey, file)
  const { dir, rel } = await runFolder(found, key)
  const rawDigest = await readJson(path.join(dir, 'digest.json'))
  if (!rawDigest) throw new Error('This run has not been synced')
  const digest = evalDigestSchema.parse(rawDigest)
  const rawRun = await readJson(path.join(dir, 'run.json')).catch(() => null)
  const parsed = rawRun ? evalRunSchema.safeParse(rawRun) : null
  const run = parsed?.success ? parsed.data : null
  const judging = found.snapshot.judging[rel] ?? {
    judgments: [],
    judgeScore: null,
    judgeScale: null,
    judgeProblem: null,
  }
  return {
    digest,
    run: run ? browserRun(run) : null,
    prompts: found.snapshot.prompts[key.taskId] ?? [],
    ...judging,
  }
}

/** An artifact of a synced run: a name its digest lists, a plain file in its `artifacts/`. */
export async function getSyncedArtifact(
  repoKey: string,
  file: string,
  key: SyncRunKey,
  name: string,
): Promise<EvalArtifactFile | null> {
  if (!isArtifactName(name)) return null
  const found = await findSnapshot(repoKey, file)
  const { dir } = await runFolder(found, key)
  const raw = await readJson(path.join(dir, 'digest.json')).catch(() => null)
  const digest = raw ? evalDigestSchema.safeParse(raw) : null
  if (!digest?.success || !digest.data.artifacts?.some((a) => a.name === name)) return null
  const folder = path.join(dir, 'artifacts')
  if (!(await fs.lstat(folder).catch(() => null))?.isDirectory()) return null
  const target = path.join(folder, name)
  if (path.dirname(target) !== folder) return null
  const stat = await fs.lstat(target).catch(() => null)
  if (!stat?.isFile()) return null
  return { path: target, type: artifactType(name), bytes: stat.size }
}
