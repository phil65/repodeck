import { execFile, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { parse as parseToml } from 'smol-toml'
import { parseRepodeckManifest } from '../lib/manifest-schema'
import { getReleaseTuple, type VersionEcosystem, versionOrder } from '../lib/versions'
import { getAllowedHostOwners } from './accounts'
import { readCache, writeCache } from './cache'
import { onCommandEnd, outputTail } from './command-output'
import { getCacheDir } from './config'
import { getGithubToken } from './github'
import { withFileLock } from './json-store'
import { scanWorkspace } from './workspace'
import { getEnabledWorkspaceRoots, listLocalRepoPaths, resolveRepoLocalPath } from './workspaces'
import type {
  ManifestError,
  RepodeckManifest,
  ResolvedTask,
  TaskRunRecord,
  WatchCheckResult,
  WatchItem,
  WatchersSnapshot,
} from '../lib/manifest-schema'
import type { LocalRepoScan } from './workspace'

const execFileAsync = promisify(execFile)

const WATCHERS_TTL_MS = 10 * 60 * 1000 // 10 minutes
const TASK_RUNS_CACHE_KEY = 'task_runs_v1'
const MAX_TASK_OUTPUT = 8000

function parseCadenceMs(cadence: string | null | undefined): number | null {
  if (!cadence) return null
  const m = cadence.match(/^(\d+)([hdw])$/)
  if (!m) return null
  const n = Number.parseInt(m[1]!, 10)
  const unit = m[2]!
  if (unit === 'h') return n * 3600_000
  if (unit === 'd') return n * 86400_000
  if (unit === 'w') return n * 7 * 86400_000
  return null
}

function stableJsonStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableJsonStringify(v)).join(',')}]`
  }
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJsonStringify(obj[k])}`).join(',')}}`
}

function sha256Hex(content: string): string {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex')
}

function normalizeHttpSchemaContent(text: string, normalizeJson: boolean): string {
  // `res.text()` drops a byte order mark, reading a file keeps it
  const raw = text.replace(/^\uFEFF/, '')
  if (!normalizeJson) return raw
  try {
    return stableJsonStringify(JSON.parse(raw))
  } catch {
    return raw
  }
}

function getByDotPath(obj: unknown, dotPath: string): unknown {
  let cur: unknown = obj
  for (const segment of dotPath.split('.')) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined
    cur = (cur as Record<string, unknown>)[segment]
  }
  return cur
}

function describePinSource(item: WatchItem): string | null {
  if (item.type === 'http-schema' && item.pin_sha256) return '.repodeck.toml (pin_sha256)'
  if (item.pin) return '.repodeck.toml (pin)'
  if (item.pin_file) return item.pin_file
  if (item.pin_toml) return item.pin_toml
  if (item.pin_json) return item.pin_json
  if (item.pin_regex) return `${item.pin_regex.file} (regex)`
  if (item.type === 'manual' && item.last_checked) return '.repodeck.toml (last_checked)'
  return null
}

/** The pinned value; a declared pin that can't be read or has no value is an error, not "no pin". */
async function resolvePin(repoPath: string, item: WatchItem): Promise<{ value: string | null; error?: string }> {
  const pin = await readPin(repoPath, item)
  if (pin.value || pin.error) return pin
  if (item.pin_file) return { value: null, error: `No value in ${item.pin_file}` }
  if (item.pin_toml || item.pin_json) return { value: null, error: `No value at ${item.pin_toml ?? item.pin_json}` }
  if (item.pin_regex)
    return { value: null, error: `The pattern of pin_regex matches nothing in ${item.pin_regex.file}` }
  return pin
}

async function readPin(repoPath: string, item: WatchItem): Promise<{ value: string | null; error?: string }> {
  if (item.type === 'http-schema' && item.pin_sha256) {
    return { value: item.pin_sha256.toLowerCase() }
  }
  if (item.pin) {
    return { value: item.pin.trim() }
  }
  if (item.pin_file) {
    try {
      const full = path.join(repoPath, item.pin_file)
      const raw = await fs.readFile(full, 'utf8')
      if (item.type === 'http-schema') {
        const content = normalizeHttpSchemaContent(raw, item.normalize_json)
        return { value: sha256Hex(content) }
      }
      const line = raw
        .split('\n')
        .map((l) => l.trim())
        .find((l) => l.length > 0 && !l.startsWith('#'))
      return { value: line ?? null }
    } catch {
      return { value: null, error: `pin_file not found: ${item.pin_file}` }
    }
  }
  if (item.pin_toml) {
    const [filePart, keyPart] = item.pin_toml.split('#', 2)
    if (!filePart || !keyPart) {
      return { value: null, error: `Invalid pin_toml format: ${item.pin_toml}` }
    }
    try {
      const raw = await fs.readFile(path.join(repoPath, filePart), 'utf8')
      const parsed = parseToml(raw)
      const val = getByDotPath(parsed, keyPart)
      return { value: val !== undefined && val !== null ? String(val).trim() : null }
    } catch {
      return { value: null, error: `Failed reading pin_toml: ${item.pin_toml}` }
    }
  }
  if (item.pin_json) {
    const [filePart, keyPart] = item.pin_json.split('#', 2)
    if (!filePart || !keyPart) {
      return { value: null, error: `Invalid pin_json format: ${item.pin_json}` }
    }
    try {
      const raw = await fs.readFile(path.join(repoPath, filePart), 'utf8')
      const parsed = JSON.parse(raw) as unknown
      const val = getByDotPath(parsed, keyPart)
      return { value: val !== undefined && val !== null ? String(val).trim() : null }
    } catch {
      return { value: null, error: `Failed reading pin_json: ${item.pin_json}` }
    }
  }
  if (item.pin_regex) {
    try {
      const raw = await fs.readFile(path.join(repoPath, item.pin_regex.file), 'utf8')
      const re = new RegExp(item.pin_regex.pattern, 'm')
      const m = raw.match(re)
      return { value: (m?.[1] ?? m?.[0] ?? null)?.trim() ?? null }
    } catch {
      return { value: null, error: `Failed reading pin_regex: ${item.pin_regex.file}` }
    }
  }
  return { value: null }
}

export async function readRepoManifest(
  repoPath: string,
): Promise<{ manifest: RepodeckManifest | null; filePath: string | null; error: string | null }> {
  const candidates = [path.join(repoPath, '.repodeck.toml'), path.join(repoPath, '.github', 'repodeck.toml')]
  for (const filePath of candidates) {
    try {
      const raw = await fs.readFile(filePath, 'utf8')
      const tomlObj = parseToml(raw)
      const { manifest, error } = parseRepodeckManifest(tomlObj)
      return { manifest, filePath, error }
    } catch (err: any) {
      if (err?.code === 'ENOENT') continue
      return {
        manifest: null,
        filePath,
        error: err instanceof Error ? err.message : String(err),
      }
    }
  }
  return { manifest: null, filePath: null, error: null }
}

interface ParsedAgentsSpec {
  name: string
  url: string | null
  targets: string
  code: string[]
  updateCheck: string
}

async function parseAgentsMdSpecs(repoPath: string): Promise<ParsedAgentsSpec[]> {
  try {
    const raw = await fs.readFile(path.join(repoPath, 'AGENTS.md'), 'utf8')
    const lines = raw.split(/\r?\n/)
    const startIdx = lines.findIndex((l) => /^##\s+Specs\b/i.test(l.trim()))
    if (startIdx === -1) return []

    const sectionLines: string[] = []
    for (let i = startIdx + 1; i < lines.length; i++) {
      const line = lines[i]!
      if (/^#{1,2}\s+/.test(line)) break
      sectionLines.push(line)
    }

    const rows = sectionLines.map((l) => l.trim()).filter((l) => l.startsWith('|') && l.endsWith('|'))

    const results: ParsedAgentsSpec[] = []
    for (const row of rows) {
      const cols = row
        .slice(1, -1)
        .split('|')
        .map((c) => c.trim())
      if (cols.length < 3) continue
      // Skip header & divider rows
      if (/^Spec$/i.test(cols[0]!) || /^:?-{2,}:?$/.test(cols[0]!)) continue

      const name = cols[0]!.replace(/\*\*/g, '').replace(/`/g, '').trim()
      if (!name) continue

      const urlCell = cols[1] ?? ''
      const urlMatch = urlCell.match(/https?:\/\/[^\s)>]+/)
      const url = urlMatch ? urlMatch[0]! : null

      const targets = (cols[2] ?? '').replace(/`/g, '').trim()
      const codeCell = cols[3] ?? ''
      const code = [...codeCell.matchAll(/`([^`]+)`/g)].map((m) => m[1]!)
      const updateCheck = (cols[4] ?? '').replace(/`/g, '').trim()

      results.push({ name, url, targets, code, updateCheck })
    }
    return results
  } catch {
    return []
  }
}

async function parseCopierAnswers(repoPath: string): Promise<{ commit: string; srcPath: string | null } | null> {
  try {
    const raw = await fs.readFile(path.join(repoPath, '.copier-answers.yml'), 'utf8')
    const commitMatch = raw.match(/^_commit:\s*['"]?([^\s'"]+)['"]?/m)
    if (!commitMatch?.[1]) return null
    const srcMatch = raw.match(/^_src_path:\s*['"]?([^\s'"]+)['"]?/m)
    return {
      commit: commitMatch[1].trim(),
      srcPath: srcMatch?.[1]?.trim() ?? null,
    }
  } catch {
    return null
  }
}

/** `owner/repo` of a template on GitHub (`gh:owner/repo`, an https or an ssh URL), else null. */
function githubTemplate(srcPath: string | null): string | null {
  const match = srcPath?.match(
    /^(?:git\+)?(?:gh:|(?:https?|ssh|git):\/\/(?:[^/@]+@)?github\.com\/|(?:[^/@]+@)?github\.com:)\/?([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i,
  )
  return match?.[1] ?? null
}

interface TemplateTag {
  latest: string | null
  /** Why GitHub could not be asked; `latest` is the last known tag then */
  failure: string | null
}

/** The newest released version among the tags of a template, which is what `copier update` goes to. */
async function getLatestTemplateTag(
  template: string,
  localClone: string | null,
  requests: GithubRequests,
): Promise<TemplateTag> {
  let failure: string | null = null
  const tags = await githubRestEtag(
    requests,
    `/repos/${template}/tags?per_page=${PER_PAGE}&page=1`,
    `watch_gh_tags_v2_${template}`,
    slimTags,
    (reason) => {
      failure = reason
    },
  )
  const names = (tags ?? []).map((t) => t.name)
  if (failure && localClone) {
    try {
      const { stdout } = await execFileAsync('git', ['-C', localClone, 'tag', '--sort=-v:refname'], { timeout: 3000 })
      names.push(...stdout.split('\n').filter(Boolean))
    } catch {
      // The cached tags are all that is known
    }
  }
  const released = names.filter((name) => getReleaseTuple(name)?.isPre === false)
  const latest = released.reduce<string | null>(
    (best, name) => (best && (versionOrder(name, best) ?? 0) <= 0 ? best : name),
    null,
  )
  return { latest: latest ?? names[0] ?? null, failure }
}

/** Built-in watcher: the template version in `.copier-answers.yml` against the tags of that template. */
async function checkCopierTemplate(
  repo: LocalRepoScan,
  answers: { commit: string; srcPath: string | null },
  latestTag: (template: string) => Promise<TemplateTag>,
): Promise<WatchCheckResult> {
  const { commit, srcPath } = answers
  const template = githubTemplate(srcPath)
  const upstreamUrl = template ? `https://github.com/${template}` : null
  const base: Omit<WatchCheckResult, 'status' | 'latest' | 'summary'> = {
    id: `${repo.repoKey}::copier-template`,
    repoKey: repo.repoKey,
    repoFullName: repo.remoteFullName,
    name: template ? `${template.split('/')[1]} template` : 'Copier template',
    source: 'copier',
    type: 'copier-template',
    pinned: commit,
    pinSource: '.copier-answers.yml (_commit)',
    upstreamUrl,
    diffUrl: null,
    code: ['.copier-answers.yml'],
    playbook: null,
    checkedAt: new Date().toISOString(),
    linkedTaskIds: [],
  }
  if (!template) {
    const summary = srcPath ? 'Not checked: the template is not on GitHub' : 'Not checked: no _src_path in the answers'
    return { ...base, status: 'unknown', latest: null, summary }
  }
  const { latest, failure } = await latestTag(template)
  if (!latest) {
    const summary = failure ? 'Failed to fetch the tags of the template' : 'The template has no tags'
    return withGithubFailure({ ...base, status: 'unknown', latest: null, summary }, failure)
  }
  // `v1.9.0-3-gabc1234` is the third commit after v1.9.0
  const [, tag, sha] = commit.match(/^(.+)-\d+-g([0-9a-f]{7,40})$/) ?? [null, commit, commit]
  const drifted = pinOrder(tag!, latest) < 0
  return withGithubFailure(
    {
      ...base,
      status: drifted ? 'drifted' : 'ok',
      latest,
      summary: drifted ? `Template behind: ${commit} → ${latest}` : `Template current (${commit})`,
      diffUrl: drifted ? `${upstreamUrl}/compare/${encodeURIComponent(sha!)}...${encodeURIComponent(latest)}` : null,
    },
    failure,
  )
}

interface GithubAnswer {
  data: unknown
  failure: string | null
}
/** The requests of one snapshot by cache key: several repos often watch the same upstream. */
type GithubRequests = Map<string, Promise<GithubAnswer>>

/**
 * On failure, falls back to the cached answer (or null) and reports why through `onFailure`.
 * Only what `slim` keeps is cached: 100 releases with their notes and assets can be over 30 MB.
 * Another `slim` for a cache key needs another key, a 304 keeps the old file.
 */
async function githubRestEtag<T>(
  requests: GithubRequests,
  endpoint: string,
  cacheKey: string,
  slim: (raw: T) => T,
  onFailure?: (reason: string) => void,
): Promise<T | null> {
  const request = requests.get(cacheKey) ?? requestGithub(endpoint, cacheKey, slim)
  requests.set(cacheKey, request)
  const { data, failure } = await request
  if (failure !== null) onFailure?.(failure)
  return data as T | null
}

async function requestGithub<T>(endpoint: string, cacheKey: string, slim: (raw: T) => T): Promise<GithubAnswer> {
  const cached = await readCache<T>(cacheKey)
  try {
    const token = await getGithubToken()
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'repodeck',
    }
    if (cached?.etag) headers['If-None-Match'] = cached.etag
    const res = await fetch(`https://api.github.com${endpoint}`, {
      headers,
      signal: AbortSignal.timeout(12_000),
    })
    if (res.status === 304 && cached) return { data: cached.data, failure: null }
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const data = slim((await res.json()) as T)
    await writeCache(cacheKey, data, res.headers.get('etag') ?? undefined)
    return { data, failure: null }
  } catch (err) {
    return { data: cached?.data ?? null, failure: err instanceof Error ? err.message : String(err) }
  }
}

