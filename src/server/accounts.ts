import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { parse as parseToml } from 'smol-toml'
import { z } from 'zod'
import { getCacheDir, getConfiguredOwner, getWorkspaceRoot } from './config'
import { atomicWriteJson, readValidatedListStore, updateValidatedListStore } from './json-store'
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

async function detectDefaultGithubOwner(): Promise<string | null> {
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
  return null
}

interface TomlAccounts {
  /** Null when there is no config file with accounts */
  accounts: ForgeAccountConfig[] | null
  /** What could not be read, with the file */
  errors: string[]
}

async function loadOptionalTomlAccounts(): Promise<TomlAccounts> {
  const failed = (msg: string): TomlAccounts => {
    console.warn(`[repodeck:accounts] ${msg}`)
    return { accounts: [], errors: [msg] }
  }
  const candidates = [
    process.env.REPODECK_CONFIG,
    path.join(process.cwd(), 'repodeck.config.toml'),
    path.join(getWorkspaceRoot(), 'repodeck.config.toml'),
  ].filter((x): x is string => Boolean(x))

  for (const file of candidates) {
    let raw: string
    try {
      raw = await fs.readFile(file, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue
      return failed(`${file}: ${err instanceof Error ? err.message : String(err)}`)
    }

    let tomlData: unknown
    try {
      tomlData = parseToml(raw)
    } catch (err) {
      // Only the reason: the other lines quote the file
      const reason = (err instanceof Error ? err.message : String(err)).split('\n')[0]
      return failed(`${file}: invalid TOML (${reason})`)
    }

    if (!tomlData || typeof tomlData !== 'object' || Array.isArray(tomlData)) {
      return failed(`${file}: expected TOML table with [[accounts]]`)
    }

    const rawAccounts = (tomlData as Record<string, unknown>).accounts
    if (rawAccounts === undefined) continue
    if (!Array.isArray(rawAccounts)) {
      return failed(`${file}: "accounts" must be a list of [[accounts]] tables`)
    }

    const valid: ForgeAccountConfig[] = []
    const errors: string[] = []
    for (let i = 0; i < rawAccounts.length; i++) {
      const entry = rawAccounts[i]
      const res = forgeAccountConfigSchema.safeParse(entry)
      if (res.success) {
        valid.push(res.data)
      } else {
        const entryId =
          entry && typeof entry === 'object' && typeof (entry as { id?: unknown }).id === 'string'
            ? (entry as { id: string }).id
            : `#${i + 1}`
        const detail = res.error.issues.map((iss) => `${iss.path.join('.') || 'account'}: ${iss.message}`).join('; ')
        const msg = `${file}: skipped invalid account ${entryId} (${detail})`
        errors.push(msg)
        console.warn(`[repodeck:accounts] ${msg}`)
      }
    }

    if (valid.length > 0 || errors.length > 0) {
      return { accounts: valid, errors }
    }
  }
  return { accounts: null, errors: [] }
}

export async function loadAccounts(): Promise<ForgeAccountConfig[]> {
  return (await loadAccountsWithErrors()).accounts
}

/** The accounts, and what is wrong with `repodeck.config.toml` if they come from there. */
export async function loadAccountsWithErrors(): Promise<{ accounts: ForgeAccountConfig[]; errors: string[] }> {
  // 1. Persisted UI-managed accounts in .repodeck-cache/accounts.json (empty list stays empty)
  const stored = await readValidatedListStore(getAccountsJsonPath(), 'accounts', forgeAccountConfigSchema)
  if (stored.exists && !stored.parseError) {
    return { accounts: stored.items, errors: [] }
  }

  // 2. Optional declarative repodeck.config.toml
  const fromToml = await loadOptionalTomlAccounts()
  if (fromToml.accounts) {
    return { accounts: fromToml.accounts, errors: fromToml.errors }
  }

  // 3. Zero-config default: detected GitHub user (if REPODECK_OWNER or `gh` is configured)
  const login = await detectDefaultGithubOwner()
  if (!login) return { accounts: [], errors: [] }
  const account: ForgeAccountConfig = {
    id: `github:github.com/${login.toLowerCase()}`,
    label: `GitHub (@${login})`,
    url: `https://github.com/${login}`,
    forge: 'github',
    enabled: true,
  }
  return { accounts: [account], errors: [] }
}

/**
 * Builds the allowed `host/owner` set from enabled forge accounts for scanning local workspaces.
 */
export async function getAllowedHostOwners(): Promise<Set<string>> {
  const configuredAccounts = await loadAccounts()
  const allowed = new Set<string>()
  for (const acct of configuredAccounts) {
    if (!acct.enabled) continue
    try {
      const meta = parseOwnerUrlMeta(acct.url)
      if (meta.host && meta.owner) {
        allowed.add(`${meta.host}/${meta.owner}`.toLowerCase())
      }
    } catch {
      // ignore invalid account URL
    }
  }
  return allowed
}

export async function saveAccounts(accounts: ForgeAccountConfig[]): Promise<ForgeAccountConfig[]> {
  const validated = accountsFileSchema.parse({ accounts }).accounts
  await atomicWriteJson(getAccountsJsonPath(), { accounts: validated })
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

  const nextAccount: ForgeAccountConfig = {
    id,
    label: input.label?.trim() || defaultLabel,
    url: cleanUrl,
    forge,
    baseUrl: input.baseUrl?.trim() || undefined,
    tokenEnv: input.tokenEnv?.trim() || undefined,
    enabled: true,
  }

  // Ensure initial accounts are seeded before mutating if accounts.json doesn't exist yet
  const initial = await loadAccounts()
  return updateValidatedListStore(getAccountsJsonPath(), 'accounts', forgeAccountConfigSchema, (stored) => {
    const current = stored.length > 0 ? stored : initial
    const idx = current.findIndex((a) => a.id === id)
    const next = [...current]
    if (idx >= 0) {
      next[idx] = nextAccount
    } else {
      next.push(nextAccount)
    }
    return { next, result: next }
  })
}

export async function toggleAccountEnabled(id: string, enabled: boolean): Promise<ForgeAccountConfig[]> {
  const initial = await loadAccounts()
  return updateValidatedListStore(getAccountsJsonPath(), 'accounts', forgeAccountConfigSchema, (stored) => {
    const base = stored.length > 0 ? stored : initial
    const next = base.map((a) => (a.id === id ? { ...a, enabled } : a))
    return { next, result: next }
  })
}

export async function removeAccount(id: string): Promise<ForgeAccountConfig[]> {
  const initial = await loadAccounts()
  return updateValidatedListStore(getAccountsJsonPath(), 'accounts', forgeAccountConfigSchema, (stored) => {
    const base = stored.length > 0 ? stored : initial
    const next = base.filter((a) => a.id !== id)
    return { next, result: next }
  })
}
