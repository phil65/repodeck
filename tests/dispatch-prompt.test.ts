import { describe, expect, test } from 'bun:test'
import type { ResolvedTask, WatchCheckResult } from '../src/lib/manifest-schema'
import {
  applyDispatchOptionsToPrompt,
  buildTaskDispatchDraft,
  buildWatcherDispatchDraft,
  isRemoteDispatchTarget,
  type AcpRunnerSummary,
  type T3EnvironmentInfo,
  type T3RunnerSummary,
} from '../src/lib/runner-types'

function makeWatch(overrides: Partial<WatchCheckResult> = {}): WatchCheckResult {
  return {
    id: 'aclientp::ACP v1',
    repoKey: 'aclientp',
    repoFullName: 'phil65/aclientp',
    name: 'ACP v1',
    source: 'manifest',
    type: 'github-release',
    status: 'drifted',
    pinned: 'schema-v1.0.0',
    pinSource: 'schema/v1/VERSION',
    latest: 'schema-v1.1.0',
    summary: 'New release: schema-v1.0.0 → schema-v1.1.0',
    upstreamUrl: 'https://github.com/agentclientprotocol/agent-client-protocol/releases/tag/schema-v1.1.0',
    diffUrl: 'https://github.com/agentclientprotocol/agent-client-protocol/compare/schema-v1.0.0...schema-v1.1.0',
    code: ['src/aclientp/schema.py'],
    playbook: 'README.md#sync',
    checkedAt: '2026-12-17T00:00:00.000Z',
    linkedTaskIds: ['tck'],
    details: ['Add streaming prompt delivery', 'Fix cancellation enum'],
    ...overrides,
  }
}

describe('buildWatcherDispatchDraft', () => {
  test('includes pinSource, summary, details, and linked verification commands', () => {
    const draft = buildWatcherDispatchDraft(
      makeWatch(),
      null,
      '/home/phil65/dev/oss/aclientp',
      'https://github.com/phil65/aclientp',
      { verifyCmds: ['uv run pytest tests/test_acp_tck.py'] },
    )

    expect(draft.kind).toBe('sync')
    expect(draft.title).toBe('Sync aclientp: ACP v1 (schema-v1.0.0 → schema-v1.1.0)')
    expect(draft.prompt).toContain('- **Current pin**: `schema-v1.0.0` (from `schema/v1/VERSION`)')
    expect(draft.prompt).toContain('- **Status**: New release: schema-v1.0.0 → schema-v1.1.0')
    expect(draft.prompt).toContain('- **Verification command**: `uv run pytest tests/test_acp_tck.py`')
    expect(draft.prompt).toContain('### Upstream details\n- Add streaming prompt delivery\n- Fix cancellation enum')
    expect(draft.prompt).toContain('update the pin in `schema/v1/VERSION`')
  })

  test('uses copier-specific instructions for copier-template watchers', () => {
    const draft = buildWatcherDispatchDraft(
      makeWatch({
        type: 'copier-template',
        source: 'copier',
        name: 'copier-phil65 template',
        pinned: 'v1.0.0',
        pinSource: '.copier-answers.yml (_commit)',
        latest: 'v1.2.0',
        details: undefined,
      }),
    )
    expect(draft.prompt).toContain('copier update')
    expect(draft.prompt).toContain('.copier-answers.yml')
  })

  test('uses manual review instructions for manual watchers', () => {
    const draft = buildWatcherDispatchDraft(
      makeWatch({
        type: 'manual',
        name: 'Browserbase API',
        pinned: 'v1',
        pinSource: '.repodeck.toml (last_checked)',
        latest: '2026-11-01',
        details: undefined,
      }),
    )
    expect(draft.prompt).toContain('update `last_checked` in `.repodeck.toml`')
  })

  test('marks sync-kind tasks as sync and check-kind tasks as task', () => {
    const baseTask: ResolvedTask = {
      repoKey: 'aclientp',
      repoFullName: 'phil65/aclientp',
      localPath: '/tmp/aclientp',
      id: 'sync-acp',
      name: 'Sync ACP',
      kind: 'sync',
      cmd: null,
      watch: 'ACP v1',
      cadence: null,
      playbook: null,
      prompt: 'Custom sync prompt',
      lastRun: null,
      isOverdue: false,
    }
    expect(buildTaskDispatchDraft(baseTask).kind).toBe('sync')
    expect(buildTaskDispatchDraft({ ...baseTask, kind: 'verify', cmd: 'pytest' }).kind).toBe('task')
  })
})

