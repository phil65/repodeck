import { z } from 'zod'
import type { ResolvedTask, WatchCheckResult } from './manifest-schema'

export const acpTransportKindSchema = z.enum(['http-sse', 'websocket', 'stdio'])
export type AcpTransportKind = z.infer<typeof acpTransportKindSchema>

export const t3AccessLevelSchema = z.enum([
  'read-only',
  'approval-required',
  'auto-accept-edits',
  'auto',
  'full-access',
])
export type T3AccessLevel = z.infer<typeof t3AccessLevelSchema>

export interface AcpRunnerSummary {
  id: string
  kind: 'acp'
  label: string
  transport: AcpTransportKind
  /** Endpoint URL for `http-sse` / `websocket` runners (empty for `stdio`). */
  url: string
  /** Executable command for `stdio` runners (e.g. `claude-agent-acp`, `npx`, `agy`). */
  command?: string
  /** Arguments for `stdio` runners (e.g. `["acp"]`). */
  args?: string[]
  /** Extra environment variables for `stdio` runners. */
  env?: Record<string, string>
  /** Environment variable names stripped before launching `stdio` runners (e.g. `["ANTHROPIC_API_KEY"]`). */
  unsetEnv?: string[]
  /** ACP Agent Registry ID if installed from the official registry. */
  registryId?: string
  registryVersion?: string
  /** Optional env var name (e.g. AGENTPOOL_TOKEN) for server-side Bearer header injection. */
  tokenEnv?: string
  /** True if a bearer token is stored server-side or resolved via tokenEnv. */
  hasToken: boolean
  /** Optional default working directory on the target machine. */
  defaultCwd?: string
  enabled: boolean
  createdAt: string
}

export interface AcpRegistryAgentSummary {
  id: string
  name: string
  version: string
  description: string
  icon?: string
  website?: string
  repository?: string
  license?: string
  /** Best available launch method on this host (`npx`, `uvx`, `binary`), or null if unsupported. */
  via: 'binary' | 'npx' | 'uvx' | null
  availableVias: Array<'binary' | 'npx' | 'uvx'>
  /** True if already added as a runner in RepoDeck. */
  installedRunnerId?: string | null
  installedVersion?: string | null
}

export interface AcpRegistryResponse {
  agents: AcpRegistryAgentSummary[]
  platform: string | null
  availableLaunchers: string[]
  fetchedAt: string
  fromCache: boolean
  error?: string | null
}

export interface T3RunnerSummary {
  id: string
  kind: 't3'
  label: string
  baseUrl: string
  environmentId: string
  access: T3AccessLevel
  expiresAt: string
  clientId: string
  scopes: string[]
  /** When true (local loopback T3), RepoDeck auto-renews via `t3 auth pairing create --json` on expiry/401. */
  autoRenewLocal?: boolean
  /** True when native WebSocket RPC credentials are paired (used for T3 provider usage limits). */
  hasNativeQuota?: boolean
  nativeExpiresAt?: string
  enabled: boolean
  createdAt: string
}

export type RunnerSummary = AcpRunnerSummary | T3RunnerSummary

export interface T3EnvironmentInfo {
  environmentId: string
  label: string
  isHub: boolean
  online: boolean
  hostname?: string | null
  platform?: string | null
  loadAvg?: number[] | null
  cpuCount?: number | null
  memoryFreeMb?: number | null
  memoryTotalMb?: number | null
  error?: string | null
}

export interface T3ProjectInfo {
  id: string
  name: string
  workspaceRoot?: string | null
  environmentId: string
}

export interface T3ModelOption {
  id: string
  name: string
}

export interface T3ProviderInfo {
  providerInstanceId: string
  provider: string
  label: string
  models: T3ModelOption[]
}

export interface T3HubDiscovery {
  runnerId: string
  hubEnvironmentId: string
  environments: T3EnvironmentInfo[]
  projectsByEnv: Record<string, T3ProjectInfo[]>
  providersByEnv: Record<string, T3ProviderInfo[]>
  checkedAt: string
  error?: string | null
}

export type AgentRunStatus = 'starting' | 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled'

