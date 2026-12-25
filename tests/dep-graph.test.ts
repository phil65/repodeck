import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { topologicalReleaseOrder } from '../src/lib/graph'
import type { RepoRecord } from '../src/lib/types'
import { scanWorkspace } from '../src/server/workspace'

describe('release order with a dependency cycle (#39)', () => {
  /** Release order of `{ repo: its dependencies }`, in the order given. */
  const order = (deps: Record<string, string[]>) =>
    topologicalReleaseOrder(
      Object.entries(deps).map(([key, requiredDeps]) => ({ key, requiredDeps }) as unknown as RepoRecord),
    ).map((r) => r.key)

  test('repos that need the cycle come after it', () => {
    expect(order({ app: ['lib'], lib: ['a'], b: ['a'], a: ['b'] })).toEqual(['a', 'b', 'lib', 'app'])
  })

  test('the whole cycle comes before a repo that needs one of its members', () => {
    expect(order({ lib: ['x'], x: ['y'], y: ['z'], z: ['x', 'base'], base: [] })).toEqual([
      'base',
      'x',
      'y',
      'z',
      'lib',
    ])
  })

  test('two cycles, one needing the other, and a repo that needs itself', () => {
    expect(order({ app: ['a'], a: ['b'], b: ['a', 'y'], y: ['z'], z: ['y'] })).toEqual(['y', 'z', 'a', 'b', 'app'])
    expect(order({ app: ['own'], own: ['own'] })).toEqual(['own', 'app'])
  })

  test('without a cycle the order stays as it was', () => {
    expect(order({ app: ['lib', 'gone'], lib: ['a', 'b'], b: ['a'], a: [] })).toEqual(['a', 'b', 'lib', 'app'])
  })
})

describe('dependencies in Cargo.toml (#41)', () => {
  let root = ''

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true })
  })

  test('renamed crates count under their own name, and target tables are read', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'repodeck-cargo-'))
    const addRepo = async (name: string, deps = '') => {
      const dir = path.join(root, name)
      await fs.mkdir(dir)
      execFileSync('git', ['init', '-q'], { cwd: dir })
      execFileSync('git', ['remote', 'add', 'origin', `https://github.com/acme/${name}.git`], { cwd: dir })
      await fs.writeFile(path.join(dir, 'Cargo.toml'), `[package]\nname = "${name}"\nversion = "1.0.0"\n${deps}`)
    }
    for (const name of ['alias', 'real-crate', 'unix-only', 'build-tool', 'test-tool', 'maybe']) await addRepo(name)
    await addRepo(
      'app',
      `
[dependencies]
alias = { package = "real_crate", version = "1" }

[target.'cfg(unix)'.dependencies]
unix-only = "1"
maybe = { version = "1", optional = true }

[target.x86_64-pc-windows-msvc.build-dependencies]
build-tool = "1"

[target.'cfg(unix)'.dev-dependencies]
test-tool = "1"
`,
    )
    const ws = await scanWorkspace(root, 'acme')
    expect([...ws.requiredDeps.get('acme/app')!].sort()).toEqual([
      'acme/build-tool',
      'acme/real-crate',
      'acme/unix-only',
    ])
    expect([...ws.optionalDeps.get('acme/app')!].sort()).toEqual(['acme/maybe', 'acme/test-tool'])
    expect(ws.usedBy.get('acme/alias') ?? []).toEqual([])
  })
})
