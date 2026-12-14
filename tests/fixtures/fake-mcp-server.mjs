import readline from 'node:readline'

const send = (id, result) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`)
console.log('not JSON: some servers log to stdout')
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line)
  if (method === 'initialize') send(id, { serverInfo: { name: 'fake', version: process.argv[2] ?? '0' } })
  else if (method === 'tools/list' && !params.cursor) send(id, { tools: [{ name: 'add' }], nextCursor: 'p2' })
  else if (method === 'tools/list') send(id, { tools: [{ name: 'sub' }] })
})
