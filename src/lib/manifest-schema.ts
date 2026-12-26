import { z } from 'zod'

/**
 * Formal schema for `.repodeck.toml` (v1)
 *
 * A lightweight, language-agnostic manifest placed in a repository root to
 * declare upstream specs/dependencies to monitor for drift (`[[watch]]`) and
 * repeatable verification/sync tasks (`[[tasks]]`).
 */

const pinRegexShape = {
  file: z.string().min(1).describe('Repo-relative file path to search'),
  pattern: z.string().min(1).describe('Regex with capture group 1 (or full match) for the pinned value'),
}

export const pinRegexSchema = z.strictObject(pinRegexShape)
const lenientPinRegexSchema = z.object(pinRegexShape)

const makePinFieldsShape = (regexSchema: z.ZodType<{ file: string; pattern: string }>) => ({
  pin: z.string().min(1).optional().describe('Literal pinned version, tag, commit SHA, or SHA-256'),
  pin_file: z
    .string()
    .min(1)
    .optional()
    .describe('Repo-relative file whose trimmed contents (or SHA-256 for http-schema) hold the pin'),
  pin_toml: z.string().min(1).optional().describe('TOML pointer in format "path/to/file.toml#section.key"'),
  pin_json: z.string().min(1).optional().describe('JSON pointer in format "path/to/file.json#a.b.c"'),
  pin_regex: regexSchema.optional().describe('Regex extraction from a repo-relative file'),
})

export const pinFieldsSchema = z.strictObject(makePinFieldsShape(pinRegexSchema))

const makeWatchCommonShape = (regexSchema: z.ZodType<{ file: string; pattern: string }>) => ({
  ...makePinFieldsShape(regexSchema),
  name: z.string().min(1).describe('Human-readable name for this upstream spec or dependency'),
  url: z.string().url().optional().describe('Optional documentation or reference URL'),
  code: z.array(z.string().min(1)).optional().describe('Repo-relative paths that implement or consume this spec'),
  playbook: z.string().min(1).optional().describe('Repo-relative doc or URL explaining how to sync with upstream'),
  notes: z.string().optional().describe('Short context or caveats'),
})

const watchCommonShape = makeWatchCommonShape(pinRegexSchema)
const lenientWatchCommonShape = makeWatchCommonShape(lenientPinRegexSchema)

const githubRepoPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

const githubReleaseFields = {
  type: z.literal('github-release'),
  repo: z.string().regex(githubRepoPattern, 'Must be owner/repo'),
  prefix: z.string().optional().describe('Only match releases whose tag starts with this prefix'),
  include_prereleases: z.boolean().optional().default(false),
}
const githubTagFields = {
  type: z.literal('github-tag'),
  repo: z.string().regex(githubRepoPattern, 'Must be owner/repo'),
  prefix: z.string().optional().describe('Only match tags starting with this prefix'),
}
const githubCommitsFields = {
  type: z.literal('github-commits'),
  repo: z.string().regex(githubRepoPattern, 'Must be owner/repo'),
  branch: z.string().optional().describe('Branch to inspect (defaults to repo default branch)'),
  paths: z.array(z.string().min(1)).optional().describe('Only count commits touching one of these repo-relative paths'),
}
const githubPrFields = {
  type: z.literal('github-pr'),
  repo: z.string().regex(githubRepoPattern, 'Must be owner/repo'),
  number: z.number().int().positive(),
}
const httpSchemaFields = {
  type: z.literal('http-schema'),
  url: z.string().url(),
  format: z.enum(['openapi', 'json-schema', 'json', 'raw']).optional().default('raw'),
  normalize_json: z
    .boolean()
    .optional()
    .default(true)
    .describe('Canonicalize JSON key order before hashing to ignore cosmetic formatting diffs'),
  pin_sha256: z
    .string()
    .regex(/^[a-fA-F0-9]{7,64}$/, 'Hex SHA-256 prefix or full digest')
    .optional()
    .describe('Expected SHA-256 hex digest (or prefix) of the normalized payload'),
}
const npmWatchFields = {
  type: z.literal('npm'),
  package: z.string().min(1),
  dist_tag: z.string().optional().default('latest'),
}
const pypiWatchFields = {
  type: z.literal('pypi'),
  package: z.string().min(1),
}
const crateWatchFields = {
  type: z.literal('crate'),
  package: z.string().min(1),
}
const manualWatchFields = {
  type: z.literal('manual'),
  last_checked: z.iso.date('Use a date as YYYY-MM-DD').optional(),
  cadence: z
    .string()
    .regex(/^\d+[hdw]$/, 'Duration like 12h, 14d, 4w')
    .optional()
    .default('30d'),
}

