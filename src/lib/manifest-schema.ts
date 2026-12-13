import { z } from 'zod'

/**
 * Formal schema for `.repodeck.toml` (v1)
 *
 * A lightweight, language-agnostic manifest placed in a repository root to
 * declare upstream specs/dependencies to monitor for drift (`[[watch]]`) and
 * repeatable verification/sync tasks (`[[tasks]]`).
 */

export const pinRegexSchema = z.object({
  file: z.string().min(1).describe('Repo-relative file path to search'),
  pattern: z
    .string()
    .min(1)
    .describe('Regex with capture group 1 (or full match) for the pinned value'),
})

export const pinFieldsSchema = z.object({
  pin: z.string().min(1).optional().describe('Literal pinned version, tag, commit SHA, or SHA-256'),
  pin_file: z
    .string()
    .min(1)
    .optional()
    .describe('Repo-relative file whose trimmed contents (or SHA-256 for http-schema) hold the pin'),
  pin_toml: z
    .string()
    .min(1)
    .optional()
    .describe('TOML pointer in format "path/to/file.toml#section.key"'),
  pin_json: z
    .string()
    .min(1)
    .optional()
    .describe('JSON pointer in format "path/to/file.json#a.b.c"'),
  pin_regex: pinRegexSchema.optional().describe('Regex extraction from a repo-relative file'),
})

const watchCommonSchema = pinFieldsSchema.extend({
  name: z.string().min(1).describe('Human-readable name for this upstream spec or dependency'),
  url: z.string().url().optional().describe('Optional documentation or reference URL'),
  code: z
    .array(z.string().min(1))
    .optional()
    .describe('Repo-relative paths that implement or consume this spec'),
  playbook: z
    .string()
    .min(1)
    .optional()
    .describe('Repo-relative doc or URL explaining how to sync with upstream'),
  notes: z.string().optional().describe('Short context or caveats'),
})

const githubRepoPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

export const githubReleaseWatchSchema = watchCommonSchema.extend({
  type: z.literal('github-release'),
  repo: z.string().regex(githubRepoPattern, 'Must be owner/repo'),
  prefix: z.string().optional().describe('Only match releases whose tag starts with this prefix'),
  include_prereleases: z.boolean().optional().default(false),
})

export const githubTagWatchSchema = watchCommonSchema.extend({
  type: z.literal('github-tag'),
  repo: z.string().regex(githubRepoPattern, 'Must be owner/repo'),
  prefix: z.string().optional().describe('Only match tags starting with this prefix'),
})

export const githubCommitsWatchSchema = watchCommonSchema.extend({
  type: z.literal('github-commits'),
  repo: z.string().regex(githubRepoPattern, 'Must be owner/repo'),
  branch: z.string().optional().describe('Branch to inspect (defaults to repo default branch)'),
  paths: z
    .array(z.string().min(1))
    .optional()
    .describe('Only count commits touching one of these repo-relative paths'),
})

export const githubPrWatchSchema = watchCommonSchema.extend({
  type: z.literal('github-pr'),
  repo: z.string().regex(githubRepoPattern, 'Must be owner/repo'),
  number: z.number().int().positive(),
})

export const httpSchemaWatchSchema = watchCommonSchema.extend({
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
})

export const npmWatchSchema = watchCommonSchema.extend({
  type: z.literal('npm'),
  package: z.string().min(1),
  dist_tag: z.string().optional().default('latest'),
})

export const pypiWatchSchema = watchCommonSchema.extend({
  type: z.literal('pypi'),
  package: z.string().min(1),
})

export const crateWatchSchema = watchCommonSchema.extend({
  type: z.literal('crate'),
  package: z.string().min(1),
})

export const manualWatchSchema = watchCommonSchema.extend({
  type: z.literal('manual'),
  last_checked: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
    .optional(),
  cadence: z
    .string()
    .regex(/^\d+[hdw]$/, 'Duration like 12h, 14d, 4w')
    .optional()
    .default('30d'),
})

export const commandWatchSchema = watchCommonSchema.extend({
  type: z.literal('command'),
  cmd: z.string().min(1).describe('Local shell command run on demand to check drift'),
})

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
  commandWatchSchema,
])

export const taskItemSchema = z.object({
  id: z
    .string()
    .regex(/^[a-z0-9][a-z0-9_-]*$/, 'Lowercase slug (a-z, 0-9, -, _)'),
  name: z.string().min(1),
  kind: z.enum(['check', 'verify', 'sync', 'release']).default('verify'),
  cmd: z.string().min(1).optional().describe('Local shell command to run inside the repo'),
  watch: z
    .string()
    .min(1)
    .optional()
    .describe('Name of a [[watch]] item this task verifies or syncs'),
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
  prompt: z
    .string()
    .min(1)
    .optional()
    .describe('Agent prompt template used when generating a sync brief'),
})

export const repodeckManifestSchema = z.object({
  schema_version: z.literal(1).default(1),
  stacks: z
    .array(z.string().min(1))
    .optional()
    .describe('Additional product stack tags merged with auto-detected stacks'),
  watch: z.array(watchItemSchema).optional().default([]),
  tasks: z.array(taskItemSchema).optional().default([]),
})

export type RepodeckManifest = z.infer<typeof repodeckManifestSchema>
export type WatchItem = z.infer<typeof watchItemSchema>
export type TaskItem = z.infer<typeof taskItemSchema>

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
  latest: string | null
  summary: string
  upstreamUrl: string | null
  diffUrl: string | null
  code: string[]
  playbook: string | null
  checkedAt: string | null
  /** Optional linked task IDs in the same repo */
  linkedTaskIds: string[]
  /** Optional command for type="command" */
  cmd?: string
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