export interface AgentRunRecord {
  id: string
  runnerId: string
  runnerKind: 'acp' | 't3'
  runnerLabel: string
  repoKey: string
  repoFullName?: string | null
  localPath?: string | null
  watcherId?: string | null
  taskId?: string | null
  title: string
  prompt: string
  status: AgentRunStatus
  createdAt: string
  updatedAt: string
  // ACP-specific metadata
  acpSessionId?: string | null
  acpCwd?: string | null
  // T3-specific metadata
  t3EnvironmentId?: string | null
  t3EnvironmentLabel?: string | null
  t3ProjectId?: string | null
  t3ThreadId?: string | null
  t3RunId?: string | null
  t3Link?: string | null
  t3ModelLabel?: string | null
  t3WorkspaceStrategy?: 'worktree' | 'default' | 'scratch' | null
  lastMessagePreview?: string | null
  error?: string | null
}

export interface T3ThreadItemSummary {
  id: string
  kind: string
  role?: string | null
  status?: string | null
  title?: string | null
  text?: string | null
  createdAt?: string | null
}

export interface T3QuestionOption {
  label: string
  description?: string | null
  value?: string | null
}

export interface T3QuestionItem {
  id: string
  header?: string | null
  question: string
  options: T3QuestionOption[]
  multiSelect: boolean
  allowCustomAnswer: boolean
  initialAnswer?: string | null
  required: boolean
}

export interface T3PendingQuestion {
  id: string
  questions: T3QuestionItem[]
  prompt?: string | null
  kind?: string | null
}

export interface T3RunPollResult {
  run: AgentRunRecord
  threadStatus: string | null
  activeRunId: string | null
  items: T3ThreadItemSummary[]
  pendingQuestions: T3PendingQuestion[]
  waitingApproval: boolean
  error?: string | null
}

export interface DetectedLocalRunner {
  kind: 't3' | 'acp'
  label: string
  url: string
  transport?: AcpTransportKind
  environmentId?: string
  detail?: string
  alreadyConfigured: boolean
}

export type DispatchKind = 'sync' | 'deps' | 'task' | 'repo'
export type DispatchSyncStrategy = 'triage' | 'implement-all' | 'issue-only'
export type DispatchDeliveryMode = 'local' | 'draft-pr' | 'pr'

export interface DispatchDraft {
  repoKey: string
  repoFullName?: string | null
  repoUrl?: string | null
  localPath?: string | null
  watcherId?: string | null
  taskId?: string | null
  queueItemId?: string | null
  kind?: DispatchKind
  title: string
  prompt: string
}

export function isLocalhostUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl) return false
  try {
    const host = new URL(rawUrl).hostname.toLowerCase()
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]'
  } catch {
    return false
  }
}

export function isRemoteDispatchTarget(options: {
  isServerMirror?: boolean
  runner: RunnerSummary | null
  t3Env?: T3EnvironmentInfo | null
}): boolean {
  if (options.isServerMirror) return true
  const { runner, t3Env } = options
  if (!runner) return false
  if (runner.kind === 'acp') {
    return runner.transport !== 'stdio' && !isLocalhostUrl(runner.url)
  }
  if (!isLocalhostUrl(runner.baseUrl)) return true
  if (t3Env && !t3Env.isHub) return true
  return false
}