interface GithubTag {
  name: string
}
const slimTags = (tags: GithubTag[]): GithubTag[] => tags.map(({ name }) => ({ name }))

interface GithubRelease {
  tag_name: string
  prerelease: boolean
  draft: boolean
  html_url: string
}
const slimReleases = (releases: GithubRelease[]): GithubRelease[] =>
  releases.map(({ tag_name, prerelease, draft, html_url }) => ({ tag_name, prerelease, draft, html_url }))

/** How many commits a drifted `github-commits` watcher lists */
const LISTED_COMMITS = 6

interface GithubCompare {
  ahead_by?: number
  html_url?: string
  commits?: Array<{ sha: string; commit?: { message?: string } }>
  files?: Array<{ filename: string; status?: string; previous_filename?: string }>
}
const slimCompare = ({ ahead_by, html_url, commits, files }: GithubCompare): GithubCompare => ({
  ahead_by,
  html_url,
  commits: commits?.slice(-LISTED_COMMITS).map(({ sha, commit }) => ({
    sha,
    commit: { message: commit?.message?.split('\n')[0] },
  })),
  files: files?.map(({ filename, status, previous_filename }) => ({ filename, status, previous_filename })),
})

interface GithubPull {
  state: string
  merged: boolean
  title: string
  html_url: string
  commits: number
  head?: { sha?: string }
}
const slimPull = ({ state, merged, title, html_url, commits, head }: GithubPull): GithubPull => ({
  state,
  merged,
  title,
  html_url,
  commits,
  head: { sha: head?.sha },
})

