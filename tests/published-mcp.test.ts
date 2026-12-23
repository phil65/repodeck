import { afterEach, beforeEach, expect, test } from 'bun:test'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { scanPublishedMcpServer } from '../src/server/published-mcp'

const SCHEMA = 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json'
let repo = ''

beforeEach(async () => {
  repo = await fs.mkdtemp(path.join(os.tmpdir(), 'repodeck-mcp-'))
})

afterEach(async () => {
  await fs.rm(repo, { recursive: true, force: true })
})

const write = (name: string, text: string) => fs.writeFile(path.join(repo, name), text)
const writeServer = (fields: object) =>
  write(
    'server.json',
    JSON.stringify({ $schema: SCHEMA, name: 'io.github.me/app', description: 'Does it', version: '1.2.0', ...fields }),
  )
const problem = async () => (await scanPublishedMcpServer(repo))?.problem

test('reads an MCP server.json, without arguments, env or URL paths', async () => {
  await writeServer({
    title: 'App',
    packages: [
      {
        registryType: 'npm',
        identifier: 'app',
        version: '1.2.0',
        transport: { type: 'stdio' },
        packageArguments: [{ type: 'positional', value: 'SECRET' }],
        environmentVariables: [{ name: 'KEY', value: 'SECRET' }],
      },
    ],
    remotes: [{ type: 'streamable-http', url: 'https://u:SECRET@mcp.example.com/SECRET' }],
  })
  const server = await scanPublishedMcpServer(repo)
  expect(server).toEqual({
    name: 'io.github.me/app',
    title: 'App',
    description: 'Does it',
    version: '1.2.0',
    endpoints: [
      { transport: 'stdio', target: 'npm: app' },
      { transport: 'streamable-http', target: 'mcp.example.com' },
    ],
    problem: null,
  })
})

test('ignores repos without one and server.json files of other tools', async () => {
  expect(await scanPublishedMcpServer(repo)).toBeNull()
  await write('server.json', '{"name": "api", "port": 3000}')
  expect(await scanPublishedMcpServer(repo)).toBeNull()
  await write('server.json', '[]')
  expect(await scanPublishedMcpServer(repo)).toBeNull()
  await write('server.json', '{ broken')
  expect(await scanPublishedMcpServer(repo)).toBeNull()
})

test('reports an MCP server.json it cannot read instead of dropping it', async () => {
  await write('server.json', `{"$schema": "${SCHEMA}", SECRET`)
  const server = await scanPublishedMcpServer(repo)
  expect(server?.problem).toBe('server.json is not valid JSON')
  expect(JSON.stringify(server)).not.toContain('SECRET')
  await write('server.json', JSON.stringify({ $schema: SCHEMA, title: 'No name' }))
  expect(await problem()).toBe('server.json needs a "name" and a "version"')
})

test('flags versions the package has moved past', async () => {
  const stale = 'server.json has version 1.2.0, the package has 1.3.0'
  await writeServer({})
  expect(await problem()).toBeNull()

  await write('package.json', '{"version": "1.2.0"}')
  expect(await problem()).toBeNull()
  await write('package.json', '{"version": "1.3.0"}')
  expect(await problem()).toBe(stale)
  await fs.rm(path.join(repo, 'package.json'))

  await write('pyproject.toml', '[project]\nname = "app"\nversion = "1.3.0"\n')
  expect(await problem()).toBe(stale)
  await fs.rm(path.join(repo, 'pyproject.toml'))

  await write('Cargo.toml', '[workspace]\nmembers = []\n[workspace.package]\nversion = "1.3.0"\n')
  expect(await problem()).toBe(stale)
  await write(
    'Cargo.toml',
    '[package]\nname = "app"\nversion.workspace = true\n[workspace.package]\nversion = "1.3.0"\n',
  )
  expect(await problem()).toBe(stale)

  // Both versions in the file have to follow.
  await writeServer({ version: '1.3.0', packages: [{ registryType: 'cargo', identifier: 'app', version: '1.2.0' }] })
  expect(await problem()).toBe(stale)
  // A hosted server has its own version.
  await writeServer({ remotes: [{ type: 'streamable-http', url: 'https://mcp.example.com/' }] })
  expect(await problem()).toBeNull()
})