export function buildSyncStrategySection(strategy: DispatchSyncStrategy, kind: DispatchKind = 'sync'): string {
  const isDeps = kind === 'deps'
  if (strategy === 'issue-only') {
    return [
      '## Sync Strategy (Analyze & Issue Only)',
      'Do **not** modify repository files, commit, or open a pull request. Inspect the upstream changes and this codebase read-only, check existing open GitHub issues first (`gh issue list`) to avoid duplicates, and create or update a GitHub issue containing:',
      '- Summary of upstream changes (with release/commit/PR links)',
      '- Affected files/modules in this repo',
      '- Breaking changes, risks, and open design questions',
      '- Recommended implementation plan',
    ].join('\n')
  }

  if (strategy === 'implement-all') {
    return [
      '## Sync Strategy (Implement All)',
      isDeps
        ? 'Apply all listed dependency upgrades, adapt code for any breaking changes, run the full test suite and typechecks/lint, and update lockfiles once everything passes. If a blocker cannot be resolved cleanly, stop and report clearly without leaving broken tests.'
        : 'Implement the full upstream update end-to-end, resolve any breaking changes, run the full test suite and typechecks/lint, and update the pin once everything passes. If a blocker cannot be resolved cleanly, stop and report clearly without leaving broken tests.',
    ].join('\n')
  }

  // Default: 'triage'
  if (isDeps) {
    return [
      '## Sync Strategy (Triage)',
      'Classify the outdated dependencies before editing code:',
      '1. **Non-controversial bumps** (patch/minor releases or non-breaking updates whose tests and typechecks pass cleanly): apply them, update lockfiles, and verify the suite passes.',
      '2. **Major / breaking upgrades** (breaking API changes, major framework/runtime migrations, or updates requiring design decisions): do **not** force speculative migrations. Leave those packages at their current version, check existing open GitHub issues first (`gh issue list`) to avoid duplicates, and create or update a GitHub issue detailing the breaking changes, affected files, and a proposed migration plan.',
    ].join('\n')
  }

  return [
    '## Sync Strategy (Triage)',
    'Classify the upstream changes before editing code:',
    '1. **No-op / irrelevant** (e.g. upstream only changed docs, CI, or modules unused here): bump the pin only and explain in the summary why no code changes were needed.',
    '2. **Non-controversial / additive / mechanical** (bug fixes, patch/minor bumps, optional fields, additive enum/schema/model updates following existing repo patterns): implement the changes, run tests/typechecks/lint, and bump the pin.',
    '3. **Breaking / major / architectural / new features needing design input**: do **not** guess at the design and do **not** bump the pin. Check existing open GitHub issues first (`gh issue list`) to avoid duplicates, then create or update a GitHub issue with:',
    '   - What changed upstream (with release/commit/PR links)',
    '   - Affected files/modules in this repo',
    '   - Breaking changes and open design questions',
    '   - A concrete implementation plan / options',
    '- **Mixed updates**: if safe parts can land cleanly on their own, land those and open an issue for the deferred parts — only bump the pin if the repo genuinely matches the new upstream target (otherwise leave the pin unbumped so remaining drift stays visible).',
  ].join('\n')
}

export function buildDeliverySection(
  delivery: DispatchDeliveryMode,
  options?: { strategy?: DispatchSyncStrategy | null },
): string | null {
  if (options?.strategy === 'issue-only') return null
  if (delivery === 'local') {
    return [
      '## Delivery',
      'Leave changes in the local working tree / worktree for manual review. Do **not** push branches or open a pull request.',
    ].join('\n')
  }
  const prStep =
    delivery === 'draft-pr'
      ? '3. Open a **draft** pull request (`gh pr create --draft`) summarizing the upstream version/diff, what changed, verification results, and any deferred items or linked issues.'
      : '3. Open a pull request (`gh pr create`) summarizing the upstream version/diff, what changed, verification results, and any deferred items or linked issues.'
  return [
    '## Delivery',
    'If you made repository changes:',
    '1. Ensure you are on a descriptive topic branch (never commit directly to `main`/`master`).',
    '2. Commit the changes cleanly and push the branch to `origin`.',
    prStep,
  ].join('\n')
}

const ALL_GENERATED_DISPATCH_BLOCKS: string[] = Array.from(
  new Set([
    ...(['triage', 'implement-all', 'issue-only'] as const).flatMap((strategy) =>
      (['sync', 'deps'] as const).map((kind) => buildSyncStrategySection(strategy, kind)),
    ),
    ...(['local', 'draft-pr', 'pr'] as const)
      .map((delivery) => buildDeliverySection(delivery))
      .filter((b): b is string => b !== null),
  ]),
)