/** A pin may leave out the watcher's tag prefix (`2.0.0` for `v2.0.0`). */
function withPrefix(pinned: string | null, prefix: string | undefined): string | null {
  return pinned && prefix && !pinned.startsWith(prefix) ? `${prefix}${pinned}` : pinned
}

/** Below 0: the pin is behind, 0: the same version, above 0: ahead. Text without an order is behind when it differs. */
function pinOrder(pinned: string, latest: string, ecosystem?: VersionEcosystem): number {
  return pinned === latest ? 0 : (versionOrder(pinned, latest, ecosystem) ?? -1)
}

/**
 * The tag a pin is compared with: the first one, unless the pin is ahead of it and another tag is
 * newer than the pin (a fix release for an older line comes first when it is the last one made).
 */
function comparePinWithTags(pinned: string, tags: string[], prefix = ''): { latest: string; order: number } {
  const version = (tag: string) => (tag.startsWith(prefix) ? tag.slice(prefix.length) : tag)
  const order = pinOrder(version(pinned), version(tags[0]!))
  const newer = order > 0 && tags.find((tag) => (versionOrder(version(pinned), version(tag)) ?? 0) < 0)
  return newer ? { latest: newer, order: -1 } : { latest: tags[0]!, order }
}

const MAX_ENTRIES = 500
const PER_PAGE = 100
/** GitHub needs over 12 s for 100 releases with many assets (openai/codex: 40 MB), and often gives up. */
const RELEASES_PER_PAGE = 50

