import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { parse as parseToml } from 'smol-toml'
import { z } from 'zod'
import { getCacheDir, getConfiguredOwner, getWorkspaceRoot } from './config'
import type { ForgeAccountConfig, ForgeKind } from '../lib/types'

const execFileAsync = promisify(execFile)

const forgeKindSchema = z.enum(['github', 'gitlab', 'gitea', 'gitly', 'gitcafe'])

export const forgeAccountConfigSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  url: z.string().url(),
  forge: forgeKindSchema.optional(),
  baseUrl: z.string().url().optional(),
  tokenEnv: z
    .string()
    .regex(/^[A-Z0-9_]+$/, 'Use an environment variable name like CODEBERG_TOKEN')
    .optional(),
  enabled: z.boolean().default(true),
})

const accountsFileSchema = z.object({
  accounts: z.array(forgeAccountConfigSchema).default([]),
})

export function parseOwnerUrlMeta(rawUrl: string): {
  host: string
  owner: string
  inferredForge: ForgeKind
} {
  const u = new URL(rawUrl)
  const host = u.host.toLowerCase().replace(/^www\./, '')
  const owner = u.pathname.replace(/^\/+|\/+$/g, '')
  let inferredForge: ForgeKind = 'github'
  if (host === 'gitlab.com' || host.startsWith('gitlab.') || host === 'salsa.debian.org' || host === 'invent.kde.org') {
    inferredForge = 'gitlab'
  } else if (
    host === 'codeberg.org' ||
    host === 'gitea.com' ||
    host.startsWith('gitea.') ||
    host.startsWith('forgejo.') ||
    host === 'projects.blender.org' ||
    host === 'git.lix.systems'
  ) {
    inferredForge = 'gitea'
  } else if (host === 'gitly.org' || host.startsWith('gitly.')) {
    inferredForge = 'gitly'
  } else if (host === 'git.cafe') {
    inferredForge = 'gitcafe'
  }
  return { host, owner, inferredForge }
}

export function makeAccountId(url: string, forge?: ForgeKind): string {
  const { host, owner, inferredForge } = parseOwnerUrlMeta(url)
  const f = forge ?? inferredForge
  return `${f}:${host}/${owner}`.toLowerCase()
}

function getAccountsJsonPath(): string {
  return path.join(getCacheDir(), 'accounts.json')
}

async function detectDefaultGithubOwner(): Promise<string> {
  const envOwner = getConfiguredOwner()
  if (envOwner) return envOwner
  try {
    const { stdout } = await execFileAsync('gh', ['api', 'user', '--jq', '.login'], {
      timeout: 4000,
    })
    const login = stdout.trim()
    if (login) return login
  } catch {
    // ignore
  }
  return 'phil65'
}

async function loadOptionalTomlAccounts(): Promise<ForgeAccountConfig[] | null> {
  const candidates = [
    process.env.REPODECK_CONFIG,
    path.join(process.cwd(), 'repodeck.config.toml'),
    path.join(getWorkspaceRoot(), 'repodeck.config.toml'),
  ].filter((x): x is string => Boolean(x))

  for (const file of candidates) {
    try {
      const raw = await fs.readFile(file, 'utf8')
      const parsed = accountsFileSchema.safeParse(parseToml(raw))
      if (parsed.success && parsed.data.accounts.length > 0) {
        return parsed.data.accounts
      }
    } catch {
      // ignore missing/unreadable
    }
  }
  return null
}

export async function loadAccounts(): Promise<ForgeAccountConfig[]> {
  // 1. Persisted UI-managed accounts in .repodeck-cache/accounts.json
  try {
    const raw = await fs.readFile(getAccountsJsonPath(), 'utf8')
    const parsed = accountsFileSchema.safeParse(JSON.parse(raw))
    if (parsed.success && parsed.data.accounts.length > 0) {
      return parsed.data.accounts
    }
  } catch {
    // not yet created
  }

  // 2. Optional declarative repodeck.config.toml
  const fromToml = await loadOptionalTomlAccounts()
  if (fromToml) {
    return fromToml
  }

  // 3. Zero-config default: primary GitHub account
  const login = await detectDefaultGithubOwner()
  return [
    {
      id: `github:github.com/${login.toLowerCase()}`,
      label: `GitHub (@${login})`,
      url: `https://github.com/${login}`,
      forge: 'github',
      enabled: true,
    },
  ]
}

export async function saveAccounts(accounts: ForgeAccountConfig[]): Promise<ForgeAccountConfig[]> {
  const validated = accountsFileSchema.parse({ accounts }).accounts
  const dir = getCacheDir()
  await fs.mkdir(dir, { recursive: true })
  const filePath = getAccountsJsonPath()
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`
  await fs.writeFile(tmp, JSON.stringify({ accounts: validated }, null, 2), 'utf8')
  await fs.rename(tmp, filePath)
  return validated
}

export async function addAccount(input: {
  url: string
  label?: string
  forge?: ForgeKind
  baseUrl?: string
  tokenEnv?: string
}): Promise<ForgeAccountConfig[]> {
  const cleanUrl = input.url.trim().replace(/\/+$/, '')
  const meta = parseOwnerUrlMeta(cleanUrl)
  if (!meta.owner) {
    throw new Error('Owner URL must include a username, org, or group (e.g. https://codeberg.org/phil65)')
  }
  const forge = input.forge ?? meta.inferredForge
  const id = makeAccountId(cleanUrl, forge)
  const defaultLabel = `${meta.host === 'github.com' ? 'GitHub' : meta.host === 'gitlab.com' ? 'GitLab' : meta.host === 'codeberg.org' ? 'Codeberg' : meta.host} (@${meta.owner})`

  const current = await loadAccounts()
  const nextAccount: ForgeAccountConfig = {
    id,
    label: input.label?.trim() || defaultLabel,
    url: cleanUrl,
    forge,
    baseUrl: input.baseUrl?.trim() || undefined,
    tokenEnv: input.tokenEnv?.trim() || undefined,
    enabled: true,
  }

  const idx = current.findIndex((a) => a.id === id)
  if (idx >= 0) {
    current[idx] = nextAccount
  } else {
    current.push(nextAccount)
  }
  return saveAccounts(current)
}

export async function toggleAccountEnabled(id: string, enabled: boolean): Promise<ForgeAccountConfig[]> {
  const current = await loadAccounts()
  const next = current.map((a) => (a.id === id ? { ...a, enabled } : a))
  return saveAccounts(next)
}

export async function removeAccount(id: string): Promise<ForgeAccountConfig[]> {
  const current = await loadAccounts()
  const next = current.filter((a) => a.id !== id)
  return saveAccounts(next)
}