function stripExactBlock(text: string, block: string): string {
  let out = text
  let idx = out.indexOf(block)
  while (idx !== -1) {
    const afterIdx = idx + block.length
    if (idx > 0 && out[idx - 1] !== '\n') {
      idx = out.indexOf(block, idx + 1)
      continue
    }

    let start = idx
    while (start > 0 && out[start - 1] === '\n') start--
    let end = afterIdx
    // Also text typed on the block's last line: it stays as a paragraph of its own
    while (end < out.length && /\s/.test(out[end]!)) end++

    const sep = start > 0 && end < out.length ? '\n\n' : ''
    out = out.slice(0, start) + sep + out.slice(end)
    idx = out.indexOf(block, start)
  }
  return out
}

/**
 * Strips any previously generated `## Sync Strategy (...)` and `## Delivery` blocks
 * from a prompt while preserving all user edits (above, between, below, or edited inline),
 * then appends the active strategy and delivery instructions. A block the user edited counts as theirs.
 */
export function applyDispatchOptionsToPrompt(
  prompt: string,
  options: {
    kind?: DispatchKind
    strategy?: DispatchSyncStrategy | null
    delivery?: DispatchDeliveryMode | null
  },
): string {
  let stripped = prompt.replace(/\r\n/g, '\n')
  for (const block of ALL_GENERATED_DISPATCH_BLOCKS) {
    stripped = stripExactBlock(stripped, block)
  }
  const base = stripped.trimEnd()

  const parts = [base]
  // A block that the user edited stays, and a second one would contradict it
  if (options.strategy && !/^## Sync Strategy \(/m.test(base)) {
    parts.push(buildSyncStrategySection(options.strategy, options.kind ?? 'sync'))
  }
  if (options.delivery && !/^## Delivery$/m.test(base)) {
    const deliveryBlock = buildDeliverySection(options.delivery, { strategy: options.strategy })
    if (deliveryBlock) parts.push(deliveryBlock)
  }
  return parts.filter((p) => p.length > 0).join('\n\n')
}

export function buildWatcherDispatchDraft(
  watch: WatchCheckResult,
  task?: ResolvedTask | null,
  localPath?: string | null,
  repoUrl?: string | null,
  options?: { verifyCmds?: string[] },
): DispatchDraft {
  const verifyCmds = Array.from(
    new Set(
      [...(options?.verifyCmds ?? []), ...(task?.cmd ? [task.cmd] : [])].filter((c): c is string =>
        Boolean(c && c.trim()),
      ),
    ),
  )

  const pinLine = watch.pinned
    ? `- **Current pin**: \`${watch.pinned}\`${watch.pinSource ? ` (from \`${watch.pinSource}\`)` : ''}`
    : watch.pinSource
      ? `- **Pin location**: \`${watch.pinSource}\``
      : null

  const details = (watch.details ?? []).slice(0, 12)

  let defaultTaskLine: string
  if (watch.type === 'copier-template') {
    defaultTaskLine = `Review the upstream template changes between \`${watch.pinned ?? 'current'}\` and \`${watch.latest ?? 'latest'}\`, apply the update (e.g. via \`copier update\` or equivalent), run the test suite, and verify \`.copier-answers.yml\` is updated.`
  } else if (watch.type === 'manual') {
    defaultTaskLine = `Review the upstream documentation / changelog for **${watch.name}**, check whether \`${watch.repoKey}\` needs updates, run the test suite, and update \`last_checked\` in \`.repodeck.toml\` once reviewed.`
  } else {
    const pinHint = watch.pinSource
      ? `update the pin in \`${watch.pinSource}\``
      : 'update the pin / `.repodeck.toml` / `AGENTS.md`'
    defaultTaskLine = `Review the upstream changes for **${watch.name}**, evaluate their impact on \`${watch.repoKey}\` (targeting \`${watch.latest ?? 'latest'}\`), run the test suite and checks, and ${pinHint} when the sync is complete.`
  }

  const lines: Array<string | null> = [
    `# Upstream Sync: ${watch.repoKey} — ${watch.name}`,
    '',
    `- **Repo**: \`${watch.repoFullName}\``,
    localPath ? `- **Local checkout**: \`${localPath}\`` : null,
    `- **Spec / Upstream**: ${watch.name} (\`${watch.type}\`)`,
    pinLine,
    watch.latest ? `- **Latest upstream**: \`${watch.latest}\`` : null,
    watch.summary ? `- **Status**: ${watch.summary}` : null,
    watch.diffUrl ? `- **Diff**: ${watch.diffUrl}` : null,
    watch.upstreamUrl ? `- **Upstream URL**: ${watch.upstreamUrl}` : null,
    watch.code.length > 0 ? `- **Code paths**: ${watch.code.map((c) => `\`${c}\``).join(', ')}` : null,
    watch.playbook ? `- **Playbook**: \`${watch.playbook}\`` : null,
    verifyCmds.length > 0
      ? `- **Verification command${verifyCmds.length === 1 ? '' : 's'}**: ${verifyCmds.map((c) => `\`${c}\``).join(', ')}`
      : null,
    ...(details.length > 0 ? ['', '### Upstream details', ...details.map((d) => `- ${d}`)] : []),
    '',
    task?.prompt ? `## Task\n${task.prompt}` : `## Task\n${defaultTaskLine}`,
  ]
  const versionSuffix =
    watch.pinned && watch.latest && watch.pinned !== watch.latest ? ` (${watch.pinned} → ${watch.latest})` : ''
  return {
    repoKey: watch.repoKey,
    repoFullName: watch.repoFullName,
    repoUrl: repoUrl ?? null,
    localPath: localPath ?? null,
    watcherId: watch.id,
    taskId: task?.id ?? null,
    kind: 'sync',
    title: `Sync ${watch.repoKey}: ${watch.name}${versionSuffix}`,
    prompt: lines.filter((l): l is string => l !== null).join('\n'),
  }
}