/** The matching entries of the first page of a GitHub list that has any; reads up to `MAX_ENTRIES`. */
async function findInGithubList<T>(
  requests: GithubRequests,
  endpoint: string,
  cacheKey: string,
  slim: (raw: T[]) => T[],
  onFailure: (reason: string) => void,
  matches: (entry: T) => boolean,
  perPage = PER_PAGE,
): Promise<{ found: T[]; read: number; complete: boolean } | null> {
  let read = 0
  for (let page = 1; page <= MAX_ENTRIES / perPage; page++) {
    const list = await githubRestEtag(
      requests,
      `${endpoint}?per_page=${perPage}&page=${page}`,
      page === 1 ? cacheKey : `${cacheKey}_p${page}`,
      slim,
      onFailure,
    )
    if (!list) return null
    read += list.length
    const found = list.filter(matches)
    if (found.length > 0 || list.length < perPage) return { found, read, complete: true }
  }
  return { found: [], read, complete: false }
}

async function checkHttpSchema(
  item: Extract<WatchItem, { type: 'http-schema' }>,
  pinned: string | null,
): Promise<{
  status: WatchCheckResult['status']
  latest: string | null
  summary: string
  details?: string[]
}> {
  const cacheKey = `watch_http_${sha256Hex(`${item.url}|${item.format}|${item.normalize_json}`).slice(0, 16)}`
  const cached = await readCache<{
    sha256: string
    infoVersion?: string
    endpointCount?: number
  }>(cacheKey)

  const headers: Record<string, string> = { 'User-Agent': 'repodeck' }
  if (cached?.etag) headers['If-None-Match'] = cached.etag

  try {
    const res = await fetch(item.url, { headers, signal: AbortSignal.timeout(12_000) })
    let info = cached?.data ?? null
    if (res.status === 304 && cached) {
      info = cached.data
    } else if (res.ok) {
      const raw = await res.text()
      const content = normalizeHttpSchemaContent(raw, item.normalize_json)
      let infoVersion: string | undefined
      let endpointCount: number | undefined
      if (item.format === 'openapi') {
        try {
          const parsed = JSON.parse(raw) as Record<string, any>
          if (typeof parsed.info?.version === 'string') infoVersion = parsed.info.version
          if (parsed.paths && typeof parsed.paths === 'object') {
            endpointCount = Object.keys(parsed.paths).length
          }
        } catch {
          // non-JSON (e.g. YAML OpenAPI)
        }
      }
      info = { sha256: sha256Hex(content), infoVersion, endpointCount }
      await writeCache(cacheKey, info, res.headers.get('etag') ?? undefined)
    } else {
      return {
        status: 'error',
        latest: null,
        summary: `HTTP ${res.status} fetching schema`,
      }
    }

    if (!info) {
      return { status: 'error', latest: null, summary: 'Empty schema response' }
    }

    const shortHash = info.sha256.slice(0, 12)
    const metaParts: string[] = []
    if (info.infoVersion) metaParts.push(`v${info.infoVersion}`)
    if (info.endpointCount !== undefined) metaParts.push(`${info.endpointCount} paths`)
    const latestLabel = metaParts.length > 0 ? `${shortHash} (${metaParts.join(', ')})` : shortHash

    if (!pinned) {
      return {
        status: 'unknown',
        latest: latestLabel,
        summary: `Unpinned · current sha256 ${shortHash}`,
        details: [`Full SHA-256: ${info.sha256}`],
      }
    }

    const pinLower = pinned.toLowerCase()
    const matches = info.sha256.startsWith(pinLower)
    return {
      status: matches ? 'ok' : 'drifted',
      latest: latestLabel,
      summary: matches
        ? `Matches pinned hash (${metaParts.join(', ') || shortHash})`
        : `Schema hash changed (${pinLower.slice(0, 12)} → ${shortHash})`,
      details: [`Remote SHA-256: ${info.sha256}`],
    }
  } catch (err) {
    return {
      status: 'error',
      latest: null,
      summary: `Fetch failed: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
}

async function checkWatchItem(
  repo: LocalRepoScan,
  item: WatchItem,
  linkedTaskIds: string[],
  requests: GithubRequests,
): Promise<WatchCheckResult> {
  let failure: string | null = null
  const result = await runWatchCheck(repo, item, linkedTaskIds, requests, (reason) => {
    failure = reason
  })
  return withGithubFailure(result, failure)
}

/** Marks a result that rests on cached data because GitHub could not be asked. */
function withGithubFailure(result: WatchCheckResult, failure: string | null): WatchCheckResult {
  if (!failure) return result
  if (result.latest === null) return { ...result, status: 'error', summary: `${result.summary} (${failure})` }
  // Cached data can still show drift, but it can't vouch for "up to date".
  return {
    ...result,
    status: result.status === 'ok' ? 'error' : result.status,
    summary: `GitHub check failed (${failure}); last known: ${result.summary}`,
  }
}

/** A pin that is ahead of the watched version (a pre-release, another dist-tag) is not behind. */
function packageStatus(registry: string, pinned: string | null, latest: string | null, ecosystem: VersionEcosystem) {
  if (!pinned || !latest) return { status: 'unknown' as const, summary: `${registry} ${latest ?? 'unknown'}` }
  const order = pinOrder(pinned, latest, ecosystem)
  if (order < 0) return { status: 'drifted' as const, summary: `${registry} ${pinned} → ${latest}` }
  const note = order > 0 ? ` (the pin ${pinned} is ahead)` : ''
  return { status: 'ok' as const, summary: `${registry} ${latest}${note}` }
}

async function runWatchCheck(
  repo: LocalRepoScan,
  item: WatchItem,
  linkedTaskIds: string[],
  requests: GithubRequests,
  onGithubFailure: (reason: string) => void,
): Promise<WatchCheckResult> {
  const id = `${repo.repoKey}::${item.name}`
  const nowIso = new Date().toISOString()
  const { value: pinned, error: pinError } = await resolvePin(repo.localPath, item)

  const base: Omit<WatchCheckResult, 'status' | 'latest' | 'summary'> = {
    id,
    repoKey: repo.repoKey,
    repoFullName: repo.remoteFullName,
    name: item.name,
    source: 'manifest',
    type: item.type,
    pinned,
    pinSource: describePinSource(item),
    upstreamUrl: item.url ?? null,
    diffUrl: null,
    code: item.code ?? [],
    playbook: item.playbook ?? null,
    checkedAt: nowIso,
    linkedTaskIds,
  }

  if (pinError) {
    return { ...base, status: 'error', latest: null, summary: pinError }
  }

  switch (item.type) {
    case 'github-release': {
      const upstreamUrl = item.url ?? `https://github.com/${item.repo}/releases`
      const search = await findInGithubList(
        requests,
        `/repos/${item.repo}/releases`,
        `watch_gh_rel_v2_${item.repo}`,
        slimReleases,
        onGithubFailure,
        (r) => {
          if (r.draft) return false
          if (!item.include_prereleases && r.prerelease) return false
          return !item.prefix || r.tag_name.startsWith(item.prefix)
        },
        RELEASES_PER_PAGE,
      )
      if (!search) {
        return { ...base, upstreamUrl, status: 'error', latest: null, summary: 'Failed to fetch releases' }
      }
      if (search.found.length === 0) {
        const what = item.prefix ? `No release matching prefix "${item.prefix}"` : 'No releases found'
        return {
          ...base,
          upstreamUrl,
          status: search.complete ? 'unknown' : 'error',
          latest: null,
          summary: search.complete ? what : `${what} in the newest ${search.read}`,
        }
      }
      const tags = search.found.map((r) => r.tag_name)
      const normalizedPin = withPrefix(pinned, item.prefix)
      const { latest, order } = normalizedPin
        ? comparePinWithTags(normalizedPin, tags, item.prefix)
        : { latest: tags[0]!, order: 0 }
      const match = search.found.find((r) => r.tag_name === latest)!
      const drifted = order < 0
      const diffUrl =
        normalizedPin && drifted
          ? `https://github.com/${item.repo}/compare/${encodeURIComponent(normalizedPin)}...${encodeURIComponent(latest)}`
          : match.html_url
      return {
        ...base,
        upstreamUrl: match.html_url,
        diffUrl,
        status: !normalizedPin ? 'unknown' : drifted ? 'drifted' : 'ok',
        latest,
        summary: !normalizedPin
          ? `Latest release is ${latest}`
          : drifted
            ? `Update available: ${normalizedPin} → ${latest}`
            : order > 0
              ? `Latest release is ${latest} (the pin ${normalizedPin} is ahead)`
              : `Up to date (${latest})`,
      }
    }

    case 'github-tag': {
      const upstreamUrl = item.url ?? `https://github.com/${item.repo}/tags`
      const search = await findInGithubList(
        requests,
        `/repos/${item.repo}/tags`,
        `watch_gh_tags_v2_${item.repo}`,
        slimTags,
        onGithubFailure,
        (t) => !item.prefix || t.name.startsWith(item.prefix),
      )
      if (!search) {
        return { ...base, upstreamUrl, status: 'error', latest: null, summary: 'Failed to fetch tags' }
      }
      if (search.found.length === 0) {
        return {
          ...base,
          upstreamUrl,
          status: search.complete ? 'unknown' : 'error',
          latest: null,
          summary: search.complete ? 'No matching tags' : `No matching tag in the first ${search.read}`,
        }
      }
      const tags = search.found.map((t) => t.name)
      const pinnedTag = withPrefix(pinned, item.prefix)
      const { latest, order } = pinnedTag
        ? comparePinWithTags(pinnedTag, tags, item.prefix)
        : { latest: tags[0]!, order: 0 }
      const drifted = order < 0
      const diffUrl =
        pinnedTag && drifted
          ? `https://github.com/${item.repo}/compare/${encodeURIComponent(pinnedTag)}...${encodeURIComponent(latest)}`
          : `https://github.com/${item.repo}/releases/tag/${encodeURIComponent(latest)}`
      return {
        ...base,
        upstreamUrl,
        diffUrl,
        status: !pinnedTag ? 'unknown' : drifted ? 'drifted' : 'ok',
        latest,
        summary: !pinnedTag
          ? `Latest tag is ${latest}`
          : drifted
            ? `New tag: ${pinnedTag} → ${latest}`
            : order > 0
              ? `Latest tag is ${latest} (the pin ${pinnedTag} is ahead)`
              : `Up to date (${latest})`,
      }
    }

    case 'github-commits': {
      const branch = item.branch ?? 'HEAD'
      const upstreamUrl = item.url ?? `https://github.com/${item.repo}`
      if (!pinned) {
        return {
          ...base,
          upstreamUrl,
          status: 'unknown',
          latest: null,
          summary: 'No pinned commit configured',
        }
      }
      const compare = await githubRestEtag(
        requests,
        `/repos/${item.repo}/compare/${encodeURIComponent(pinned)}...${encodeURIComponent(branch)}`,
        `watch_gh_cmp_v2_${item.repo}_${pinned.slice(0, 10)}_${branch}`,
        slimCompare,
        onGithubFailure,
      )
      if (!compare) {
        return { ...base, upstreamUrl, status: 'error', latest: null, summary: 'Compare API failed' }
      }
      const ahead = compare.ahead_by ?? 0
      const latestSha = compare.commits?.at(-1)?.sha?.slice(0, 10) ?? pinned.slice(0, 10)
      if (ahead === 0) {
        return {
          ...base,
          upstreamUrl,
          status: 'ok',
          latest: latestSha,
          summary: `Up to date with ${branch}`,
        }
      }
      if (item.paths && item.paths.length > 0 && compare.files) {
        const isWatched = (file: string) =>
          item.paths!.some((p) => file === p || file.startsWith(`${p.replace(/\/$/, '')}/`))
        const oldName = (f: { status?: string; previous_filename?: string }) =>
          f.status === 'renamed' ? f.previous_filename : undefined
        const touched = compare.files.filter((f) => isWatched(f.filename) || isWatched(oldName(f) ?? ''))
        if (touched.length === 0 && compare.files.length < 300) {
          return {
            ...base,
            upstreamUrl,
            diffUrl: compare.html_url ?? null,
            status: 'ok',
            latest: latestSha,
            summary: `${ahead} upstream commits, none in watched paths`,
          }
        }
        return {
          ...base,
          upstreamUrl,
          diffUrl: compare.html_url ?? null,
          status: 'drifted',
          latest: latestSha,
          summary: `${touched.length} watched file(s) changed across ${ahead} commits`,
          details: touched.slice(0, 10).map((f) => (oldName(f) ? `${oldName(f)} → ${f.filename}` : f.filename)),
        }
      }
      return {
        ...base,
        upstreamUrl,
        diffUrl: compare.html_url ?? null,
        status: 'drifted',
        latest: latestSha,
        summary: `${ahead} new commit(s) on ${branch}`,
        details: (compare.commits ?? [])
          .slice(-LISTED_COMMITS)
          .reverse()
          .map((c) => `${c.sha.slice(0, 7)} ${(c.commit?.message ?? '').split('\n')[0]}`),
      }
    }

    case 'github-pr': {
      const pr = await githubRestEtag(
        requests,
        `/repos/${item.repo}/pulls/${item.number}`,
        `watch_gh_pr_v2_${item.repo}_${item.number}`,
        slimPull,
        onGithubFailure,
      )
      const upstreamUrl = item.url ?? `https://github.com/${item.repo}/pull/${item.number}`
      if (!pr) {
        return { ...base, upstreamUrl, status: 'error', latest: null, summary: 'Failed to fetch PR' }
      }
      const stateLabel = pr.merged ? 'MERGED' : pr.state.toUpperCase()
      const headSha = pr.head?.sha ?? ''
      const headShort = headSha ? headSha.slice(0, 7) : ''
      const latest = headShort ? `${stateLabel}@${headShort}` : stateLabel
      let drifted: boolean
      if (pinned) {
        const p = pinned.trim().toLowerCase()
        const matchesState = p === stateLabel.toLowerCase()
        const matchesSha =
          Boolean(headSha) &&
          (headSha.toLowerCase().startsWith(p) ||
            p === `${stateLabel}@${headShort}`.toLowerCase() ||
            p === `${stateLabel}@${headSha}`.toLowerCase())
        // If pinned to a SHA or state@SHA, any new commit or state change drifts;
        // if pinned to MERGED/CLOSED, mark handled; if pinned to OPEN, closing/merging drifts.
        drifted = !(matchesSha || (matchesState && stateLabel !== 'OPEN'))
      } else {
        drifted = stateLabel !== 'OPEN'
      }
      return {
        ...base,
        upstreamUrl: pr.html_url,
        diffUrl: `${pr.html_url}/files`,
        status: drifted ? 'drifted' : 'ok',
        latest,
        summary: `${stateLabel}${headShort ? ` (${headShort})` : ''} · ${pr.commits} commits · ${pr.title}`,
      }
    }

    case 'http-schema': {
      const res = await checkHttpSchema(item, pinned)
      return {
        ...base,
        upstreamUrl: item.url,
        status: res.status,
        latest: res.latest,
        summary: res.summary,
        details: res.details,
      }
    }

    case 'npm': {
      const upstreamUrl = item.url ?? `https://www.npmjs.com/package/${item.package}`
      try {
        const res = await fetch(
          `https://registry.npmjs.org/${encodeURIComponent(item.package)}/${encodeURIComponent(item.dist_tag)}`,
          { signal: AbortSignal.timeout(8000) },
        )
        if (!res.ok) {
          return { ...base, upstreamUrl, status: 'error', latest: null, summary: `npm HTTP ${res.status}` }
        }
        const data = (await res.json()) as { version?: string }
        const latest = data.version ?? null
        return {
          ...base,
          upstreamUrl,
          latest,
          ...packageStatus('npm', pinned, latest, 'npm'),
        }
      } catch {
        return { ...base, upstreamUrl, status: 'error', latest: null, summary: 'npm registry lookup failed' }
      }
    }

    case 'pypi': {
      const upstreamUrl = item.url ?? `https://pypi.org/project/${item.package}/`
      try {
        const res = await fetch(`https://pypi.org/pypi/${encodeURIComponent(item.package)}/json`, {
          signal: AbortSignal.timeout(8000),
        })
        if (!res.ok) {
          return { ...base, upstreamUrl, status: 'error', latest: null, summary: `PyPI HTTP ${res.status}` }
        }
        const data = (await res.json()) as { info?: { version?: string } }
        const latest = data.info?.version ?? null
        return {
          ...base,
          upstreamUrl,
          latest,
          ...packageStatus('PyPI', pinned, latest, 'pypi'),
        }
      } catch {
        return { ...base, upstreamUrl, status: 'error', latest: null, summary: 'PyPI lookup failed' }
      }
    }

    case 'crate': {
      const upstreamUrl = item.url ?? `https://crates.io/crates/${item.package}`
      try {
        const res = await fetch(`https://crates.io/api/v1/crates/${encodeURIComponent(item.package)}`, {
          headers: { 'User-Agent': 'repodeck (https://github.com/phil65/repodeck)' },
          signal: AbortSignal.timeout(8000),
        })
        if (!res.ok) {
          return { ...base, upstreamUrl, status: 'error', latest: null, summary: `crates.io HTTP ${res.status}` }
        }
        const data = (await res.json()) as {
          crate?: {
            max_stable_version?: string | null
            max_version?: string | null
            newest_version?: string | null
          }
        }
        const latest = data.crate?.max_stable_version || data.crate?.max_version || data.crate?.newest_version || null
        return {
          ...base,
          upstreamUrl,
          latest,
          ...packageStatus('crate', pinned, latest, 'crates'),
        }
      } catch {
        return { ...base, upstreamUrl, status: 'error', latest: null, summary: 'crates.io lookup failed' }
      }
    }

    case 'manual': {
      const cadenceMs = parseCadenceMs(item.cadence) ?? 30 * 86400_000
      if (!item.last_checked) {
        return {
          ...base,
          status: 'overdue',
          latest: null,
          summary: `Never checked (cadence ${item.cadence})`,
        }
      }
      const checkedTs = Date.parse(`${item.last_checked}T00:00:00Z`)
      const ageMs = Date.now() - checkedTs
      const overdue = ageMs > cadenceMs
      const daysAgo = Math.floor(ageMs / 86400_000)
      return {
        ...base,
        status: overdue ? 'overdue' : 'ok',
        latest: item.last_checked,
        summary: overdue
          ? `Overdue: last checked ${daysAgo}d ago (cadence ${item.cadence})`
          : `Checked ${daysAgo}d ago (cadence ${item.cadence})`,
      }
    }
  }
}