export const githubReleaseWatchSchema = z.strictObject({ ...watchCommonShape, ...githubReleaseFields })
export const githubTagWatchSchema = z.strictObject({ ...watchCommonShape, ...githubTagFields })
export const githubCommitsWatchSchema = z.strictObject({ ...watchCommonShape, ...githubCommitsFields })
export const githubPrWatchSchema = z.strictObject({ ...watchCommonShape, ...githubPrFields })
export const httpSchemaWatchSchema = z.strictObject({ ...watchCommonShape, ...httpSchemaFields })
export const npmWatchSchema = z.strictObject({ ...watchCommonShape, ...npmWatchFields })
export const pypiWatchSchema = z.strictObject({ ...watchCommonShape, ...pypiWatchFields })
export const crateWatchSchema = z.strictObject({ ...watchCommonShape, ...crateWatchFields })
export const manualWatchSchema = z.strictObject({ ...watchCommonShape, ...manualWatchFields })

export const watchItemSchema = z.discriminatedUnion('type', [
  githubReleaseWatchSchema,
  githubTagWatchSchema,
  githubCommitsWatchSchema,
  githubPrWatchSchema,
  httpSchemaWatchSchema,
  npmWatchSchema,
  pypiWatchSchema,
  crateWatchSchema,
  manualWatchSchema,
])

const lenientWatchItemSchema = z.discriminatedUnion('type', [
  z.object({ ...lenientWatchCommonShape, ...githubReleaseFields }),
  z.object({ ...lenientWatchCommonShape, ...githubTagFields }),
  z.object({ ...lenientWatchCommonShape, ...githubCommitsFields }),
  z.object({ ...lenientWatchCommonShape, ...githubPrFields }),
  z.object({ ...lenientWatchCommonShape, ...httpSchemaFields }),
  z.object({ ...lenientWatchCommonShape, ...npmWatchFields }),
  z.object({ ...lenientWatchCommonShape, ...pypiWatchFields }),
  z.object({ ...lenientWatchCommonShape, ...crateWatchFields }),
  z.object({ ...lenientWatchCommonShape, ...manualWatchFields }),
])

const taskItemShape = {
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]*$/, 'Lowercase slug (a-z, 0-9, -, _)'),
  name: z.string().min(1),
  kind: z.enum(['check', 'verify', 'sync', 'release']).default('verify'),
  cmd: z.string().min(1).optional().describe('Local shell command to run inside the repo'),
  watch: z.string().min(1).optional().describe('Name of a [[watch]] item this task verifies or syncs'),
  cadence: z
    .string()
    .regex(/^\d+[hdw]$/, 'Duration like 12h, 14d, 4w')
    .optional(),
  timeout: z
    .number()
    .int()
    .positive()
    .max(3600)
    .optional()
    .describe('Optional command timeout in seconds (default 300)'),
  playbook: z.string().min(1).optional(),
  prompt: z.string().min(1).optional().describe('Agent prompt template used when generating a sync brief'),
}

export const taskItemSchema = z.strictObject(taskItemShape)
const lenientTaskItemSchema = z.object(taskItemShape)

const bumpShape = {
  setup: z
    .string()
    .min(1)
    .optional()
    .describe('Shell command a fresh checkout needs before its dependencies can be updated'),
  check: z
    .string()
    .min(1)
    .optional()
    .describe('Shell command that has to pass before RepoDeck commits updated dependencies'),
  release: z.boolean().optional().describe('Set to false if RepoDeck must not offer patch releases for this repo'),
}

