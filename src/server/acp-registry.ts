import { execFile, execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import type { AcpRegistryAgentSummary, AcpRegistryResponse } from '../lib/runner-types'
import { readCache, writeCache } from './cache'
import { getCacheDir } from './config'
import { loadStoredRunners, upsertAcpRunner } from './runners'
import { isServerMirrorMode } from './workspaces'

const execFileAsync = promisify(execFile)

export const ACP_REGISTRY_URL =
  'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json'
const REGISTRY_CACHE_KEY = 'acp_agent_registry_v1'
const REGISTRY_CACHE_TTL_MS = 10 * 60 * 1000
const MAX_ARCHIVE_BYTES = 500 * 1024 * 1024

const AGENT_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/
const BLOCKED_ENV_KEY =
  /^(?:LD_|DYLD_|NODE_OPTIONS$|NODE_PATH$|PATH$|HOME$|SHELL$|PYTHONPATH$|PYTHONSTARTUP$|ELECTRON_RUN_AS_NODE$)/i

export type RegistryVia = 'binary' | 'npx' | 'uvx'

interface BinaryTarget {
  archive: string
  cmd: string
  args?: string[]
  env?: Record<string, string>
  sha256?: string
}

interface PackageTarget {
  package: string
  args?: string[]
  env?: Record<string, string>
}

export interface ParsedRegistryAgent {
  id: string
  name: string
  version: string
  description: string
  icon?: string
  website?: string
  repository?: string
  license?: string
  distribution: {
    binary?: Record<string, BinaryTarget>
    npx?: PackageTarget
    uvx?: PackageTarget
  }
}

export function isStdioRunnersAllowed(): boolean {
  if (!isServerMirrorMode()) return true
  return process.env.REPODECK_ALLOW_STDIO === '1'
}

export function assertStdioRunnersAllowed(): void {
  if (!isStdioRunnersAllowed()) {
    throw new Error(
      'Local stdio ACP runners are disabled in server mirror mode (set REPODECK_ALLOW_STDIO=1 to opt in).',
    )
  }
}

export function platformKey(
  platform: string = process.platform,
  arch: string = process.arch,
): string | null {
  const os = { linux: 'linux', darwin: 'darwin', win32: 'windows' }[platform]
  const cpu = { x64: 'x86_64', arm64: 'aarch64' }[arch]
  return os && cpu ? `${os}-${cpu}` : null
}

function isStr(v: unknown): v is string {
  return typeof v === 'string'
}

function isStrArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every(isStr)
}

function httpsUrl(v: unknown): string | undefined {
  if (!isStr(v)) return undefined
  try {
    const u = new URL(v)
    return u.protocol === 'https:' ? v : undefined
  } catch {
    return undefined
  }
}

function safeRelativePath(p: string): boolean {
  const norm = path.posix.normalize(p.replaceAll('\\', '/'))
  return Boolean(norm) && !path.posix.isAbsolute(norm) && !norm.startsWith('..')
}

function filterEnv(v: unknown): Record<string, string> | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined
  const out: Record<string, string> = {}
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (!isStr(val)) return undefined
    if (!BLOCKED_ENV_KEY.test(k)) out[k] = val
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function parsePackageTarget(raw: unknown): PackageTarget | undefined {
  const t = raw as Record<string, unknown> | null
  if (!t || !isStr(t.package) || !t.package || t.package.startsWith('-')) return undefined
  const env = filterEnv(t.env)
  return {
    package: t.package,
    ...(isStrArray(t.args) && { args: t.args }),
    ...(env && { env }),
  }
}

function parseBinaryTarget(raw: unknown): BinaryTarget | undefined {
  const t = raw as Record<string, unknown> | null
  const archive = httpsUrl(t?.archive)
  if (!t || !archive || !isStr(t.cmd) || !safeRelativePath(t.cmd)) return undefined
  const env = filterEnv(t.env)
  return {
    archive,
    cmd: t.cmd,
    ...(isStrArray(t.args) && { args: t.args }),
    ...(env && { env }),
    ...(isStr(t.sha256) && /^[0-9a-f]{64}$/i.test(t.sha256) && { sha256: t.sha256 }),
  }
}