async function runPool<T, R>(items: T[], concurrency: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let idx = 0
  async function worker() {
    while (idx < items.length) {
      const i = idx++
      out[i] = await fn(items[i]!)
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()))
  return out
}

async function readTaskRuns(): Promise<Record<string, TaskRunRecord>> {
  const cached = await readCache<Record<string, TaskRunRecord>>(TASK_RUNS_CACHE_KEY)
  return cached?.data ?? {}
}

async function saveTaskRun(record: TaskRunRecord): Promise<void> {
  const lockTarget = path.join(getCacheDir(), `${TASK_RUNS_CACHE_KEY}.json`)
  await withFileLock(lockTarget, async () => {
    const existing = await readTaskRuns()
    existing[`${record.repoKey}::${record.taskId}`] = record
    await writeCache(TASK_RUNS_CACHE_KEY, existing)
  })
}

const WATCHERS_CACHE_KEY = 'watchers_snapshot_v3'
let inFlightWatchers: Promise<WatchersSnapshot> | null = null
/** Checks are numbered as they start, so that a slow one doesn't replace the result of a later one. */
let lastStartedCheck = 0
let lastSavedCheck = 0
let saving = Promise.resolve()

async function withLatestTaskRuns(snapshot: WatchersSnapshot): Promise<WatchersSnapshot> {
  const runs = await readTaskRuns()
  const tasks = snapshot.tasks.map((t) => {
    const lastRun = runs[`${t.repoKey}::${t.id}`] ?? t.lastRun
    const cadenceMs = parseCadenceMs(t.cadence)
    const isOverdue = Boolean(cadenceMs && (!lastRun || Date.now() - Date.parse(lastRun.ranAt) > cadenceMs))
    return { ...t, lastRun, isOverdue }
  })
  return { ...snapshot, fromCache: true, tasks }
}

