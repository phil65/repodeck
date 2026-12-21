#!/usr/bin/env bun
/**
 * The delegation MCP server of an eval run as an agent starts it (docs/evals.md, Delegation):
 *
 *   bun scripts/eval-delegate-relay.ts <socket>
 *
 * Relays stdio to the Unix socket the runner listens on, where the run's `DelegationHost`
 * (`src/server/evals/delegation.ts`) answers and runs the subagents. Ends when either side does.
 */
import net from 'node:net'

const socket = process.argv[2]
if (!socket) {
  process.stderr.write('usage: eval-delegate-relay <socket>\n')
  process.exit(2)
}

const conn = net.connect(socket)
conn.on('error', (err) => {
  process.stderr.write(`eval-delegate-relay: ${err.message}\n`)
  process.exit(1)
})
conn.on('close', () => process.exit(0))
process.stdin.on('end', () => conn.end())
process.stdin.pipe(conn)
conn.pipe(process.stdout)