export function parseAcpRegistry(json: unknown): ParsedRegistryAgent[] {
  const agents = (json as { agents?: unknown })?.agents
  if (!Array.isArray(agents)) {
    throw new Error('ACP registry payload is missing agents[]')
  }
  const out: ParsedRegistryAgent[] = []
  for (const raw of agents as Record<string, unknown>[]) {
    if (
      !raw ||
      !isStr(raw.id) ||
      !AGENT_ID_RE.test(raw.id) ||
      raw.id.includes('..') ||
      !isStr(raw.name) ||
      !isStr(raw.version)
    ) {
      continue
    }
    const dist = (raw.distribution ?? {}) as Record<string, unknown>
    const binary: Record<string, BinaryTarget> = {}
    for (const [plat, target] of Object.entries(
      (dist.binary ?? {}) as Record<string, unknown>,
    )) {
      const parsed = parseBinaryTarget(target)
      if (parsed) binary[plat] = parsed
    }
    const npx = parsePackageTarget(dist.npx)
    const uvx = parsePackageTarget(dist.uvx)

    out.push({
      id: raw.id,
      name: raw.name.slice(0, 100),
      version: raw.version.slice(0, 50),
      description: isStr(raw.description) ? raw.description.slice(0, 500) : '',
      ...(httpsUrl(raw.icon) && { icon: httpsUrl(raw.icon) }),
      ...(httpsUrl(raw.website) && { website: httpsUrl(raw.website) }),
      ...(httpsUrl(raw.repository) && { repository: httpsUrl(raw.repository) }),
      ...(isStr(raw.license) && { license: raw.license.slice(0, 50) }),
      distribution: {
        ...(Object.keys(binary).length > 0 && { binary }),
        ...(npx && { npx }),
        ...(uvx && { uvx }),
      },
    })
  }
  return out
}

function hasCommandOnPath(cmd: string): boolean {
  try {
    execFileSync(process.platform === 'win32' ? 'where' : 'which', [cmd], {
      stdio: 'ignore',
    })
    return true
  } catch {
    return false
  }
}

export function uvxExecutableName(pkg: string): string {
  return pkg.split(/[=<>!~@[;\s]/)[0] ?? pkg
}

export function resolveAvailableVias(
  agent: ParsedRegistryAgent,
  plat: string | null,
  hasCmd: (cmd: string) => boolean = hasCommandOnPath,
): RegistryVia[] {
  const vias: RegistryVia[] = []
  if (plat && agent.distribution.binary?.[plat]) vias.push('binary')
  if (agent.distribution.npx && hasCmd('npx')) vias.push('npx')
  if (agent.distribution.uvx && hasCmd('uvx')) vias.push('uvx')
  return vias
}

export function buildPackageLaunchSpec(
  agent: ParsedRegistryAgent,
  via: 'npx' | 'uvx',
): { command: string; args: string[]; env?: Record<string, string> } {
  const target = agent.distribution[via]
  if (!target) {
    throw new Error(`${agent.name} has no ${via} distribution`)
  }
  const args =
    via === 'npx'
      ? ['-y', target.package, ...(target.args ?? [])]
      : ['--from', target.package, uvxExecutableName(target.package), ...(target.args ?? [])]
  return {
    command: via,
    args,
    ...(target.env && { env: target.env }),
  }
}

async function fetchRawRegistry(force = false): Promise<{
  agents: ParsedRegistryAgent[]
  fetchedAt: string
  fromCache: boolean
}> {
  if (!force) {
    const cached = await readCache<{ agents: ParsedRegistryAgent[]; fetchedAt: string }>(
      REGISTRY_CACHE_KEY,
      REGISTRY_CACHE_TTL_MS,
    )
    if (cached?.isFresh) {
      return { ...cached.data, fromCache: true }
    }
  }

  const res = await fetch(ACP_REGISTRY_URL, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(12_000),
  })
  if (!res.ok) {
    throw new Error(`ACP registry returned HTTP ${res.status}`)
  }
  const json = await res.json()
  const agents = parseAcpRegistry(json)
  const fetchedAt = new Date().toISOString()
  await writeCache(REGISTRY_CACHE_KEY, { agents, fetchedAt })
  return { agents, fetchedAt, fromCache: false }
}