/** Reads the cached watchers snapshot from disk without triggering any upstream network work. */
export async function readCachedWatchersSnapshot(): Promise<WatchersSnapshot | null> {
  const cached = await readCache<WatchersSnapshot>(WATCHERS_CACHE_KEY)
  if (!cached) return null
  return withLatestTaskRuns(cached.data)
}

export async function collectWatchersSnapshot(options?: {
  force?: boolean
  githubOwner?: string | null
}): Promise<WatchersSnapshot> {
  if (!options?.force) {
    const cached = await readCache<WatchersSnapshot>(WATCHERS_CACHE_KEY, WATCHERS_TTL_MS)
    if (cached) {
      if (!cached.isFresh) {
        void refreshWatchersSnapshot({ force: false, githubOwner: options?.githubOwner }).catch(() => {})
      }
      return withLatestTaskRuns(cached.data)
    }
  }

  return refreshWatchersSnapshot(options)
}

function refreshWatchersSnapshot(options?: {
  force?: boolean
  githubOwner?: string | null
}): Promise<WatchersSnapshot> {
  if (!options?.force && inFlightWatchers) {
    return inFlightWatchers
  }
  const promise = computeWatchersSnapshot(options).finally(() => {
    if (inFlightWatchers === promise) {
      inFlightWatchers = null
    }
  })
  if (!options?.force) {
    inFlightWatchers = promise
  }
  return promise
}

