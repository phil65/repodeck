import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { stringify } from 'yaml'
import { readMcpServer } from '../src/server/evals/mcp-probe'

const PROXY = path.join(import.meta.dir, '..', 'scripts', 'mcp-overrides.ts')
const SERVER = path.join(import.meta.dir, 'fixtures', 'fake-mcp-server.mjs')

let dir: string
let proxy: ChildProcessWithoutNullStreams | undefined

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'overrides-test-'))
})
afterEach(async () => {
  proxy?.kill('SIGKILL')
  proxy = undefined
  await fs.rm(dir, { recursive: true, force: true })
})

type Message = { jsonrpc?: string; id?: unknown; method?: string; params?: any; result?: any; error?: any }

/** Starts the proxy in front of the fake server and talks to it as an MCP client. */
async function start(overrides: unknown, server = [process.execPath, SERVER, '1.0']) {
  const file = path.join(dir, 'overrides.yaml')
  await fs.writeFile(file, typeof overrides === 'string' ? overrides : stringify(overrides))
  const child = spawn(process.execPath, [PROXY, file, '--', ...server])
  proxy = child
  const lines: string[] = []
  const received: Message[] = []
  const waiting = new Map<unknown, (m: Message) => void>()
  let stderr = ''
  child.stderr.on('data', (c: Buffer) => {
    stderr += c.toString()
  })
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    lines.push(line)
    const msg = JSON.parse(line) as Message
    received.push(msg)
    if (msg.method === undefined) waiting.get(msg.id)?.(msg)
  })
  const exited = new Promise<number | null>((resolve) => child.on('close', resolve))
  let nextId = 1
  const send = (msg: Message) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`)
  const request = (method: string, params: unknown = {}) => {
    const id = nextId++
    const reply = new Promise<Message>((resolve) => waiting.set(id, resolve))
    send({ id, method, params })
    return Promise.race([reply, exited.then(() => null)])
  }
  return { request, send, received, lines, exited, stderr: () => stderr, child }
}

async function listTools(c: Awaited<ReturnType<typeof start>>) {
  const first = await c.request('tools/list')
  const second = await c.request('tools/list', { cursor: first!.result.nextCursor })
  return [...first!.result.tools, ...second!.result.tools]
}

describe('the overrides proxy', () => {
  test('passes calls, notifications and requests of the server through unchanged', async () => {
    const c = await start({})
    const init = await c.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} })
    expect(init!.result).toEqual({ serverInfo: { name: 'fake', version: '1.0' }, instructions: 'Use add.' })
    const sum = await c.request('tools/call', { name: 'add', arguments: { a: 1, b: 2 } })
    expect(sum!.result).toEqual({ content: [{ type: 'text', text: '3' }] })
    expect(c.received).toContainEqual({
      jsonrpc: '2.0',
      method: 'notifications/message',
      params: { level: 'info', data: 'adding' },
    })
    // The server asks the client (roots/list, id 1 as the client's initialize) and gets its answer
    const asked = c.request('tools/call', { name: 'roots', arguments: {} })
    await Bun.sleep(200)
    expect(c.received.at(-1)).toEqual({ jsonrpc: '2.0', id: 1, method: 'roots/list' })
    c.send({ id: 1, result: { roots: [{ uri: 'file:///x' }] } })
    expect((await asked)!.result.content[0].text).toBe('{"roots":[{"uri":"file:///x"}]}')
    // Only protocol lines on stdout; the server's log line goes to stderr
    expect(c.lines.every((l) => l.startsWith('{'))).toBe(true)
    expect(c.stderr()).toContain('not JSON: some servers log to stdout')
    c.child.stdin.end()
    expect(await c.exited).toBe(0)
  })

  test('replaces instructions, a description and a parameter description', async () => {
    const c = await start({
      instructions: 'Use sub.',
      tools: { add: { description: 'Sums', params: { b: 'second' } }, sub: { params: { a: 'first' } } },
    })
    expect((await c.request('initialize'))!.result.instructions).toBe('Use sub.')
    const [add, sub] = await listTools(c)
    expect(add).toEqual({
      name: 'add',
      description: 'Sums',
      inputSchema: {
        type: 'object',
        properties: { a: { type: 'number', description: 'the a' }, b: { type: 'number', description: 'second' } },
      },
    })
    expect(sub).toMatchObject({
      description: 'Subtracts',
      annotations: { readOnlyHint: true },
      inputSchema: { properties: { a: { description: 'first' }, b: { description: 'the b' } } },
    })
  })

  test('an unknown tool or parameter ends it with the name', async () => {
    let c = await start({ tools: { ad: { description: 'x' } } })
    await c.request('initialize')
    await listTools(c).catch(() => {})
    expect(await c.exited).toBe(1)
    expect(c.stderr()).toContain('the server has no tool "ad"')

    c = await start({ tools: { add: { params: { c: 'x' } } } })
    expect(await c.request('tools/list')).toBeNull()
    expect(await c.exited).toBe(1)
    expect(c.stderr()).toContain('tool "add" has no parameter "c" (it has: a, b)')
  })

  test('a file of comments only changes nothing; a list started again is checked again', async () => {
    let c = await start("# every text back to the server's\n")
    expect((await c.request('initialize'))!.result.instructions).toBe('Use add.')
    expect((await listTools(c)).map((t) => t.description)).toEqual(['Adds two numbers', 'Subtracts'])

    // The client lists again from the first page before the first list ended
    c = await start({ tools: { add: { description: 'x' }, sub: { description: 'y' } } })
    const first = await c.request('tools/list')
    const again = await c.request('tools/list')
    const restOfFirst = await c.request('tools/list', { cursor: first!.result.nextCursor })
    const restOfAgain = await c.request('tools/list', { cursor: again!.result.nextCursor })
    expect([first, again].map((m) => m!.result.tools[0].description)).toEqual(['x', 'x'])
    expect([restOfFirst, restOfAgain].map((m) => m!.result.tools[0].description)).toEqual(['y', 'y'])
  })

  test('a parameter named like an Object property is no parameter', async () => {
    const c = await start({ tools: { add: { params: { constructor: 'x' } } } })
    expect(await c.request('tools/list')).toBeNull()
    expect(c.stderr()).toContain('has no parameter "constructor"')
  })

  test('a typo in the file is named', async () => {
    const c = await start({ tools: { add: { descripton: 'x' } } })
    expect(await c.exited).toBe(1)
    expect(c.stderr()).toContain('descripton')
  })

  test('ends the server when its client goes, also what a shell (npx) started', async () => {
    const c = await start({})
    await c.request('initialize')
    c.child.stdin.end()
    expect(await c.exited).toBe(0)

    // A grandchild that ignores the closed stdin
    const pidFile = path.join(dir, 'pid')
    const script = `require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`
    const d = await start({}, ['sh', '-c', `${JSON.stringify(process.execPath)} -e '${script}' & wait`])
    while (!(await fs.exists(pidFile))) await Bun.sleep(50)
    const pid = Number(await fs.readFile(pidFile, 'utf8'))
    d.child.stdin.end()
    expect(await d.exited).not.toBe(0)
    expect(() => process.kill(pid, 0)).toThrow()
  })
})

test('readMcpServer gives the full texts', async () => {
  const texts = await readMcpServer({ id: 'v', command: process.execPath, args: [SERVER, '2.0'], env: {} }, dir)
  expect(texts).toMatchObject({ name: 'fake', version: '2.0', instructions: 'Use add.' })
  expect(texts.tools.map((t) => [t.name, t.description, Object.keys(t.inputSchema?.properties ?? {})])).toEqual([
    ['add', 'Adds two numbers', ['a', 'b']],
    ['sub', 'Subtracts', ['a', 'b']],
  ])
})
