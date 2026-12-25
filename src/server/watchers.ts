import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import semver from 'semver'
import { parse as parseToml } from 'smol-toml'
import { repodeckManifestSchema } from '../lib/manifest-schema'
import { compareVersions, parsePep440, type VersionEcosystem } from '../lib/versions'
import { getAllowedHostOwners } from './accounts'
import { readCache, writeCache } from './cache'
import { getCacheDir } from './config'
import { getGithubToken } from './github'
import { withFileLock } from './json-store'
import { scanWorkspace } from './workspace'
import { getEnabledWorkspaceRoots, resolveRepoLocalPath } from './workspaces'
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

const WATCHERS_TTL_MS = 10 * 60 * 1000 // 10 minutes
const TASK_RUNS_CACHE_KEY = 'task_runs_v1'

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

function normalizeHttpSchemaContent(raw: string, normalizeJson: boolean): string {
  const stripped = raw.replace(/^\uFEFF/, '')
  if (!normalizeJson) return stripped
  try {
    return stableJsonStringify(JSON.parse(stripped))
  } catch {
    return stripped
  }
}

function isVersionLike(raw: string): boolean {
  const s = raw.trim()
  if (!s) return false
  return Boolean(parsePep440(s) || semver.valid(s.replace(/^v/i, '')))
}

function stripSharedPrefix(a: string, b: string, prefix?: string): [string, string] {
  if (prefix && a.startsWith(prefix) && b.startsWith(prefix)) {
    return [a.slice(prefix.length), b.slice(prefix.length)]
  }
  return [a, b]
}

function comparePinToLatest(
  pinned: string,
  latest: string,
  opts?: { ecosystem?: VersionEcosystem; prefix?: string },
): 'behind' | 'equal' | 'ahead' {
  if (pinned === latest) return 'equal'
  const [p, l] = stripSharedPrefix(pinned, latest, opts?.prefix)
  if (p === l) return 'equal'
  if (isVersionLike(p) && isVersionLike(l)) {
    const cmp = compareVersions(p, l, opts?.ecosystem)
    if (cmp < 0) return 'behind'
    if (cmp > 0) return 'ahead'
    return 'equal'
  }
  return 'behind'
}

const COPIER_GIT_DESCRIBE_RE = /^(.+)-(\d+)-g[0-9a-f]+$/i

function parseGithubTemplateRepo(srcPath: string | null): string | null {
  if (!srcPath) return 'phil65/copier-phil65'
  const s = srcPath.trim()
  const ghShort = s.match(/^gh:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i)
  if (ghShort?.[1]) return ghShort[1]
  const scp = s.match(/^git@github\.com:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i)
  if (scp?.[1]) return scp[1]
  try {
    const u = new URL(s)
    if (u.host.toLowerCase().replace(/^www\./, '') === 'github.com') {
      const cleaned = u.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '')
      if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(cleaned)) return cleaned
    }
  } catch {
    // Non-URL (e.g. local path)
  }
  return null
}

