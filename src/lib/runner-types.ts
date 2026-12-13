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

export type AgentRunStatus =
  | 'starting'
  | 'running'
  | 'waiting'
  | 'completed'
  | 'failed'
  | 'cancelled'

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

export interface DispatchDraft {
  repoKey: string
  repoFullName?: string | null
  repoUrl?: string | null
  localPath?: string | null
  watcherId?: string | null
  taskId?: string | null
  queueItemId?: string | null
  title: string
  prompt: string
}

export function buildWatcherDispatchDraft(
  watch: WatchCheckResult,
  task?: ResolvedTask | null,
  localPath?: string | null,
  repoUrl?: string | null,
): DispatchDraft {
  const lines = [
    `# Upstream Sync: ${watch.repoKey} — ${watch.name}`,
    '',
    `- **Repo**: \`${watch.repoFullName}\``,
    localPath ? `- **Local checkout**: \`${localPath}\`` : null,
    `- **Spec / Upstream**: ${watch.name} (\`${watch.type}\`)`,
    watch.pinned ? `- **Current pin**: \`${watch.pinned}\`` : null,
    watch.latest ? `- **Latest upstream**: \`${watch.latest}\`` : null,
    watch.diffUrl ? `- **Diff**: ${watch.diffUrl}` : null,
    watch.upstreamUrl ? `- **Upstream URL**: ${watch.upstreamUrl}` : null,
    watch.code.length > 0
      ? `- **Code paths**: ${watch.code.map((c) => `\`${c}\``).join(', ')}`
      : null,
    watch.playbook ? `- **Playbook**: \`${watch.playbook}\`` : null,
    '',
    task?.prompt
      ? `## Task\n${task.prompt}`
      : `## Task\nReview the upstream changes for **${watch.name}**, update \`${watch.repoKey}\` to \`${watch.latest ?? 'latest'}\`, run the test suite, and update the pin / \`.repodeck.toml\` / \`AGENTS.md\`.`,
  ]
  const versionSuffix =
    watch.pinned && watch.latest && watch.pinned !== watch.latest
      ? ` (${watch.pinned} → ${watch.latest})`
      : ''
  return {
    repoKey: watch.repoKey,
    repoFullName: watch.repoFullName,
    repoUrl: repoUrl ?? null,
    localPath: localPath ?? null,
    watcherId: watch.id,
    taskId: task?.id ?? null,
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
  const watcherId =
    resolvedWatcherId ?? (task.watch ? `${task.repoKey}::${task.watch}` : null)
  return {
    repoKey: task.repoKey,
    repoFullName: fullName ?? null,
    repoUrl: repoUrl ?? null,
    localPath: resolvedPath ?? null,
    watcherId,
    taskId: task.id,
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
