import { afterEach, describe, expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import { repodeckManifestSchema } from '../src/lib/manifest-schema'
import {
  cargoSpecToSemverRange,
  compareVersions,
  satisfiesVersionSpec,
} from '../src/lib/versions'
import { loadAccounts, removeAccount, saveAccounts } from '../src/server/accounts'
import {
  readValidatedListStore,
  updateValidatedListStore,
} from '../src/server/json-store'
import { handleMcpJsonRpc, MCP_PROTOCOL_VERSION } from '../src/server/mcp-server'
import { createAgentRun, loadAgentRuns } from '../src/server/runners'
import { scanWorkspace } from '../src/server/workspace'

const execFileAsync = promisify(execFile)

const tempDirs: string[] = []
const origCacheDir = process.env.REPODECK_CACHE_DIR

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'repodeck-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  if (origCacheDir === undefined) delete process.env.REPODECK_CACHE_DIR
  else process.env.REPODECK_CACHE_DIR = origCacheDir

  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true })
  }
})

describe('#11 and #12: Version comparison and specifier matching', () => {
  test('PEP 440 post, dev, and pre-release ordering (#12)', () => {
    expect(compareVersions('0.9.0.post1', '0.10.0', 'pypi')).toBeLessThan(0)
    expect(compareVersions('2.10.0', '2.9.0.post0', 'pypi')).toBeGreaterThan(0)
    expect(compareVersions('1.0.0rc2', '1.0.0rc1', 'pypi')).toBeGreaterThan(0)
    expect(compareVersions('1.0.0rc2', '1.0.0', 'pypi')).toBeLessThan(0)
    expect(compareVersions('1.0.0.dev1', '1.0.0a1', 'pypi')).toBeLessThan(0)
    expect(compareVersions('1.0.0.post1', '1.0.0', 'pypi')).toBeGreaterThan(0)
  })

  test('isLatestConstrained via satisfiesVersionSpec (#11)', () => {
    // ~=1.4 (PyPI): 2.0.0 is NOT satisfied (capped)
    expect(satisfiesVersionSpec('pypi', '2.0.0', '~=1.4')).toBe(false)
    expect(satisfiesVersionSpec('pypi', '1.9.0', '~=1.4')).toBe(true)

    // >=1.0,==1.* (PyPI): 2.0.0 is NOT satisfied (capped)
    expect(satisfiesVersionSpec('pypi', '2.0.0', '>=1.0,==1.*')).toBe(false)
    expect(satisfiesVersionSpec('pypi', '1.9.3', '>=1.0,==1.*')).toBe(true)

    // 1.x (npm): 2.0.0 is NOT satisfied (capped)
    expect(satisfiesVersionSpec('npm', '2.0.0', '1.x')).toBe(false)
    expect(satisfiesVersionSpec('npm', '1.9.0', '1.x')).toBe(true)

    // ^0.0.3 (npm): 0.0.4 is NOT satisfied (capped)
    expect(satisfiesVersionSpec('npm', '0.0.4', '^0.0.3')).toBe(false)
    expect(satisfiesVersionSpec('npm', '0.0.3', '^0.0.3')).toBe(true)

    // ^18 || ^19 (npm): 19.2.0 IS satisfied (in range)
    expect(satisfiesVersionSpec('npm', '19.2.0', '^18 || ^19')).toBe(true)
    expect(satisfiesVersionSpec('npm', '20.0.0', '^18 || ^19')).toBe(false)
  })

  test('Cargo multi-version matching (#10)', () => {
    expect(cargoSpecToSemverRange('0.22')).toBe('^0.22')
    expect(satisfiesVersionSpec('crates', '0.22.1', '0.22')).toBe(true)
    expect(satisfiesVersionSpec('crates', '0.23.1', '0.22')).toBe(false)
  })
})