function isValidIsoCalendarDate(raw: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return false
  const ts = Date.parse(`${raw}T00:00:00Z`)
  if (Number.isNaN(ts)) return false
  return new Date(ts).toISOString().slice(0, 10) === raw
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

async function resolvePin(repoPath: string, item: WatchItem): Promise<{ value: string | null; error?: string }> {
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
      if (!line) {
        return { value: null, error: `No pin value found in pin_file: ${item.pin_file}` }
      }
      return { value: line }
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
      const str = val !== undefined && val !== null ? String(val).trim() : ''
      if (!str) {
        return { value: null, error: `No value at ${item.pin_toml}` }
      }
      return { value: str }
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
      const str = val !== undefined && val !== null ? String(val).trim() : ''
      if (!str) {
        return { value: null, error: `No value at ${item.pin_json}` }
      }
      return { value: str }
    } catch {
      return { value: null, error: `Failed reading pin_json: ${item.pin_json}` }
    }
  }
  if (item.pin_regex) {
    try {
      const raw = await fs.readFile(path.join(repoPath, item.pin_regex.file), 'utf8')
      const re = new RegExp(item.pin_regex.pattern, 'm')
      const m = raw.match(re)
      const str = (m?.[1] ?? m?.[0] ?? null)?.trim() ?? ''
      if (!str) {
        return { value: null, error: `pin_regex did not match in ${item.pin_regex.file}` }
      }
      return { value: str }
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
      const parsed = repodeckManifestSchema.safeParse(tomlObj)
      if (!parsed.success) {
        const msg = parsed.error.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`).join('; ')
        return { manifest: null, filePath, error: msg }
      }
      return { manifest: parsed.data, filePath, error: null }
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

async function fetchLatestGithubRepoTag(repoFullName: string): Promise<{ tag: string | null; failure: string | null }> {
  let failure: string | null = null
  const tags = await githubRestEtag<Array<{ name: string }>>(
    `/repos/${repoFullName}/tags?per_page=10`,
    `watch_gh_tags_${repoFullName.replace(/[^a-zA-Z0-9_-]/g, '_')}`,
    (reason) => {
      failure = reason
    },
  )
  return { tag: tags?.[0]?.name ?? null, failure }
}

const MAX_GITHUB_LIST_PAGES = 5
const GITHUB_LIST_PER_PAGE = 100

async function findFirstInGithubPages<T>(
  buildEndpoint: (page: number, perPage: number) => string,
  cacheKeyBase: string,
  predicate: (entry: T) => boolean,
  onFailure: (reason: string) => void,
): Promise<{ match: T } | { notFound: true; exhaustedCap: boolean; scanned: number } | { failed: true }> {
  let scanned = 0
  for (let page = 1; page <= MAX_GITHUB_LIST_PAGES; page++) {
    const cacheKey = page === 1 ? cacheKeyBase : `${cacheKeyBase}_p${page}`
    const items = await githubRestEtag<T[]>(buildEndpoint(page, GITHUB_LIST_PER_PAGE), cacheKey, onFailure)
    if (!items) {
      return page === 1 ? { failed: true } : { notFound: true, exhaustedCap: false, scanned }
    }
    const found = items.find(predicate)
    if (found) return { match: found }
    scanned += items.length
    if (items.length < GITHUB_LIST_PER_PAGE) {
      return { notFound: true, exhaustedCap: false, scanned }
    }
  }
  return { notFound: true, exhaustedCap: true, scanned }
}

/** On failure, falls back to the cached answer (or null) and reports why through `onFailure`. */
async function githubRestEtag<T>(
  endpoint: string,
  cacheKey: string,
  onFailure?: (reason: string) => void,
): Promise<T | null> {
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
    if (res.status === 304 && cached) return cached.data
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const data = (await res.json()) as T
    await writeCache(cacheKey, data, res.headers.get('etag') ?? undefined)
    return data
  } catch (err) {
    onFailure?.(err instanceof Error ? err.message : String(err))
    return cached?.data ?? null
  }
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
): Promise<WatchCheckResult> {
  let failure: string | null = null
  const result = await runWatchCheck(repo, item, linkedTaskIds, (reason) => {
    failure = reason
  })
  if (!failure) return result
  if (result.latest === null) return { ...result, summary: `${result.summary} (${failure})` }
  // Cached data can still show drift, but it can't vouch for "up to date".
  return {
    ...result,
    status: result.status === 'ok' ? 'error' : result.status,
    summary: `GitHub check failed (${failure}); last known: ${result.summary}`,
  }
}

async function runWatchCheck(
  repo: LocalRepoScan,
  item: WatchItem,
  linkedTaskIds: string[],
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
      const found = await findFirstInGithubPages<{
        tag_name: string
        prerelease: boolean
        draft: boolean
        html_url: string
      }>(
        (page, perPage) => `/repos/${item.repo}/releases?per_page=${perPage}&page=${page}`,
        `watch_gh_rel_${item.repo}`,
        (r) => {
          if (r.draft) return false
          if (!item.include_prereleases && r.prerelease) return false
          if (item.prefix && !r.tag_name.startsWith(item.prefix)) return false
          return true
        },
        onGithubFailure,
      )
      if ('failed' in found) {
        return { ...base, upstreamUrl, status: 'error', latest: null, summary: 'Failed to fetch releases' }
      }
      if ('notFound' in found) {
        return {
          ...base,
          upstreamUrl,
          status: found.exhaustedCap ? 'error' : 'unknown',
          latest: null,
          summary: found.exhaustedCap
            ? `No matching release in the newest ${found.scanned}`
            : item.prefix
              ? `No release matching prefix "${item.prefix}"`
              : 'No releases found',
        }
      }
      const match = found.match
      const latest = match.tag_name
      const normalizedPin =
        pinned && item.prefix && !pinned.startsWith(item.prefix) ? `${item.prefix}${pinned}` : pinned
      const rel = normalizedPin ? comparePinToLatest(normalizedPin, latest, { prefix: item.prefix }) : null
      const drifted = rel === 'behind'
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
            : rel === 'ahead'
              ? `Up to date (pin ${normalizedPin} is ahead of ${latest})`
              : `Up to date (${latest})`,
      }
    }

    case 'github-tag': {
      const upstreamUrl = item.url ?? `https://github.com/${item.repo}/tags`
      const found = await findFirstInGithubPages<{ name: string }>(
        (page, perPage) => `/repos/${item.repo}/tags?per_page=${perPage}&page=${page}`,
        `watch_gh_tags_${item.repo}`,
        (t) => (!item.prefix ? true : t.name.startsWith(item.prefix)),
        onGithubFailure,
      )
      if ('failed' in found) {
        return { ...base, upstreamUrl, status: 'error', latest: null, summary: 'Failed to fetch tags' }
      }
      if ('notFound' in found) {
        return {
          ...base,
          upstreamUrl,
          status: found.exhaustedCap ? 'error' : 'unknown',
          latest: null,
          summary: found.exhaustedCap ? `No matching tag in the newest ${found.scanned}` : 'No matching tags',
        }
      }
      const latest = found.match.name
      const normalizedPin =
        pinned && item.prefix && !pinned.startsWith(item.prefix) ? `${item.prefix}${pinned}` : pinned
      const rel = normalizedPin ? comparePinToLatest(normalizedPin, latest, { prefix: item.prefix }) : null
      const drifted = rel === 'behind'
      const diffUrl =
        normalizedPin && drifted
          ? `https://github.com/${item.repo}/compare/${encodeURIComponent(normalizedPin)}...${encodeURIComponent(latest)}`
          : `https://github.com/${item.repo}/releases/tag/${encodeURIComponent(latest)}`
      return {
        ...base,
        upstreamUrl,
        diffUrl,
        status: !normalizedPin ? 'unknown' : drifted ? 'drifted' : 'ok',
        latest,
        summary: !normalizedPin
          ? `Latest tag is ${latest}`
          : drifted
            ? `New tag: ${normalizedPin} → ${latest}`
            : rel === 'ahead'
              ? `Up to date (pin ${normalizedPin} is ahead of ${latest})`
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
      const compare = await githubRestEtag<{
        ahead_by?: number
        html_url?: string
        commits?: Array<{ sha: string; commit?: { message?: string } }>
        files?: Array<{ filename: string; previous_filename?: string }>
      }>(
        `/repos/${item.repo}/compare/${encodeURIComponent(pinned)}...${encodeURIComponent(branch)}`,
        `watch_gh_cmp_${item.repo}_${pinned.slice(0, 10)}_${branch}`,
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
        const matchesWatched = (file: string | undefined) =>
          Boolean(file && item.paths!.some((p) => file === p || file.startsWith(`${p.replace(/\/$/, '')}/`)))
        const touched = compare.files.filter((f) => matchesWatched(f.filename) || matchesWatched(f.previous_filename))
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
          details: touched
            .slice(0, 10)
            .map((f) => (f.previous_filename ? `${f.previous_filename} → ${f.filename}` : f.filename)),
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
          .slice(-6)
          .reverse()
          .map((c) => `${c.sha.slice(0, 7)} ${(c.commit?.message ?? '').split('\n')[0]}`),
      }
    }

    case 'github-pr': {
      const pr = await githubRestEtag<{
        state: string
        merged: boolean
        title: string
        html_url: string
        commits: number
        updated_at: string
        head?: { sha?: string }
      }>(`/repos/${item.repo}/pulls/${item.number}`, `watch_gh_pr_${item.repo}_${item.number}`, onGithubFailure)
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
        const rel = pinned && latest ? comparePinToLatest(pinned, latest, { ecosystem: 'npm' }) : null
        const drifted = rel === 'behind'
        return {
          ...base,
          upstreamUrl,
          status: !pinned || !latest ? 'unknown' : drifted ? 'drifted' : 'ok',
          latest,
          summary: drifted
            ? `npm ${pinned} → ${latest}`
            : rel === 'ahead'
              ? `npm ${latest} (pin ${pinned} is ahead)`
              : `npm ${latest ?? 'unknown'}`,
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
        const rel = pinned && latest ? comparePinToLatest(pinned, latest, { ecosystem: 'pypi' }) : null
        const drifted = rel === 'behind'
        return {
          ...base,
          upstreamUrl,
          status: !pinned || !latest ? 'unknown' : drifted ? 'drifted' : 'ok',
          latest,
          summary: drifted
            ? `PyPI ${pinned} → ${latest}`
            : rel === 'ahead'
              ? `PyPI ${latest} (pin ${pinned} is ahead)`
              : `PyPI ${latest ?? 'unknown'}`,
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
        const rel = pinned && latest ? comparePinToLatest(pinned, latest, { ecosystem: 'crates' }) : null
        const drifted = rel === 'behind'
        return {
          ...base,
          upstreamUrl,
          status: !pinned || !latest ? 'unknown' : drifted ? 'drifted' : 'ok',
          latest,
          summary: drifted
            ? `crate ${pinned} → ${latest}`
            : rel === 'ahead'
              ? `crate ${latest} (pin ${pinned} is ahead)`
              : `crate ${latest ?? 'unknown'}`,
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
      if (!isValidIsoCalendarDate(item.last_checked)) {
        return {
          ...base,
          status: 'error',
          latest: item.last_checked,
          summary: `Invalid last_checked date: ${item.last_checked}`,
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
let watchersRunSeq = 0
let lastSavedWatchersSeq = 0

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
  const seq = ++watchersRunSeq
  const cacheKey = WATCHERS_CACHE_KEY

  const [workspaceRoots, allowedHostOwners] = await Promise.all([getEnabledWorkspaceRoots(), getAllowedHostOwners()])
  const ownerFilter = options?.githubOwner ? options.githubOwner : allowedHostOwners.size > 0 ? allowedHostOwners : null
  const [ws, taskRuns] = await Promise.all([scanWorkspace(workspaceRoots, ownerFilter), readTaskRuns()])

  const copierTagCache = new Map<string, Promise<{ tag: string | null; failure: string | null }>>()
  const getTemplateTag = (templateRepo: string) => {
    let p = copierTagCache.get(templateRepo)
    if (!p) {
      p = fetchLatestGithubRepoTag(templateRepo)
      copierTagCache.set(templateRepo, p)
    }
    return p
  }

  const manifestErrors: ManifestError[] = []
  const watchers: WatchCheckResult[] = []
  const tasks: ResolvedTask[] = []
  const manifestWork: Array<{ repo: LocalRepoScan; item: WatchItem; linkedTaskIds: string[] }> = []
  const copierWork: Array<{ repo: LocalRepoScan; commit: string; srcPath: string | null }> = []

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
    if (copier) {
      copierWork.push({ repo, commit: copier.commit, srcPath: copier.srcPath })
    }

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

  // Evaluate Copier template watchers against each template's own GitHub repo
  const copierResults = await runPool(copierWork, 6, async ({ repo, commit, srcPath }): Promise<WatchCheckResult> => {
    const templateRepo = parseGithubTemplateRepo(srcPath)
    const nowIso = new Date().toISOString()
    if (!templateRepo) {
      return {
        id: `${repo.repoKey}::copier-template`,
        repoKey: repo.repoKey,
        repoFullName: repo.remoteFullName,
        name: 'copier template',
        source: 'copier',
        type: 'copier-template',
        status: 'unknown',
        pinned: commit,
        pinSource: '.copier-answers.yml (_commit)',
        latest: null,
        summary: `Non-GitHub Copier template (${srcPath ?? 'unknown'})`,
        upstreamUrl: null,
        diffUrl: null,
        code: ['.copier-answers.yml'],
        playbook: null,
        checkedAt: nowIso,
        linkedTaskIds: [],
      }
    }

    const templateName = `${templateRepo.split('/')[1] ?? templateRepo} template`
    const upstreamUrl = `https://github.com/${templateRepo}`
    const { tag: latestTag, failure } = await getTemplateTag(templateRepo)

    if (!latestTag) {
      return {
        id: `${repo.repoKey}::copier-template`,
        repoKey: repo.repoKey,
        repoFullName: repo.remoteFullName,
        name: templateName,
        source: 'copier',
        type: 'copier-template',
        status: failure ? 'error' : 'unknown',
        pinned: commit,
        pinSource: '.copier-answers.yml (_commit)',
        latest: null,
        summary: failure ? `Failed to fetch template tags (${failure})` : 'No template tags found',
        upstreamUrl,
        diffUrl: null,
        code: ['.copier-answers.yml'],
        playbook: null,
        checkedAt: nowIso,
        linkedTaskIds: [],
      }
    }

    const describeMatch = COPIER_GIT_DESCRIBE_RE.exec(commit)
    const effectiveCommit = describeMatch?.[1] ?? commit
    const rel = comparePinToLatest(effectiveCommit, latestTag)
    const isAhead = rel === 'ahead' || (Boolean(describeMatch) && rel === 'equal')
    const drifted = rel === 'behind'

    const baseSummary = drifted
      ? `Template behind: ${commit} → ${latestTag}`
      : isAhead
        ? `Template ahead (${commit} vs ${latestTag})`
        : `Template current (${commit})`

    const status: WatchCheckResult['status'] = failure ? (drifted ? 'drifted' : 'error') : drifted ? 'drifted' : 'ok'
    const summary = failure ? `GitHub check failed (${failure}); last known: ${baseSummary}` : baseSummary

    return {
      id: `${repo.repoKey}::copier-template`,
      repoKey: repo.repoKey,
      repoFullName: repo.remoteFullName,
      name: templateName,
      source: 'copier',
      type: 'copier-template',
      status,
      pinned: commit,
      pinSource: '.copier-answers.yml (_commit)',
      latest: latestTag,
      summary,
      upstreamUrl,
      diffUrl: drifted
        ? `https://github.com/${templateRepo}/compare/${encodeURIComponent(commit)}...${encodeURIComponent(latestTag)}`
        : null,
      code: ['.copier-answers.yml'],
      playbook: null,
      checkedAt: nowIso,
      linkedTaskIds: [],
    }
  })
  watchers.push(...copierResults)

  const copierLatestTag = copierTagCache.has('phil65/copier-phil65')
    ? (await copierTagCache.get('phil65/copier-phil65')!).tag
    : null

  // Evaluate declared .repodeck.toml watchers concurrently (bounded pool of 6)
  const manifestResults = await runPool(manifestWork, 6, ({ repo, item, linkedTaskIds }) =>
    checkWatchItem(repo, item, linkedTaskIds),
  )
  watchers.push(...manifestResults)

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
    copierLatestTag,
  }

  if (seq >= lastSavedWatchersSeq) {
    lastSavedWatchersSeq = seq
    await writeCache(cacheKey, snapshot)
  }
  return snapshot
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

    const MAX_CAPTURE = 4 * 1024 * 1024
    let out = ''
    let timedOut = false
    let settled = false

    const append = (chunk: Buffer) => {
      if (out.length >= MAX_CAPTURE) return
      out += chunk.toString('utf8')
      if (out.length > MAX_CAPTURE) {
        out = out.slice(-MAX_CAPTURE)
      }
    }

    child.stdout?.on('data', append)
    child.stderr?.on('data', append)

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

    let sigkillTimer: ReturnType<typeof setTimeout> | null = null
    const timer = setTimeout(() => {
      timedOut = true
      killGroup('SIGTERM')
      sigkillTimer = setTimeout(() => killGroup('SIGKILL'), 2000)
    }, timeoutMs)

    const finish = (code: number) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (sigkillTimer) clearTimeout(sigkillTimer)
      const trimmed = out.trim()
      const suffix = timedOut ? `\n[Timed out after ${Math.round(timeoutMs / 1000)}s — terminated process group]` : ''
      resolve({
        exitCode: timedOut ? 124 : code,
        output: `${trimmed}${suffix}`.trim(),
        timedOut,
      })
    }

    child.on('error', (err) => {
      out += `\n${err.message}`
      finish(1)
    })
    child.on('close', (code) => {
      finish(code ?? 1)
    })
  })
}

const runningDeclaredTasks = new Set<string>()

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

  const activeKey = `${repoPath}::${params.taskId}`
  if (runningDeclaredTasks.has(activeKey)) {
    throw new Error(`Task "${params.taskId}" is already running in ${params.repoKey}`)
  }
  runningDeclaredTasks.add(activeKey)

  const timeoutMs = (task.timeout ?? 300) * 1000
  const t0 = Date.now()
  let exitCode: number
  let output: string
  try {
    ;({ exitCode, output } = await runShellCommandInProcessGroup(task.cmd, repoPath, timeoutMs))
  } finally {
    runningDeclaredTasks.delete(activeKey)
  }

  const record: TaskRunRecord = {
    repoKey: params.repoKey,
    taskId: params.taskId,
    ranAt: new Date().toISOString(),
    ok: exitCode === 0,
    exitCode,
    durationMs: Date.now() - t0,
    output: output.slice(-8000),
  }

  await saveTaskRun(record)
  return record
}