async function computeWatchersSnapshot(options?: {
  force?: boolean
  githubOwner?: string | null
}): Promise<WatchersSnapshot> {
  const check = ++lastStartedCheck

  const [workspaceRoots, allowedHostOwners] = await Promise.all([getEnabledWorkspaceRoots(), getAllowedHostOwners()])
  const ownerFilter = options?.githubOwner ? options.githubOwner : allowedHostOwners.size > 0 ? allowedHostOwners : null
  const [ws, taskRuns] = await Promise.all([scanWorkspace(workspaceRoots, ownerFilter), readTaskRuns()])

  const requests: GithubRequests = new Map()
  const templateTags = new Map<string, Promise<TemplateTag>>()
  const latestTemplateTag = (template: string): Promise<TemplateTag> => {
    const key = template.toLowerCase()
    const clone = ws.repos.find((r) => r.host === 'github.com' && r.remoteFullNameLower === key)
    const known = templateTags.get(key) ?? getLatestTemplateTag(template, clone?.localPath ?? null, requests)
    templateTags.set(key, known)
    return known
  }

  const manifestErrors: ManifestError[] = []
  const watchers: WatchCheckResult[] = []
  const tasks: ResolvedTask[] = []
  const manifestWork: Array<{ repo: LocalRepoScan; item: WatchItem; linkedTaskIds: string[] }> = []
  const copierWork: Array<{ repo: LocalRepoScan; copier: { commit: string; srcPath: string | null } }> = []

  for (const repo of ws.repos) {
    const { manifest, filePath, error } = await readRepoManifest(repo.localPath)
    if (error && filePath) {
      manifestErrors.push({ repoKey: repo.repoKey, filePath, message: error })
    }

    const declaredNames = new Set<string>()
    if (manifest) {
      for (const task of manifest.tasks) {
        const lastRun = taskRuns[`${repo.repoKey}::${task.id}`] ?? null
        const cadenceMs = parseCadenceMs(task.cadence)
        const isOverdue = Boolean(cadenceMs && (!lastRun || Date.now() - Date.parse(lastRun.ranAt) > cadenceMs))
        tasks.push({
          repoKey: repo.repoKey,
          repoFullName: repo.remoteFullName,
          localPath: repo.localPath,
          id: task.id,
          name: task.name,
          kind: task.kind,
          cmd: task.cmd ?? null,
          watch: task.watch ?? null,
          cadence: task.cadence ?? null,
          playbook: task.playbook ?? null,
          prompt: task.prompt ?? null,
          lastRun,
          isOverdue,
        })
      }

      for (const item of manifest.watch) {
        declaredNames.add(item.name.toLowerCase())
        const linkedTaskIds = manifest.tasks
          .filter((t) => t.watch?.toLowerCase() === item.name.toLowerCase())
          .map((t) => t.id)
        manifestWork.push({ repo, item, linkedTaskIds })
      }
    }

    // Built-in 1: .copier-answers.yml template drift
    const copier = await parseCopierAnswers(repo.localPath)
    if (copier) copierWork.push({ repo, copier })

    // Built-in 2: Read-only AGENTS.md ## Specs table inventory
    const agentsSpecs = await parseAgentsMdSpecs(repo.localPath)
    for (const spec of agentsSpecs) {
      if (declaredNames.has(spec.name.toLowerCase())) continue
      watchers.push({
        id: `${repo.repoKey}::agents::${spec.name}`,
        repoKey: repo.repoKey,
        repoFullName: repo.remoteFullName,
        name: spec.name,
        source: 'agents-md',
        type: 'agents-spec',
        status: 'unconfigured',
        pinned: spec.targets || null,
        pinSource: 'AGENTS.md',
        latest: null,
        summary: spec.updateCheck
          ? `AGENTS.md spec · check: ${spec.updateCheck}`
          : 'Documented in AGENTS.md (add .repodeck.toml for live drift checks)',
        upstreamUrl: spec.url,
        diffUrl: null,
        code: spec.code,
        playbook: 'AGENTS.md',
        checkedAt: null,
        linkedTaskIds: [],
      })
    }
  }

  // Evaluate declared .repodeck.toml watchers concurrently (bounded pool of 6)
  const manifestResults = await runPool(manifestWork, 6, ({ repo, item, linkedTaskIds }) =>
    checkWatchItem(repo, item, linkedTaskIds, requests),
  )
  watchers.push(...manifestResults)
  watchers.push(
    ...(await runPool(copierWork, 6, ({ repo, copier }) => checkCopierTemplate(repo, copier, latestTemplateTag))),
  )
  const ownTemplate = await templateTags.get('phil65/copier-phil65')

  // Sort: drifted & overdue first, then errors, then ok, then unconfigured AGENTS.md specs
  const statusRank: Record<WatchCheckResult['status'], number> = {
    drifted: 0,
    overdue: 1,
    error: 2,
    ok: 3,
    unknown: 4,
    unconfigured: 5,
  }
  watchers.sort((a, b) => {
    const dr = statusRank[a.status] - statusRank[b.status]
    if (dr !== 0) return dr
    const repoCmp = a.repoKey.localeCompare(b.repoKey)
    return repoCmp !== 0 ? repoCmp : a.name.localeCompare(b.name)
  })

  const snapshot: WatchersSnapshot = {
    generatedAt: new Date().toISOString(),
    fromCache: false,
    watchers,
    tasks,
    manifestErrors,
    copierLatestTag: ownTemplate?.failure ? null : (ownTemplate?.latest ?? null),
  }

  // One write after the other, or the older one could still end last
  saving = saving.then(async () => {
    if (check < lastSavedCheck) return
    lastSavedCheck = check
    await writeCache(WATCHERS_CACHE_KEY, snapshot)
  })
  await saving
  return check < lastSavedCheck ? ((await readCachedWatchersSnapshot()) ?? snapshot) : snapshot
}

