// An ACP v1 agent without a model: the prompt says what it does.
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'

let cwd = ''
let hanging
const send = (msg) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`)
const update = (u) => send({ method: 'session/update', params: { sessionId: 's', update: u } })
const tool = (id, rawInput) => {
  update({ sessionUpdate: 'tool_call', toolCallId: id, title: 'mcp__fake__add', status: 'in_progress', rawInput })
  update({
    sessionUpdate: 'tool_call_update',
    toolCallId: id,
    status: 'completed',
    content: [{ type: 'content', content: { type: 'text', text: '3' } }],
  })
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line)
  if (method === 'initialize') {
    send({ id, result: { protocolVersion: 1, agentInfo: { name: 'fake', version: '1.2.3' }, agentCapabilities: {} } })
  } else if (method === 'session/new') {
    cwd = params.cwd
    fs.writeFileSync(path.join(cwd, 'session.json'), JSON.stringify({ params, key: process.env.ANTHROPIC_API_KEY ?? null }))
    send({ id, result: { sessionId: 's' } })
  } else if (method === 'session/cancel') {
    if (hanging !== undefined) send({ id: hanging, result: { stopReason: 'cancelled', usage: { totalTokens: 5, inputTokens: 5, outputTokens: 0 } } })
  } else if (method === 'session/prompt') {
    const text = params.prompt.map((b) => b.text).join('')
    if (text === 'crash') {
      console.error('out of cheese')
      process.exit(3)
    }
    if (text === 'hang') {
      hanging = id
      return
    }
    if (text === 'loop') {
      hanging = id
      for (let i = 0; i < 5; i++) tool(`t${i}`, { i })
      return
    }
    const outputTokens = text === 'quota' ? 0 : 7
    if (text !== 'quota') {
      tool(`t-${text}`, { a: 1, b: 2 })
      fs.appendFileSync(path.join(cwd, 'answer.txt'), `${text}\n`)
    }
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `did ${text}` } })
    send({
      id,
      result: { stopReason: 'end_turn', usage: { totalTokens: 10 + outputTokens, inputTokens: 10, outputTokens } },
    })
  } else if (id !== undefined) {
    send({ id, error: { code: -32601, message: `no ${method}` } })
  }
})
