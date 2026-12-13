import { parse as parseToml } from 'smol-toml'
import type { PublishedMcpServer } from '../lib/types'
import { readRepoFile } from './agent-setup'

/**
 * The MCP server a repo provides, from the MCP Registry's `server.json` in its root
 * (https://modelcontextprotocol.io/registry). The file marks the repo whether or not the server is
 * published there. Servers a repo only uses are in `.mcp.json`, see `agent-setup.ts`.
 */

/** Other tools have a `server.json` too, so the file has to name MCP's schema. */
const MCP_SCHEMA = /"\$schema"\s*:\s*"https?:\/\/[^"/]*modelcontextprotocol\.io\//
/** Registries whose package version is the version in the repo's manifest. */
const MANIFEST_REGISTRIES = ['npm', 'pypi', 'cargo']

const str = (value: unknown): string | null => (typeof value === 'string' && value ? value : null)
const list = (value: unknown): any[] => (Array.isArray(value) ? value.filter(Boolean) : [])

/** Versions in the root manifests; none if a manifest is missing, unreadable or has no version. */
async function manifestVersions(repoPath: string): Promise<string[]> {
  const read = async (file: string, pick: (data: any) => unknown[]) => {
    const text = (await readRepoFile(repoPath, file))?.text
    if (!text) return []
    try {
      return pick(file.endsWith('.json') ? JSON.parse(text) : parseToml(text))
    } catch {
      return []
    }
  }
  const found = await Promise.all([
    read('package.json', (d) => [d?.version]),
    read('pyproject.toml', (d) => [d?.project?.version]),
    read('Cargo.toml', (d) => [d?.package?.version, d?.workspace?.package?.version]),
  ])
  return [...new Set(found.flat().filter((v): v is string => str(v) !== null))]
}

/** Names, versions, transport and host only: arguments, env, headers and URL paths stay here. */
export async function scanPublishedMcpServer(repoPath: string): Promise<PublishedMcpServer | null> {
  const text = (await readRepoFile(repoPath, 'server.json'))?.text
  if (!text || !MCP_SCHEMA.test(text)) return null

  let data: any
  try {
    data = JSON.parse(text)
  } catch {
    // The parser's message can quote the file, so it is not repeated here.
    data = null
  }
  const packages = list(data?.packages)
  const remotes = list(data?.remotes)
  const server: PublishedMcpServer = {
    name: str(data?.name),
    title: str(data?.title),
    description: str(data?.description),
    version: str(data?.version),
    endpoints: [
      ...packages.map((p) => ({
        transport: str(p.transport?.type) ?? 'stdio',
        target: [str(p.registryType), str(p.identifier)].filter(Boolean).join(': ') || null,
      })),
      ...remotes.map((r) => ({
        transport: str(r.type) ?? 'http',
        target: typeof r.url === 'string' && URL.canParse(r.url) ? new URL(r.url).host : null,
      })),
    ],
    problem: null,
  }

  if (!data) server.problem = 'server.json is not valid JSON'
  else if (!server.name || !server.version) server.problem = 'server.json needs a "name" and a "version"'
  else if (remotes.length === 0) {
    // A hosted server (remotes) has its own version, a packaged one the version of its package.
    const current = await manifestVersions(repoPath)
    const stated = [
      server.version,
      ...packages.filter((p) => MANIFEST_REGISTRIES.includes(p.registryType)).map((p) => str(p.version)),
    ]
    const stale = stated.find((v) => v && current.length > 0 && !current.includes(v))
    if (stale) server.problem = `server.json has version ${stale}, the package has ${current.join(' / ')}`
  }
  return server
}
