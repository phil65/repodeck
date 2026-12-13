import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import {
  buildPackageLaunchSpec,
  parseAcpRegistry,
  platformKey,
  resolveAvailableVias,
  uvxExecutableName,
} from '../src/server/acp-registry'
import {
  closeAllStdioBridges,
  handleStdioAcpProxyPost,
  probeStdioAcpRunner,
} from '../src/server/acp-stdio'
import { getStoredRunner, upsertAcpRunner, type StoredAcpRunner } from '../src/server/runners'

describe('ACP Agent Registry parser & launch specs', () => {
  test('parses valid registry agents and strips unsafe IDs, non-HTTPS URLs, and blocked env vars', () => {
    const agents = parseAcpRegistry({
      agents: [
        {
          id: 'claude-acp',
          name: 'Claude Code',
          version: '0.24.0',
          description: 'Anthropic Claude Code over ACP',
          website: 'https://claude.ai',
          distribution: {
            npx: {
              package: '@zed-industries/claude-agent-acp@0.24.0',
              args: ['--stdio'],
              env: {
                SAFE_FLAG: '1',
                LD_PRELOAD: '/evil.so',
                NODE_OPTIONS: '--require=/evil.js',
              },
            },
          },
        },
        {
          id: '../evil',
          name: 'Bad Agent',
          version: '1.0.0',
          distribution: {},
        },
        {
          id: 'python-agent',
          name: 'Py Agent',
          version: '1.2.3',
          distribution: {
            uvx: { package: 'my-agent>=1.0.0', args: ['serve-acp'] },
          },
        },
      ],
    })

    expect(agents.length).toBe(2)
    expect(agents[0]!.id).toBe('claude-acp')
    expect(agents[0]!.distribution.npx?.env).toEqual({ SAFE_FLAG: '1' })

    const npxSpec = buildPackageLaunchSpec(agents[0]!, 'npx')
    expect(npxSpec.command).toBe('npx')
    expect(npxSpec.args).toEqual(['-y', '@zed-industries/claude-agent-acp@0.24.0', '--stdio'])

    expect(uvxExecutableName('my-agent>=1.0.0')).toBe('my-agent')
    const uvxSpec = buildPackageLaunchSpec(agents[1]!, 'uvx')
    expect(uvxSpec.command).toBe('uvx')
    expect(uvxSpec.args).toEqual(['--from', 'my-agent>=1.0.0', 'my-agent', 'serve-acp'])

    expect(platformKey('linux', 'x64')).toBe('linux-x86_64')
    expect(resolveAvailableVias(agents[0]!, 'linux-x86_64', (c) => c === 'npx')).toEqual(['npx'])
  })
})

describe('Stdio ACP runner persistence, probe, and SSE bridge', () => {
  let tmpDir = ''
  let mockAgentScript = ''
  const origCacheDir = process.env.REPODECK_CACHE_DIR
  const origMirror = process.env.REPODECK_MIRROR

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'repodeck-stdio-test-'))
    process.env.REPODECK_CACHE_DIR = tmpDir
    delete process.env.REPODECK_MIRROR

    mockAgentScript = path.join(tmpDir, 'mock-acp-agent.mjs')
    await fs.writeFile(
      mockAgentScript,
      `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 2,
        info: { name: 'mock-acp', version: '1.0.0' },
        capabilities: { quota: {} },
      },
    }) + '\\n');
  } else if (msg.method === 'quota/status') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      method: 'quota/status_update',
      params: { pools: [{ poolId: 'plan', meters: [{ meterId: 'five_hour', usedPercent: 12 }] }] },
    }) + '\\n');
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { pools: [{ poolId: 'plan', meters: [{ meterId: 'five_hour', usedPercent: 12 }] }] },
    }) + '\\n');
  }
});
`,
      'utf8',
    )
  })

  afterAll(async () => {
    closeAllStdioBridges()
    if (origCacheDir === undefined) delete process.env.REPODECK_CACHE_DIR
    else process.env.REPODECK_CACHE_DIR = origCacheDir
    if (origMirror !== undefined) process.env.REPODECK_MIRROR = origMirror
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  test('stores stdio runner, probes initialize/quota, and bridges JSON-RPC over SSE', async () => {
    const saved = await upsertAcpRunner({
      label: 'Mock Stdio ACP',
      transport: 'stdio',
      command: process.execPath,
      args: [mockAgentScript],
      unsetEnv: ['ANTHROPIC_API_KEY'],
      registryId: 'mock-acp',
      registryVersion: '1.0.0',
    })
    expect(saved.transport).toBe('stdio')
    expect(saved.command).toBe(process.execPath)
    expect(saved.registryId).toBe('mock-acp')

    const stored = (await getStoredRunner(saved.id)) as StoredAcpRunner
    expect(stored.kind).toBe('acp')

    const probe = await probeStdioAcpRunner(stored)
    expect(probe.ok).toBe(true)
    expect(probe.agentName).toBe('mock-acp')
    expect(probe.supportsQuota).toBe(true)

    // 1. Initialize over HTTP/SSE bridge -> allocates acp-session-id
    const initRes = await handleStdioAcpProxyPost(
      stored,
      new Request('http://localhost/api/acp-proxy', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: 2, clientInfo: { name: 'test', version: '0.1' }, capabilities: {} },
        }),
      }),
    )
    expect(initRes.status).toBe(200)
    const bridgeSessionId = initRes.headers.get('acp-session-id')
    expect(bridgeSessionId).toBeTruthy()
    const initBody = await initRes.text()
    expect(initBody).toContain('"mock-acp"')

    // 2. Follow-up request on same bridge streams notification + final response
    const quotaRes = await handleStdioAcpProxyPost(
      stored,
      new Request('http://localhost/api/acp-proxy', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'acp-session-id': bridgeSessionId!,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'quota/status', params: {} }),
      }),
    )
    expect(quotaRes.status).toBe(200)
    const quotaSse = await quotaRes.text()
    expect(quotaSse).toContain('quota/status_update')
    expect(quotaSse).toContain('"usedPercent":12')
  })
})