function runShellCommandInProcessGroup(
  cmd: string,
  cwd: string,
  timeoutMs: number,
): Promise<{ exitCode: number; output: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    const child = spawn('bash', ['-lc', cmd], {
      cwd,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const out = outputTail(MAX_TASK_OUTPUT)
    let timedOut = false
    let settled = false

    child.stdout?.on('data', (chunk: Buffer) => out.append(chunk.toString('utf8')))
    child.stderr?.on('data', (chunk: Buffer) => out.append(chunk.toString('utf8')))

    const killGroup = (signal: NodeJS.Signals) => {
      if (!child.pid) return
      try {
        process.kill(-child.pid, signal)
      } catch {
        try {
          child.kill(signal)
        } catch {
          // already exited
        }
      }
    }

    const timer = setTimeout(() => {
      timedOut = true
      killGroup('SIGTERM')
      // Not only while the shell is there: what it started can ignore SIGTERM
      setTimeout(() => killGroup('SIGKILL'), 2000)
    }, timeoutMs)

    const finish = (code: number) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const suffix = timedOut ? `\n[Timed out after ${Math.round(timeoutMs / 1000)}s — terminated process group]` : ''
      resolve({
        exitCode: timedOut ? 124 : code,
        output: `${out}${suffix}`.trim(),
        timedOut,
      })
    }

    child.on('error', (err) => {
      out.append(`\n${err.message}`)
      finish(1)
    })
    // The time limit is for the command, not for the rest of its output
    child.on('exit', () => clearTimeout(timer))
    onCommandEnd(child, (code) => finish(code ?? 1))
  })
}

/** The tasks this process runs right now, by checkout and task id. */
const runningTasks = new Set<string>()

export async function executeDeclaredTask(params: { repoKey: string; taskId: string }): Promise<TaskRunRecord> {
  const repoPath = await resolveRepoLocalPath(params.repoKey)
  if (!repoPath) {
    throw new Error(`Repository "${params.repoKey}" has no local checkout in enabled workspaces`)
  }
  const { manifest, error } = await readRepoManifest(repoPath)
  if (!manifest) {
    throw new Error(error ?? `No .repodeck.toml found in ${params.repoKey}`)
  }
  const task = manifest.tasks.find((t) => t.id === params.taskId)
  if (!task || !task.cmd) {
    throw new Error(`Runnable task "${params.taskId}" not found in ${params.repoKey}/.repodeck.toml`)
  }

  const timeoutMs = (task.timeout ?? 300) * 1000
  const runningKey = `${repoPath}::${task.id}`
  if (runningTasks.has(runningKey)) throw new Error(`Task "${task.id}" is already running in ${params.repoKey}`)
  runningTasks.add(runningKey)
  const t0 = Date.now()
  const { exitCode, output } = await runShellCommandInProcessGroup(task.cmd, repoPath, timeoutMs).finally(() =>
    runningTasks.delete(runningKey),
  )

  // `repoKey` may be a short name; the watchers look runs up by the full key
  const repo = (await listLocalRepoPaths()).find((r) => r.path === repoPath)
  const record: TaskRunRecord = {
    repoKey: repo?.repoKey ?? params.repoKey,
    taskId: params.taskId,
    ranAt: new Date().toISOString(),
    ok: exitCode === 0,
    exitCode,
    durationMs: Date.now() - t0,
    output,
  }

  await saveTaskRun(record)
  return record
}
