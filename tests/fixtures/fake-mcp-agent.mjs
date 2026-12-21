// An ACP v1 agent without a model that really uses the stdio MCP servers of session/new.
// A prompt that is JSON makes it a performer: {"delegate": [briefs], "labels"?: [...], "wait": bool}
// calls the delegation server's delegate for each brief, then (wait) wait_delegates until nothing
// is left working; "until_file" waits for that file first. Any other prompt is a subagent's brief: it calls the other server's add tool,
// appends the brief to answer.txt and answers "did <brief>"; a brief with "hang" writes hanging.txt
// and waits for cancel.
// Every session/new is appended to sessions.jsonl in its folder.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'

let cwd = ''
const servers = new Map()
const children = []
let hanging
let calls = 0

const send = (msg) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`)
const update = (u) => send({ method: 'session/update', params: { sessionId: 's', update: u } })

function connect(spec) {
  const env = { ...process.env, ...Object.fromEntries(spec.env.map((e) => [e.name, e.value])) }
  const child = spawn(spec.command, spec.args, { cwd, env, stdio: ['pipe', 'pipe', 'inherit'] })
  children.push(child)
  const waiting = new Map()
  let next = 1
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    let msg
    try {
      msg = JSON.parse(line)
    } catch {
      return
    }
    const w = waiting.get(msg.id)
    if (w && msg.method === undefined) {
      waiting.delete(msg.id)
      w(msg)
    }
  })
  const request = (method, params) =>
    new Promise((resolve) => {
      const id = next++
      waiting.set(id, resolve)
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  return { request, notify: (method) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method })}\n`) }
}

async function callTool(server, name, args) {
  const id = `c${++calls}`
  update({
    sessionUpdate: 'tool_call',
    toolCallId: id,
    title: `mcp__${server}__${name}`,
    status: 'in_progress',
    rawInput: args,
  })
  const reply = await servers.get(server).request('tools/call', { name, arguments: args })
  const text = reply.error ? reply.error.message : reply.result.content.map((c) => c.text).join('\n')
  const failed = Boolean(reply.error || reply.result.isError)
  update({
    sessionUpdate: 'tool_call_update',
    toolCallId: id,
    status: failed ? 'failed' : 'completed',
    content: [{ type: 'content', content: { type: 'text', text } }],
  })
  return { text, failed }
}

function finish(id, text, outputTokens, cost) {
  update({ sessionUpdate: 'usage_update', used: 1, size: 100, cost: { amount: cost, currency: 'USD' } })
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
  send({
    id,
    result: { stopReason: 'end_turn', usage: { totalTokens: 10 + outputTokens, inputTokens: 10, outputTokens } },
  })
}

async function perform(id, plan) {
  const labels = plan.labels ?? []
  for (const [i, brief] of plan.delegate.entries()) {
    await callTool('delegation', 'delegate', { brief, ...(labels[i] ? { label: labels[i] } : {}) })
  }
  const results = []
  // Until a subagent is working on its brief (it writes the file)
  for (let i = 0; plan.until_file && i < 200 && !fs.existsSync(path.join(cwd, plan.until_file)); i++) {
    await new Promise((r) => setTimeout(r, 50))
  }
  if (plan.wait) {
    for (let i = 0; i < 50; i++) {
      const { text } = await callTool('delegation', 'wait_delegates', { timeout_s: 5 })
      results.push(text)
      if (!text.includes('Still working')) break
    }
  }
  finish(id, results.join('\n---\n') || 'left them', 7, 0.01)
}

async function subtask(id, brief) {
  const other = [...servers.keys()].find((n) => n !== 'delegation')
  await callTool(other, 'add', { a: 1, b: 2 })
  if (brief.includes('hang')) {
    hanging = id
    fs.writeFileSync(path.join(cwd, 'hanging.txt'), brief)
    return
  }
  fs.appendFileSync(path.join(cwd, 'answer.txt'), `${brief}\n`)
  finish(id, `did ${brief}`, 5, 0.002)
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line)
  void (async () => {
    if (method === 'initialize') {
      send({
        id,
        result: { protocolVersion: 1, agentInfo: { name: 'fake-mcp', version: '1.0.0' }, agentCapabilities: {} },
      })
    } else if (method === 'session/new') {
      cwd = params.cwd
      fs.appendFileSync(
        path.join(cwd, 'sessions.jsonl'),
        `${JSON.stringify({ servers: params.mcpServers.map((s) => s.name), meta: params._meta ?? null })}\n`,
      )
      for (const spec of params.mcpServers) {
        const client = connect(spec)
        await client.request('initialize', {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'fake' },
        })
        client.notify('notifications/initialized')
        servers.set(spec.name, client)
      }
      send({ id, result: { sessionId: 's' } })
    } else if (method === 'session/cancel') {
      if (hanging !== undefined) {
        send({
          id: hanging,
          result: { stopReason: 'cancelled', usage: { totalTokens: 13, inputTokens: 10, outputTokens: 3 } },
        })
        hanging = undefined
      }
    } else if (method === 'session/prompt') {
      const text = params.prompt.map((b) => b.text ?? '').join('')
      if (text.startsWith('{')) await perform(id, JSON.parse(text))
      else await subtask(id, text)
    } else if (id !== undefined) {
      send({ id, error: { code: -32601, message: `no ${method}` } })
    }
  })()
})
process.stdin.on('end', () => {
  for (const c of children) c.kill()
  process.exit(0)
})