export async function listAcpRegistryAgents(force = false): Promise<AcpRegistryResponse> {
  const plat = platformKey()
  const launchers = (['npx', 'uvx', 'bunx'] as const).filter(hasCommandOnPath)

  try {
    const [{ agents, fetchedAt, fromCache }, storedRunners] = await Promise.all([
      fetchRawRegistry(force),
      loadStoredRunners(),
    ])

    const byRegistryId = new Map<string, { id: string; version?: string }>()
    for (const r of storedRunners) {
      if (r.kind === 'acp' && r.registryId) {
        byRegistryId.set(r.registryId, { id: r.id, version: r.registryVersion })
      }
    }

    const summaries: AcpRegistryAgentSummary[] = agents.map((a) => {
      const availableVias = resolveAvailableVias(a, plat, (c) => launchers.includes(c as 'npx' | 'uvx'))
      // Prefer npx/uvx for instant zero-download setup when available, else binary download
      const via =
        availableVias.find((v) => v === 'npx' || v === 'uvx') ??
        availableVias[0] ??
        null
      const installed = byRegistryId.get(a.id)
      return {
        id: a.id,
        name: a.name,
        version: a.version,
        description: a.description,
        icon: a.icon,
        website: a.website,
        repository: a.repository,
        license: a.license,
        via,
        availableVias,
        installedRunnerId: installed?.id ?? null,
        installedVersion: installed?.version ?? null,
      }
    })

    summaries.sort((a, b) => {
      // Supported agents first, then alphabetical
      if (Boolean(a.via) !== Boolean(b.via)) return a.via ? -1 : 1
      return a.name.localeCompare(b.name)
    })

    return {
      agents: summaries,
      platform: plat,
      availableLaunchers: launchers,
      fetchedAt,
      fromCache,
      error: null,
    }
  } catch (err) {
    return {
      agents: [],
      platform: plat,
      availableLaunchers: launchers,
      fetchedAt: new Date().toISOString(),
      fromCache: false,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

async function downloadAndInstallBinary(
  agent: ParsedRegistryAgent,
  plat: string,
): Promise<{ command: string; args: string[]; env?: Record<string, string> }> {
  const target = agent.distribution.binary?.[plat]
  if (!target) {
    throw new Error(`${agent.name} has no binary distribution for ${plat}`)
  }

  const installDir = path.join(getCacheDir(), 'acp-agents', agent.id, agent.version)
  const expectedCmd = path.resolve(installDir, target.cmd)
  if (!expectedCmd.startsWith(path.resolve(installDir) + path.sep)) {
    throw new Error(`Invalid binary command path: ${target.cmd}`)
  }

  // Already extracted on disk?
  try {
    await fs.access(expectedCmd)
    return { command: expectedCmd, args: target.args ?? [], env: target.env }
  } catch {
    // Download fresh
  }

  const res = await fetch(target.archive, { signal: AbortSignal.timeout(120_000) })
  if (!res.ok) {
    throw new Error(`Failed to download ${agent.name} archive (HTTP ${res.status})`)
  }
  const ab = await res.arrayBuffer()
  if (ab.byteLength > MAX_ARCHIVE_BYTES) {
    throw new Error(`Archive exceeds maximum size (${MAX_ARCHIVE_BYTES} bytes)`)
  }
  const buf = Buffer.from(ab)
  if (target.sha256) {
    const actual = crypto.createHash('sha256').update(buf).digest('hex')
    if (actual.toLowerCase() !== target.sha256.toLowerCase()) {
      throw new Error(`SHA-256 mismatch for ${agent.name} archive`)
    }
  }

  const tmpDir = `${installDir}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`
  await fs.mkdir(tmpDir, { recursive: true })
  const archiveName = path.basename(new URL(target.archive).pathname) || 'archive'
  const archivePath = path.join(tmpDir, archiveName)

  try {
    await fs.writeFile(archivePath, buf)
    if (archiveName.endsWith('.zip')) {
      await execFileAsync('unzip', ['-q', '-o', archivePath, '-d', tmpDir])
    } else if (
      archiveName.endsWith('.tar.gz') ||
      archiveName.endsWith('.tgz') ||
      archiveName.endsWith('.tar.xz') ||
      archiveName.endsWith('.tar')
    ) {
      await execFileAsync('tar', ['-xf', archivePath, '-C', tmpDir])
    } else {
      throw new Error(`Unsupported archive format: ${archiveName}`)
    }
    await fs.unlink(archivePath).catch(() => {})

    await fs.rm(installDir, { recursive: true, force: true })
    await fs.mkdir(path.dirname(installDir), { recursive: true })
    await fs.rename(tmpDir, installDir)
    await fs.chmod(expectedCmd, 0o755).catch(() => {})
  } catch (err) {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
    throw err
  }

  return {
    command: expectedCmd,
    args: target.args ?? [],
    env: target.env,
  }
}

/**
 * Installs / registers an agent from the official ACP Agent Registry as a RepoDeck stdio runner.
 */
export async function installAcpRegistryAgent(input: {
  agentId: string
  via?: RegistryVia
  label?: string
  unsetEnv?: string[]
  defaultCwd?: string
}) {
  assertStdioRunnersAllowed()
  const { agents } = await fetchRawRegistry(false)
  const agent = agents.find((a) => a.id === input.agentId)
  if (!agent) {
    throw new Error(`Agent "${input.agentId}" was not found in the ACP registry`)
  }

  const plat = platformKey()
  const available = resolveAvailableVias(agent, plat)
  const chosenVia =
    input.via && available.includes(input.via)
      ? input.via
      : available.find((v) => v === 'npx' || v === 'uvx') ?? available[0]

  if (!chosenVia) {
    throw new Error(
      `No compatible launcher for "${agent.name}" on ${plat ?? process.platform} (install npx/uvx or use a supported platform).`,
    )
  }

  const spec =
    chosenVia === 'binary'
      ? await downloadAndInstallBinary(agent, plat!)
      : buildPackageLaunchSpec(agent, chosenVia)

  // Check if already installed to update in place
  const stored = await loadStoredRunners()
  const existing = stored.find((r) => r.kind === 'acp' && r.registryId === agent.id)

  const defaultUnset =
    input.unsetEnv !== undefined
      ? input.unsetEnv
      : agent.id.includes('claude')
        ? ['ANTHROPIC_API_KEY']
        : undefined

  return upsertAcpRunner({
    id: existing?.id,
    label: input.label?.trim() || agent.name,
    transport: 'stdio',
    command: spec.command,
    args: spec.args,
    env: spec.env,
    unsetEnv: defaultUnset,
    registryId: agent.id,
    registryVersion: agent.version,
    defaultCwd: input.defaultCwd,
    enabled: true,
  })
}
