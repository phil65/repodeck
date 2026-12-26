import { afterEach, describe, expect, test } from 'bun:test'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { AcpError, REQUEST_CANCELLED } from 'acp-web'
import { z } from 'zod'
import { canSendAcpFollowUp, isAcpAgentRefusalError, shouldPersistAcpTurnResult } from '../src/lib/acp-run-guards'
import { SSE_KEEPALIVE_COMMENT, withSseKeepAlive } from '../src/lib/acp-sse'
import { applyDispatchOptionsToPrompt } from '../src/lib/runner-types'
import { handleStdioAcpProxyPost } from '../src/server/acp-stdio'
import { readValidatedListStore, updateValidatedListStore } from '../src/server/json-store'
import { countSkippedRunners, listRunnerSummaries, type StoredAcpRunner, upsertAcpRunner } from '../src/server/runners'

const tempDirs: string[] = []
const origCacheDir = process.env.REPODECK_CACHE_DIR

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'repodeck-acp-runs-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  if (origCacheDir === undefined) delete process.env.REPODECK_CACHE_DIR
  else process.env.REPODECK_CACHE_DIR = origCacheDir
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

describe('#43: applyDispatchOptionsToPrompt preserves user text after and between blocks', () => {
  test('keeps user text typed below ## Delivery and between strategy and delivery', () => {
    const rule = 'IMPORTANT: do not push to main.'
    const local = applyDispatchOptionsToPrompt('Sync the spec.', {
      kind: 'sync',
      strategy: 'triage',
      delivery: 'local',
    })
    const next = { kind: 'sync', strategy: 'triage', delivery: 'pr' } as const

    const withAfter = applyDispatchOptionsToPrompt(`${local}\n\n${rule}`, next)
    expect(withAfter).toContain(rule)
    expect(withAfter.match(/## Delivery/g)?.length).toBe(1)
    expect(withAfter.match(/## Sync Strategy/g)?.length).toBe(1)

    const withBetween = applyDispatchOptionsToPrompt(
      local.replace('\n\n## Delivery', `\n\n${rule}\n\n## Delivery`),
      next,
    )
    expect(withBetween).toContain(rule)
    expect(withBetween.match(/## Delivery/g)?.length).toBe(1)

    const withNextLine = applyDispatchOptionsToPrompt(`${local}\n${rule}`, next)
    expect(withNextLine).toContain(rule)

    // User editing inside the generated delivery block is not deleted
    const editedInside = local.replace('manual review.', 'manual review and run extra checks.')
    const afterEditInside = applyDispatchOptionsToPrompt(editedInside, next)
    expect(afterEditInside).toContain('manual review and run extra checks.')
    // ... and there is no second one that says the opposite
    expect(afterEditInside.match(/## Delivery/g)?.length).toBe(1)

    const typedOnLastLine = applyDispatchOptionsToPrompt(`${local} ${rule}`, next)
    expect(typedOnLastLine).toContain(`\n\n${rule}\n\n`)
    expect(typedOnLastLine).not.toContain('Do **not** push branches')
    expect(typedOnLastLine.match(/## Delivery/g)?.length).toBe(1)
  })
})

describe('#45 & #84: RunDrawer ACP follow-up and resume guards', () => {
  test('canSendAcpFollowUp blocks while connecting, starting, or streaming without promptDelivery', () => {
    expect(canSendAcpFollowUp({ acpStatus: 'connecting', runStatus: 'running', promptDelivery: ['steer'] })).toBe(false)
    expect(canSendAcpFollowUp({ acpStatus: 'ready', runStatus: 'starting', promptDelivery: ['steer'] })).toBe(false)
    expect(canSendAcpFollowUp({ acpStatus: 'streaming', runStatus: 'running', promptDelivery: [] })).toBe(false)
    expect(
      canSendAcpFollowUp({
        acpStatus: 'streaming',
        runStatus: 'running',
        promptDelivery: ['queue'],
        requestedDelivery: 'steer',
      }),
    ).toBe(false)
    expect(canSendAcpFollowUp({ acpStatus: 'streaming', runStatus: 'running', promptDelivery: ['queue'] })).toBe(true)
    expect(canSendAcpFollowUp({ acpStatus: 'ready', runStatus: 'completed', promptDelivery: [] })).toBe(true)
  })

  test('shouldPersistAcpTurnResult returns false while a turn is still streaming', () => {
    expect(shouldPersistAcpTurnResult('streaming')).toBe(false)
    expect(shouldPersistAcpTurnResult('connecting')).toBe(false)
    expect(shouldPersistAcpTurnResult('ready')).toBe(true)
    expect(shouldPersistAcpTurnResult('error')).toBe(true)
  })

  test('isAcpAgentRefusalError distinguishes agent errors from transport/HTTP errors', () => {
    expect(isAcpAgentRefusalError(new AcpError(-32002, 'no session s1'))).toBe(true)
    expect(isAcpAgentRefusalError(new AcpError(-32601, 'Method not found'))).toBe(true)
    expect(isAcpAgentRefusalError(new AcpError(-32602, 'Invalid params'))).toBe(true)
    expect(isAcpAgentRefusalError(new AcpError(-32000, 'network error'))).toBe(false)
    expect(isAcpAgentRefusalError(new AcpError(-32502, 'HTTP 502'))).toBe(false)
    expect(isAcpAgentRefusalError(new AcpError(-32410, 'HTTP 410'))).toBe(false)
    expect(isAcpAgentRefusalError(new AcpError(REQUEST_CANCELLED, 'cancelled'))).toBe(false)
    expect(isAcpAgentRefusalError(new Error('Failed to fetch'))).toBe(false)
  })
})

describe('#86: json-store preserves unreadable entries on update', () => {
  test('keeps invalid entries untouched when updating a validated list store', async () => {
    const dir = await makeTempDir()
    const file = path.join(dir, 'items.json')
    const schema = z.object({ id: z.string().min(1) })
    const badEntry = { id: '', futureField: 'secret-token' }

    await fs.writeFile(file, JSON.stringify({ items: [badEntry, { id: 'ok-1' }] }), 'utf8')
    await updateValidatedListStore(file, 'items', schema, (cur) => ({
      next: [...cur, { id: 'ok-2' }],
      result: null,
    }))

    const raw = JSON.parse(await fs.readFile(file, 'utf8')) as { items: Array<Record<string, unknown>> }
    expect(raw.items).toContainEqual(badEntry)
    expect(raw.items).toContainEqual({ id: 'ok-1' })
    expect(raw.items).toContainEqual({ id: 'ok-2' })

    const readBack = await readValidatedListStore(file, 'items', schema)
    expect(readBack.droppedCount).toBe(1)
  })

  test('an entry that is saved again replaces the unreadable one with its id', async () => {
    const file = path.join(await makeTempDir(), 'items.json')
    const schema = z.object({ id: z.string(), env: z.string().regex(/^[A-Z]+$/) })
    await fs.writeFile(file, JSON.stringify({ items: [{ id: 'a', env: 'wrong' }, { id: 'b', env: 'wrong' }, 7] }))
    await updateValidatedListStore(file, 'items', schema, (cur) => ({
      next: [...cur, { id: 'a', env: 'RIGHT' }],
      result: null,
    }))
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({
      items: [{ id: 'a', env: 'RIGHT' }, { id: 'b', env: 'wrong' }, 7],
    })
  })

  test('upsertAcpRunner preserves invalid runner entries and their tokens in runners.json', async () => {
    const dir = await makeTempDir()
    process.env.REPODECK_CACHE_DIR = dir
    const file = path.join(dir, 'runners.json')
    const invalidRunner = {
      id: 'remote',
      kind: 'acp',
      label: 'Remote',
      transport: 'http-sse',
      url: 'http://localhost:1/',
      bearerToken: 'secret-abc',
      tokenEnv: 'lower-case-invalid',
      enabled: true,
      createdAt: '2026-01-01T00:00:00Z',
    }
    const validRunner = {
      id: 'local',
      kind: 'acp',
      label: 'Local',
      transport: 'http-sse',
      url: 'http://localhost:2/',
      enabled: true,
      createdAt: '2026-01-01T00:00:00Z',
    }
    await fs.writeFile(file, JSON.stringify({ runners: [invalidRunner, validRunner] }), 'utf8')

    expect((await listRunnerSummaries()).map((r) => r.label)).toEqual(['Local'])
    expect(await countSkippedRunners()).toBe(1)

    await upsertAcpRunner({
      label: 'New',
      transport: 'http-sse',
      url: 'http://localhost:3/',
    })

    const saved = JSON.parse(await fs.readFile(file, 'utf8')) as { runners: Array<Record<string, unknown>> }
    expect(saved.runners.map((r) => r.label)).toEqual(['Local', 'New', 'Remote'])
    expect(saved.runners.find((r) => r.label === 'Remote')?.bearerToken).toBe('secret-abc')
  })
})

describe('#73: stdio ACP bridge reaper skips sessions with active requests', () => {
  test('does not kill an active silent stdio agent when idle TTL elapses mid-prompt', async () => {
    const dir = await makeTempDir()
    const agentPath = path.join(dir, 'slow-agent.mjs')
    const logPath = path.join(dir, 'agent.log')
    await fs.writeFile(
      agentPath,
      `import fs from 'node:fs'
import readline from 'node:readline'
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n')
process.on('SIGTERM', () => { fs.appendFileSync(${JSON.stringify(logPath)}, 'SIGTERM '); process.exit(0) })
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } })
  else if (m.method === 'session/new') send({ id: m.id, result: { sessionId: 's1' } })
  else if (m.method === 'session/prompt') {
    fs.appendFileSync(${JSON.stringify(logPath)}, 'prompt ')
    setTimeout(() => {
      fs.appendFileSync(${JSON.stringify(logPath)}, 'finished ')
      send({ id: m.id, result: { stopReason: 'end_turn' } })
    }, 600)
  }
})
`,
      'utf8',
    )

    const runner: StoredAcpRunner = {
      id: 'fake-slow',
      kind: 'acp',
      label: 'Fake Slow',
      transport: 'stdio',
      url: '',
      command: process.execPath,
      args: [agentPath],
      enabled: true,
      createdAt: '2026-01-01T00:00:00Z',
    }

    const origNow = Date.now
    const origSetInterval = globalThis.setInterval
    let aheadMs = 0
    Date.now = () => origNow() + aheadMs
    // Speed up the 60s reaper interval for this test
    globalThis.setInterval = ((fn: () => void, ms?: number) =>
      origSetInterval(fn, ms === 60_000 ? 50 : ms)) as typeof setInterval

    try {
      const post = (msg: object, sid?: string | null) =>
        handleStdioAcpProxyPost(
          runner,
          new Request('http://127.0.0.1/api/acp-proxy?runnerId=fake-slow', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              ...(sid ? { 'acp-session-id': sid } : {}),
            },
            body: JSON.stringify({ jsonrpc: '2.0', ...msg }),
          }),
        )

      const initRes = await post({ id: 1, method: 'initialize', params: { protocolVersion: 1 } })
      const sid = initRes.headers.get('acp-session-id')
      await initRes.text()
      expect(sid).toBeTruthy()

      const newRes = await post({ id: 2, method: 'session/new', params: { cwd: dir, mcpServers: [] } }, sid)
      await newRes.text()

      const promptPromise = post(
        { id: 3, method: 'session/prompt', params: { sessionId: 's1', prompt: [{ type: 'text', text: 'go' }] } },
        sid,
      ).then((r) => r.text())

      await new Promise((r) => setTimeout(r, 150))
      aheadMs = 16 * 60_000
      await new Promise((r) => setTimeout(r, 150))
      aheadMs = 0

      const body = await promptPromise
      const dataLines = body
        .split('\n')
        .filter((l) => l.startsWith('data:'))
        .map((l) => JSON.parse(l.slice(5).trim()) as { result?: { stopReason?: string }; error?: { message: string } })
      const last = dataLines.at(-1)
      expect(last?.error).toBeUndefined()
      expect(last?.result?.stopReason).toBe('end_turn')
    } finally {
      Date.now = origNow
      globalThis.setInterval = origSetInterval
      const { closeAllStdioBridges } = await import('../src/server/acp-stdio')
      closeAllStdioBridges()
    }
  })

  test('withSseKeepAlive emits keep-alive comments only at SSE event boundaries', async () => {
    const enc = new TextEncoder()
    const source = new ReadableStream<Uint8Array>({
      async start(controller) {
        // Silent before first event -> keep-alive expected
        await new Promise((r) => setTimeout(r, 70))
        // Mid-event split across two chunks -> must NOT insert keep-alive between them
        controller.enqueue(enc.encode('data: {"part":'))
        await new Promise((r) => setTimeout(r, 70))
        controller.enqueue(enc.encode('1}\n\n'))
        // Silent at event boundary -> keep-alive expected
        await new Promise((r) => setTimeout(r, 70))
        controller.enqueue(enc.encode('data: {"done":true}\r\n\r\n'))
        controller.close()
      },
    })

    const wrapped = withSseKeepAlive(source, 30)
    const text = await new Response(wrapped).text()

    expect(text).toContain(SSE_KEEPALIVE_COMMENT)
    // The split event must remain intact without any keep-alive injected mid-event
    expect(text).toContain('data: {"part":1}\n\n')
    expect(text).toContain('data: {"done":true}\r\n\r\n')
    const afterFirst = text.indexOf('data: {"part":1}\n\n') + 'data: {"part":1}\n\n'.length
    const beforeSecond = text.indexOf('data: {"done":true}\r\n\r\n')
    expect(text.slice(afterFirst, beforeSecond)).toContain(SSE_KEEPALIVE_COMMENT)
  })
})
