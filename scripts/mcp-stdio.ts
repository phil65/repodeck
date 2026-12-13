#!/usr/bin/env bun
/**
 * Standalone stdio MCP server for RepoDeck.
 *
 * Usage:
 *   bun run mcp
 *   # or from any working directory:
 *   bun /home/phil65/dev/oss/repodeck/scripts/mcp-stdio.ts
 *
 * Shares `.repodeck-cache/` with the web UI so agents get instant, zero-token
 * access to workspace overview, upstream spec drift, outdated deps, dep graph,
 * and T3 Network dispatch.
 */

import path from 'node:path'
import readline from 'node:readline'

// Pin cache dir to RepoDeck's own folder when invoked from another cwd
const repoDeckRoot = path.resolve(import.meta.dirname, '..')
if (!process.env.REPODECK_CACHE_DIR) {
  process.env.REPODECK_CACHE_DIR = path.join(repoDeckRoot, '.repodeck-cache')
}

import { handleMcpJsonRpc } from '../src/server/mcp-server'

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
})

process.stdout.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EPIPE') process.exit(0)
})

function writeJson(payload: unknown): void {
  if (process.stdout.destroyed) return
  process.stdout.write(`${JSON.stringify(payload)}\n`)
}

rl.on('line', (line) => {
  const trimmed = line.trim()
  if (!trimmed) return

  void (async () => {
    try {
      let parsed: unknown
      try {
        parsed = JSON.parse(trimmed)
      } catch {
        writeJson({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' },
        })
        return
      }

      if (Array.isArray(parsed)) {
        if (parsed.length === 0) {
          writeJson({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32600, message: 'Invalid Request' },
          })
          return
        }
        const results = []
        for (const item of parsed) {
          const res = await handleMcpJsonRpc(item)
          if (res !== null) results.push(res)
        }
        if (results.length > 0) writeJson(results)
        return
      }

      const res = await handleMcpJsonRpc(parsed)
      if (res !== null) writeJson(res)
    } catch (err) {
      writeJson({
        jsonrpc: '2.0',
        id: null,
        error: {
          code: -32603,
          message: err instanceof Error ? err.message : 'Internal error',
        },
      })
    }
  })()
})
