/**
 * Reads the files of a Blood project: `package.blood`, `workspace.blood` and `package.lock`. They hold
 * one value in Blood's literal syntax (`Package { name: "app" deps: [Dep { … }] }`); fields are
 * separated by commas or line breaks.
 */

export interface BloodRecord {
  /** The type or variant name: `Package`, `Dep`, `Git` for `.Git { … }` */
  type: string
  fields: Record<string, BloodValue>
}

export type BloodValue = string | number | boolean | BloodRecord | BloodValue[]

export type BloodSource =
  | { kind: 'blood' }
  | { kind: 'workspace' }
  | { kind: 'git'; url: string; path?: string; branch?: string; tag?: string; rev?: string }

export interface BloodDep {
  name: string
  source: BloodSource
  isTest: boolean
}

export interface BloodPackage {
  name: string
  version: string | null
  toolchain: string | null
  deps: BloodDep[]
}

export interface BloodWorkspace {
  members: string[]
  toolchain: string | null
}

export interface BloodLockedDep {
  name: string
  url: string
  commit: string
  path: string | null
}

const TOKEN_RE = /\s+|\/\/[^\n]*|"(?:[^"\\\n]|\\.)*"|\.?[A-Za-z_][A-Za-z0-9_]*|-?\d[\d_]*(?:\.\d+)?|[{}[\]:,]/y

function tokenize(text: string): string[] {
  const tokens: string[] = []
  TOKEN_RE.lastIndex = 0
  while (TOKEN_RE.lastIndex < text.length) {
    const at = TOKEN_RE.lastIndex
    const token = TOKEN_RE.exec(text)?.[0]
    if (!token) throw new Error(`Unexpected "${text[at]}" in line ${text.slice(0, at).split('\n').length}`)
    if (!/^(\s|\/\/)/.test(token)) tokens.push(token)
  }
  return tokens
}

export function parseBlood(text: string): BloodRecord {
  const tokens = tokenize(text)
  let pos = 0
  const next = (): string => {
    const token = tokens[pos++]
    if (token === undefined) throw new Error('Unexpected end of file')
    return token
  }
  const expect = (wanted: string) => {
    const token = next()
    if (token !== wanted) throw new Error(`Expected "${wanted}", got "${token}"`)
  }
  const fieldsOf = (): Record<string, BloodValue> => {
    const fields: Record<string, BloodValue> = {}
    if (tokens[pos] !== '{') return fields
    pos++
    while (tokens[pos] !== '}') {
      const name = next()
      expect(':')
      fields[name] = value()
      if (tokens[pos] === ',') pos++
    }
    pos++
    return fields
  }
  const value = (): BloodValue => {
    const token = next()
    if (token.startsWith('"')) return JSON.parse(token) as string
    if (token === '[') {
      const items: BloodValue[] = []
      while (tokens[pos] !== ']') {
        items.push(value())
        if (tokens[pos] === ',') pos++
      }
      pos++
      return items
    }
    if (token === 'true' || token === 'false') return token === 'true'
    if (/^-?\d/.test(token)) return Number(token.replaceAll('_', ''))
    if (/^\.?[A-Za-z_]/.test(token)) return { type: token.replace(/^\./, ''), fields: fieldsOf() }
    throw new Error(`Unexpected "${token}"`)
  }
  const result = value()
  if (typeof result !== 'object' || Array.isArray(result)) throw new Error('Expected a record')
  if (pos < tokens.length) throw new Error(`Unexpected "${tokens[pos]}" after the end`)
  return result
}

function parseAs(text: string, type: string): BloodRecord {
  const record = parseBlood(text)
  if (record.type !== type) throw new Error(`Expected ${type}, got ${record.type}`)
  return record
}

const str = (value: BloodValue | undefined): string | null => (typeof value === 'string' ? value : null)
const list = (value: BloodValue | undefined): BloodValue[] => (Array.isArray(value) ? value : [])
const records = (value: BloodValue | undefined): BloodRecord[] =>
  list(value).filter((v): v is BloodRecord => typeof v === 'object' && !Array.isArray(v))

function readSource(value: BloodValue | undefined): BloodSource {
  if (typeof value !== 'object' || Array.isArray(value)) return { kind: 'workspace' }
  if (value.type === 'Blood') return { kind: 'blood' }
  const url = str(value.fields.url)
  if (value.type !== 'Git' || !url) return { kind: 'workspace' }
  const source: BloodSource = { kind: 'git', url }
  for (const key of ['path', 'branch', 'tag', 'rev'] as const) {
    const text = str(value.fields[key])
    if (text) source[key] = text
  }
  return source
}

export function parseBloodPackage(text: string): BloodPackage {
  const { fields } = parseAs(text, 'Package')
  const deps = (field: string, isTest: boolean): BloodDep[] =>
    records(fields[field]).flatMap((dep) => {
      const name = str(dep.fields.name)
      return name ? [{ name, source: readSource(dep.fields.source), isTest }] : []
    })
  return {
    name: str(fields.name) ?? '',
    version: str(fields.version),
    toolchain: str(fields.toolchain),
    deps: [...deps('deps', false), ...deps('test_deps', true)],
  }
}

export function parseBloodWorkspace(text: string): BloodWorkspace {
  const { fields } = parseAs(text, 'Workspace')
  return {
    members: list(fields.members).filter((m): m is string => typeof m === 'string'),
    toolchain: str(fields.toolchain),
  }
}

export function parseBloodLock(text: string): BloodLockedDep[] {
  return records(parseAs(text, 'Lock').fields.deps).flatMap(({ fields }) => {
    const [name, url, commit] = [str(fields.name), str(fields.url), str(fields.commit)]
    return name && url && commit ? [{ name, url, commit, path: str(fields.path) }] : []
  })
}

/** Git URLs of the same repository are equal after this. */
export function normalizeGitUrl(url: string): string {
  return url
    .trim()
    .replace(/^git@([^:]+):/, 'https://$1/')
    .replace(/^ssh:\/\/(?:[^@/]+@)?/, 'https://')
    .replace(/\/+$/, '')
    .replace(/\.git$/, '')
    .toLowerCase()
}