export const repodeckManifestSchema = z.strictObject({
  schema_version: z.literal(1).default(1),
  stacks: z
    .array(z.string().min(1))
    .optional()
    .describe('Additional product stack tags merged with auto-detected stacks'),
  watch: z.array(watchItemSchema).optional().default([]),
  tasks: z.array(taskItemSchema).optional().default([]),
  bump: z.strictObject(bumpShape).optional().describe('How RepoDeck updates dependencies and releases'),
})

const lenientRepodeckManifestSchema = z.object({
  schema_version: z.literal(1).default(1),
  stacks: z.array(z.string().min(1)).optional(),
  watch: z.array(lenientWatchItemSchema).optional().default([]),
  tasks: z.array(lenientTaskItemSchema).optional().default([]),
  bump: z.object(bumpShape).optional(),
})

export type RepodeckManifest = z.infer<typeof repodeckManifestSchema>
export type WatchItem = z.infer<typeof watchItemSchema>
export type TaskItem = z.infer<typeof taskItemSchema>

function collectDuplicateDiagnostics(manifest: RepodeckManifest): string[] {
  const issues: string[] = []
  const seenWatch = new Set<string>()
  for (const w of manifest.watch) {
    const key = w.name.toLowerCase()
    if (seenWatch.has(key)) issues.push(`watch: duplicate watcher name "${w.name}"`)
    seenWatch.add(key)
  }
  const seenTasks = new Set<string>()
  for (const t of manifest.tasks) {
    if (seenTasks.has(t.id)) issues.push(`tasks: duplicate task id "${t.id}"`)
    seenTasks.add(t.id)
  }
  return issues
}

/**
 * Validates a parsed `.repodeck.toml` object strictly so misspelled keys and
 * duplicate watcher names / task ids are surfaced as manifest errors, while
 * still returning the usable manifest when the only issues are unrecognized keys
 * or duplicates.
 */
export function parseRepodeckManifest(raw: unknown): { manifest: RepodeckManifest | null; error: string | null } {
  const strict = repodeckManifestSchema.safeParse(raw)
  if (strict.success) {
    const dups = collectDuplicateDiagnostics(strict.data)
    return { manifest: strict.data, error: dups.length > 0 ? dups.join('; ') : null }
  }

  const strictErrors = strict.error.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`)
  const lenient = lenientRepodeckManifestSchema.safeParse(raw)
  if (lenient.success) {
    const dups = collectDuplicateDiagnostics(lenient.data)
    return { manifest: lenient.data, error: [...strictErrors, ...dups].join('; ') }
  }

  return { manifest: null, error: strictErrors.join('; ') }
}

export type WatchStatus = 'ok' | 'drifted' | 'overdue' | 'unknown' | 'error' | 'unconfigured'

export interface WatchCheckResult {
  id: string
  repoKey: string
  repoFullName: string
  name: string
  source: 'manifest' | 'copier' | 'agents-md'
  type: WatchItem['type'] | 'copier-template' | 'agents-spec'
  status: WatchStatus
  pinned: string | null
  /** Human-readable pin location (e.g. `schema/v1/VERSION`, `.repodeck.toml (pin)`). */
  pinSource?: string | null
  latest: string | null
  summary: string
  upstreamUrl: string | null
  diffUrl: string | null
  code: string[]
  playbook: string | null
  checkedAt: string | null
  /** Optional linked task IDs in the same repo */
  linkedTaskIds: string[]
  /** Optional extra detail (e.g. OpenAPI endpoint count or commit list) */
  details?: string[]
}

export interface TaskRunRecord {
  repoKey: string
  taskId: string
  ranAt: string
  ok: boolean
  exitCode: number
  durationMs: number
  output: string
}

export interface ResolvedTask {
  repoKey: string
  repoFullName: string
  localPath: string
  id: string
  name: string
  kind: TaskItem['kind']
  cmd: string | null
  watch: string | null
  cadence: string | null
  playbook: string | null
  prompt: string | null
  lastRun: TaskRunRecord | null
  isOverdue: boolean
}

export interface ManifestError {
  repoKey: string
  filePath: string
  message: string
}

export interface WatchersSnapshot {
  generatedAt: string
  fromCache: boolean
  watchers: WatchCheckResult[]
  tasks: ResolvedTask[]
  manifestErrors: ManifestError[]
  copierLatestTag: string | null
}