export function buildTaskDispatchDraft(
  task: ResolvedTask,
  repoFullName?: string | null,
  localPath?: string | null,
  repoUrl?: string | null,
  resolvedWatcherId?: string | null,
): DispatchDraft {
  const fullName = repoFullName ?? task.repoFullName
  const resolvedPath = localPath ?? task.localPath
  const lines = [
    `# Repo Task: ${task.repoKey} — ${task.name}`,
    '',
    fullName ? `- **Repo**: \`${fullName}\`` : null,
    resolvedPath ? `- **Local checkout**: \`${resolvedPath}\`` : null,
    task.cmd ? `- **Reference command**: \`${task.cmd}\`` : null,
    task.playbook ? `- **Playbook**: \`${task.playbook}\`` : null,
    '',
    '## Instructions',
    task.prompt ??
      (task.cmd
        ? `Run and verify \`${task.cmd}\` in \`${task.repoKey}\`, fix any issues found, and summarize the result.`
        : `Execute task "${task.name}" in \`${task.repoKey}\`.`),
  ]
  const watcherId = resolvedWatcherId ?? (task.watch ? `${task.repoKey}::${task.watch}` : null)
  return {
    repoKey: task.repoKey,
    repoFullName: fullName ?? null,
    repoUrl: repoUrl ?? null,
    localPath: resolvedPath ?? null,
    watcherId,
    taskId: task.id,
    kind: task.kind === 'sync' ? 'sync' : 'task',
    title: `${task.repoKey}: ${task.name}`,
    prompt: lines.filter((l): l is string => l !== null).join('\n'),
  }
}

export function buildRepoDispatchDraft(
  repoKey: string,
  repoFullName?: string | null,
  localPath?: string | null,
  repoUrl?: string | null,
): DispatchDraft {
  return {
    repoKey,
    repoFullName: repoFullName ?? null,
    repoUrl: repoUrl ?? null,
    localPath: localPath ?? null,
    watcherId: null,
    taskId: null,
    kind: 'repo',
    title: `${repoKey}: maintenance task`,
    prompt: [
      `# Task for ${repoKey}`,
      '',
      repoFullName ? `- **Repo**: \`${repoFullName}\`` : null,
      localPath ? `- **Local checkout**: \`${localPath}\`` : null,
      '',
      'Describe what you want the agent to inspect, fix, or build here.',
    ]
      .filter((l): l is string => l !== null)
      .join('\n'),
  }
}
