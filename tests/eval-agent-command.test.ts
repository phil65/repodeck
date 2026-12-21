import { describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { absoluteCommand } from '../src/server/evals/agent'

describe('absoluteCommand', () => {
  test('finds a bare command on PATH (Codex wants absolute MCP server commands)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repodeck-path-'))
    const bin = path.join(dir, 'mcp-thing')
    fs.writeFileSync(bin, '#!/bin/sh\n', { mode: 0o755 })
    expect(absoluteCommand('mcp-thing', `/nonexistent${path.delimiter}${dir}`)).toBe(bin)
  })

  test('keeps a command not found, and resolves paths', () => {
    expect(absoluteCommand('no-such-command-here', '/nonexistent')).toBe('no-such-command-here')
    expect(absoluteCommand('/usr/bin/env', '')).toBe('/usr/bin/env')
    expect(path.isAbsolute(absoluteCommand('./scripts/x.ts', ''))).toBe(true)
  })
})
