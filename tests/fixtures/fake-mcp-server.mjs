import readline from 'node:readline'

const write = (msg) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`)
const send = (id, result) => write({ id, result })
const schema = (...names) => ({
  type: 'object',
  properties: Object.fromEntries(names.map((n) => [n, { type: 'number', description: `the ${n}` }])),
})
const ADD = { name: 'add', description: 'Adds two numbers', inputSchema: schema('a', 'b') }
const SUB = {
  name: 'sub',
  description: 'Subtracts',
  inputSchema: schema('a', 'b'),
  annotations: { readOnlyHint: true },
}
/** Tool calls waiting for the client's answer to a request of the server, by that request's id. */
const asking = new Map()

console.log('not JSON: some servers log to stdout')
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params, result } = JSON.parse(line)
  if (method === undefined) {
    // The client's answer to a request of the server
    const call = asking.get(id)
    if (call !== undefined) send(call, { content: [{ type: 'text', text: JSON.stringify(result) }] })
  } else if (method === 'initialize') {
    send(id, { serverInfo: { name: 'fake', version: process.argv[2] ?? '0' }, instructions: 'Use add.' })
  } else if (method === 'tools/list' && !params?.cursor) send(id, { tools: [ADD], nextCursor: 'p2' })
  else if (method === 'tools/list') send(id, { tools: [SUB] })
  else if (method === 'tools/call' && params.name === 'add') {
    write({ method: 'notifications/message', params: { level: 'info', data: 'adding' } })
    send(id, { content: [{ type: 'text', text: String(params.arguments.a + params.arguments.b) }] })
  } else if (method === 'tools/call' && params.name === 'roots') {
    // Same id as the client's first request: ids of both sides are separate
    asking.set(1, id)
    write({ id: 1, method: 'roots/list' })
  }
})