describe('#5: JSON store locking & per-record resilience', () => {
  test('10 parallel createAgentRun calls preserve all 10 runs', async () => {
    const dir = await makeTempDir()
    process.env.REPODECK_CACHE_DIR = dir

    await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        createAgentRun({
          runnerId: 'acp-test',
          runnerKind: 'acp',
          runnerLabel: 'Test Runner',
          repoKey: `repo-${idx}`,
          title: `Run ${idx}`,
          prompt: `Prompt ${idx}`,
          status: 'running',
        }),
      ),
    )

    const loaded = await loadAgentRuns()
    expect(loaded.length).toBe(10)
  })

  test('one invalid record does not drop valid records, and corrupt JSON is backed up', async () => {
    const dir = await makeTempDir()
    const file = path.join(dir, 'items.json')
    const schema = z.object({ id: z.string().min(1) })

    await fs.writeFile(
      file,
      JSON.stringify({ items: [{ id: 'ok-1' }, { bad: true }, { id: 'ok-2' }] }),
      'utf8',
    )
    const res = await readValidatedListStore(file, 'items', schema)
    expect(res.items.map((x) => x.id)).toEqual(['ok-1', 'ok-2'])
    expect(res.droppedCount).toBe(1)

    await fs.writeFile(file, '{not-json', 'utf8')
    await updateValidatedListStore(file, 'items', schema, (cur) => ({
      next: [...cur, { id: 'fresh' }],
      result: null,
    }))
    const files = await fs.readdir(dir)
    expect(files.some((f) => f.startsWith('items.json.corrupt.'))).toBe(true)
  })
})

describe('#24 and #25: MCP JSON-RPC validation and protocol negotiation', () => {
  test('ignores JSON-RPC response objects and rejects requests without method', async () => {
    const respRes = await handleMcpJsonRpc({ jsonrpc: '2.0', id: 1, result: {} })
    expect(respRes).toBeNull()

    const badRes = await handleMcpJsonRpc({ jsonrpc: '2.0', id: 2 })
    expect(badRes?.error?.code).toBe(-32600)
  })

  test('negotiates supported protocol versions and falls back on unsupported ones', async () => {
    const unsupported = await handleMcpJsonRpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '1999-01-01' },
    })
    expect((unsupported?.result as any)?.protocolVersion).toBe(MCP_PROTOCOL_VERSION)

    const supported = await handleMcpJsonRpc({
      jsonrpc: '2.0',
      id: 2,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26' },
    })
    expect((supported?.result as any)?.protocolVersion).toBe('2025-03-26')
  })
})

describe('#32: Removing the last account keeps accounts empty', () => {
  test('empty saved accounts.json is preserved without falling back to default', async () => {
    const dir = await makeTempDir()
    process.env.REPODECK_CACHE_DIR = dir

    await saveAccounts([
      {
        id: 'github:github.com/acme',
        label: 'GitHub (@acme)',
        url: 'https://github.com/acme',
        forge: 'github',
        enabled: true,
      },
    ])
    const afterRemove = await removeAccount('github:github.com/acme')
    expect(afterRemove).toEqual([])

    const reloaded = await loadAccounts()
    expect(reloaded).toEqual([])
  })
})

describe('#19: command watcher type removed in favor of [[tasks]]', () => {
  test('manifest schema rejects watch type="command"', () => {
    const res = repodeckManifestSchema.safeParse({
      watch: [{ name: 'Bad', type: 'command', cmd: 'echo hi' }],
    })
    expect(res.success).toBe(false)
  })
})

describe('#29: Canonical owner/repo keys across multiple dev folders', () => {
  test('keeps two distinct repos that share the same local folder name', async () => {
    const rootA = await makeTempDir()
    const rootB = await makeTempDir()
    const dirA = path.join(rootA, 'one')
    const dirB = path.join(rootB, 'one')
    await fs.mkdir(dirA, { recursive: true })
    await fs.mkdir(dirB, { recursive: true })

    await execFileAsync('git', ['init'], { cwd: dirA })
    await execFileAsync('git', ['remote', 'add', 'origin', 'https://github.com/acme/one.git'], {
      cwd: dirA,
    })
    await execFileAsync('git', ['init'], { cwd: dirB })
    await execFileAsync('git', ['remote', 'add', 'origin', 'https://github.com/acme/other.git'], {
      cwd: dirB,
    })

    const ws = await scanWorkspace([rootA, rootB], 'acme')
    const keys = ws.repos.map((r) => r.repoKey).sort()
    expect(keys).toEqual(['acme/one', 'acme/other'])
    expect(ws.repos.find((r) => r.repoKey === 'acme/one')?.localPath).toBe(dirA)
    expect(ws.repos.find((r) => r.repoKey === 'acme/other')?.localPath).toBe(dirB)
  })
})