describe('applyDispatchOptionsToPrompt', () => {
  test('appends triage strategy and draft-pr delivery, and updates cleanly without losing user edits', () => {
    const initial = '# Upstream Sync: foo\n\n## Task\nReview upstream.'
    const withTriageDraft = applyDispatchOptionsToPrompt(initial, {
      kind: 'sync',
      strategy: 'triage',
      delivery: 'draft-pr',
    })
    expect(withTriageDraft).toContain('## Sync Strategy (Triage)')
    expect(withTriageDraft).toContain('gh issue list')
    expect(withTriageDraft).toContain('## Delivery')
    expect(withTriageDraft).toContain('gh pr create --draft')

    // Simulate user editing the main body above the generated sections
    const userEdited = withTriageDraft.replace(
      'Review upstream.',
      'Review upstream and pay attention to auth.',
    )

    // Switch strategy to implement-all and delivery to local
    const updated = applyDispatchOptionsToPrompt(userEdited, {
      kind: 'sync',
      strategy: 'implement-all',
      delivery: 'local',
    })
    expect(updated).toContain('Review upstream and pay attention to auth.')
    expect(updated).toContain('## Sync Strategy (Implement All)')
    expect(updated).not.toContain('## Sync Strategy (Triage)')
    expect(updated).toContain('Leave changes in the local working tree / worktree')
    expect(updated).not.toContain('gh pr create --draft')
    expect(updated.match(/## Delivery/g)?.length).toBe(1)
    expect(updated.match(/## Sync Strategy/g)?.length).toBe(1)
  })

  test('omits Delivery section when strategy is issue-only', () => {
    const result = applyDispatchOptionsToPrompt('# Sync', {
      kind: 'sync',
      strategy: 'issue-only',
      delivery: 'draft-pr',
    })
    expect(result).toContain('## Sync Strategy (Analyze & Issue Only)')
    expect(result).not.toContain('## Delivery')
  })

  test('uses dependency-focused triage wording for deps kind', () => {
    const result = applyDispatchOptionsToPrompt('# Update deps', {
      kind: 'deps',
      strategy: 'triage',
      delivery: 'pr',
    })
    expect(result).toContain('outdated dependencies')
    expect(result).toContain('gh pr create`)')
  })
})

describe('isRemoteDispatchTarget', () => {
  const localT3: T3RunnerSummary = {
    id: 't3-local',
    kind: 't3',
    label: 'Local T3',
    baseUrl: 'http://localhost:3773',
    environmentId: 'env-local',
    access: 'full-access',
    expiresAt: '2027-01-01T00:00:00Z',
    clientId: 'c1',
    scopes: [],
    enabled: true,
    createdAt: '2026-01-01T00:00:00Z',
  }
  const remoteT3: T3RunnerSummary = {
    ...localT3,
    id: 't3-vps',
    label: 'phil65.cloud',
    baseUrl: 'https://t3.phil65.cloud',
  }
  const localEnv: T3EnvironmentInfo = {
    environmentId: 'env-local',
    label: 'laptop',
    isHub: true,
    online: true,
  }
  const linkedRemoteEnv: T3EnvironmentInfo = {
    environmentId: 'env-vps',
    label: 'phil65.cloud',
    isHub: false,
    online: true,
  }
  const stdioAcp: AcpRunnerSummary = {
    id: 'acp-stdio',
    kind: 'acp',
    label: 'Claude Code',
    transport: 'stdio',
    url: '',
    hasToken: false,
    enabled: true,
    createdAt: '2026-01-01T00:00:00Z',
  }
  const remoteAcp: AcpRunnerSummary = {
    ...stdioAcp,
    id: 'acp-vps',
    label: 'agentpool (phil65.cloud)',
    transport: 'http-sse',
    url: 'https://acp.phil65.cloud/acp',
  }

  test('detects local vs remote targets accurately', () => {
    expect(isRemoteDispatchTarget({ isServerMirror: true, runner: stdioAcp })).toBe(true)
    expect(isRemoteDispatchTarget({ isServerMirror: false, runner: stdioAcp })).toBe(false)
    expect(isRemoteDispatchTarget({ isServerMirror: false, runner: remoteAcp })).toBe(true)
    expect(
      isRemoteDispatchTarget({ isServerMirror: false, runner: localT3, t3Env: localEnv }),
    ).toBe(false)
    expect(
      isRemoteDispatchTarget({ isServerMirror: false, runner: localT3, t3Env: linkedRemoteEnv }),
    ).toBe(true)
    expect(
      isRemoteDispatchTarget({ isServerMirror: false, runner: remoteT3, t3Env: localEnv }),
    ).toBe(true)
  })
})
