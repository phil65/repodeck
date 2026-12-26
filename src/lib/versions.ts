import semver from 'semver'

export type VersionEcosystem = 'pypi' | 'crates' | 'npm' | 'blood'

// ── PEP 440 parser & comparator ──────────────────────────────────────────────

export interface Pep440Version {
  epoch: number
  release: number[]
  pre: { tag: 'a' | 'b' | 'rc'; num: number } | null
  post: number | null
  dev: number | null
  isPre: boolean
}

const PEP440_RE =
  /^v?(?:(\d+)!)?(\d+(?:\.\d+)*)(?:[-_.]?(a|alpha|b|beta|c|rc|pre|preview)[-_.]?(\d*))?(?:(?:-(\d+))|(?:[-_.]?(post|rev|r)[-_.]?(\d*)))?(?:[-_.]?(dev)[-_.]?(\d*))?(?:\+.*)?$/i

function normalizePreTag(raw: string): 'a' | 'b' | 'rc' {
  const l = raw.toLowerCase()
  if (l === 'a' || l === 'alpha') return 'a'
  if (l === 'b' || l === 'beta') return 'b'
  return 'rc'
}

export function parsePep440(raw: string): Pep440Version | null {
  const s = raw.trim()
  const m = s.match(PEP440_RE)
  if (!m) return null
  const epoch = m[1] ? Number.parseInt(m[1], 10) : 0
  const release = m[2]!.split('.').map((p) => Number.parseInt(p, 10))
  if (release.some((n) => Number.isNaN(n))) return null

  const pre = m[3] ? { tag: normalizePreTag(m[3]), num: m[4] ? Number.parseInt(m[4], 10) : 0 } : null
  const post =
    m[5] !== undefined ? Number.parseInt(m[5], 10) : m[6] !== undefined ? (m[7] ? Number.parseInt(m[7], 10) : 0) : null
  const dev = m[8] !== undefined ? (m[9] ? Number.parseInt(m[9], 10) : 0) : null

  return {
    epoch,
    release,
    pre,
    post,
    dev,
    isPre: Boolean(pre || dev !== null),
  }
}

function cmpNumArrays(a: number[], b: number[]): number {
  const len = Math.max(a.length, b.length)
  for (let i = 0; i < len; i++) {
    const da = a[i] ?? 0
    const db = b[i] ?? 0
    if (da !== db) return da - db
  }
  return 0
}

const PRE_RANK: Record<'a' | 'b' | 'rc', number> = { a: 0, b: 1, rc: 2 }

/**
 * Total PEP 440 ordering:
 *   final.dev < pre.dev < pre < pre.post.dev < pre.post < final < post.dev < post
 */
export function comparePep440(a: Pep440Version, b: Pep440Version): number {
  if (a.epoch !== b.epoch) return a.epoch - b.epoch
  const rel = cmpNumArrays(a.release, b.release)
  if (rel !== 0) return rel

  // Determine phase tuple following PEP 440 canonical key
  const key = (v: Pep440Version): [number, number, number, number, number] => {
    if (!v.pre && v.post === null && v.dev !== null) {
      // Pure dev of final release: X.Y.devN comes BEFORE X.Ya0
      return [-2, 0, 0, 0, v.dev]
    }
    if (v.pre) {
      const preRank = PRE_RANK[v.pre.tag]
      const postRank = v.post !== null ? v.post : -1
      const devRank = v.dev !== null ? v.dev : Number.POSITIVE_INFINITY
      return [-1, preRank, v.pre.num, postRank, devRank]
    }
    if (v.post !== null) {
      const devRank = v.dev !== null ? v.dev : Number.POSITIVE_INFINITY
      return [1, 0, 0, v.post, devRank]
    }
    return [0, 0, 0, 0, Number.POSITIVE_INFINITY]
  }

  const ka = key(a)
  const kb = key(b)
  for (let i = 0; i < ka.length; i++) {
    if (ka[i] !== kb[i]) return ka[i]! < kb[i]! ? -1 : 1
  }
  return 0
}

export function compareVersions(a: string, b: string, ecosystem?: VersionEcosystem): number {
  if (ecosystem === 'npm' || ecosystem === 'crates' || ecosystem === 'blood') {
    const sa = semver.valid(semver.coerce(a))
    const sb = semver.valid(semver.coerce(b))
    const exactA = semver.valid(a.trim().replace(/^v/i, ''))
    const exactB = semver.valid(b.trim().replace(/^v/i, ''))
    if (exactA && exactB) return semver.compare(exactA, exactB)
    if (sa && sb) return semver.compare(sa, sb)
  }

  const pa = parsePep440(a)
  const pb = parsePep440(b)
  if (pa && pb) return comparePep440(pa, pb)

  const exactA = semver.valid(a.trim().replace(/^v/i, ''))
  const exactB = semver.valid(b.trim().replace(/^v/i, ''))
  if (exactA && exactB) return semver.compare(exactA, exactB)

  return a.localeCompare(b)
}

/**
 * How two versions are ordered (below 0: `a` is older), or null when that can't be told: one of them
 * is no version, they are builds of the same version (`1.35.0+k3s1`), or pre-releases of the same
 * version whose names have no order (`19.3.0-canary-ab12`).
 */
export function versionOrder(a: string, b: string, ecosystem?: VersionEcosystem): number | null {
  if (!getReleaseTuple(a) || !getReleaseTuple(b)) return null
  const sa = semver.parse(a.trim().replace(/^v/i, ''))
  const sb = semver.parse(b.trim().replace(/^v/i, ''))
  if (sa && sb && sa.compareMain(sb) === 0) {
    const at = [...sa.prerelease, ...sb.prerelease].findIndex((_, i) => sa.prerelease[i] !== sb.prerelease[i])
    if (at === -1 && sa.build.length > 0 && sb.build.length > 0 && sa.build.join('.') !== sb.build.join('.'))
      return null
    if (at !== -1 && [sa.prerelease[at], sb.prerelease[at]].some((id) => typeof id === 'string')) {
      // `rc9` and `rc10` are numbered for PEP 440 only, for semver they are text
      if (sa.prerelease.length > 0 && sb.prerelease.length > 0) {
        const [pa, pb] = [parsePep440(a), parsePep440(b)]
        return pa?.isPre && pb?.isPre ? comparePep440(pa, pb) : null
      }
    }
  }
  return compareVersions(a, b, ecosystem)
}

export function getReleaseTuple(raw: string): { nums: number[]; isPre: boolean } | null {
  const pep = parsePep440(raw)
  if (pep) return { nums: pep.release, isPre: pep.isPre }
  const sv = semver.parse(raw.trim().replace(/^v/i, ''))
  if (sv) return { nums: [sv.major, sv.minor, sv.patch], isPre: sv.prerelease.length > 0 }
  return null
}

// ── PEP 440 specifier matching ───────────────────────────────────────────────

function matchesWildcardPrefix(version: Pep440Version, prefix: number[]): boolean {
  for (let i = 0; i < prefix.length; i++) {
    if ((version.release[i] ?? 0) !== prefix[i]) return false
  }
  return true
}

function satisfiesPep440Clause(version: Pep440Version, rawClause: string): boolean {
  const clause = rawClause.trim()
  if (!clause || clause === '*') return true

  const m = clause.match(/^(===|==|!=|~=|<=|>=|<|>)\s*(.+)$/)
  if (!m) return true // unparseable clause -> don't false-positive cap
  const op = m[1]!
  const targetRaw = m[2]!.trim()

  // Wildcard equality / inequality: ==1.* or !=1.2.*
  if ((op === '==' || op === '!=') && targetRaw.endsWith('.*')) {
    const prefixStr = targetRaw.slice(0, -2)
    const prefix = prefixStr.split('.').map((p) => Number.parseInt(p, 10))
    if (prefix.some((n) => Number.isNaN(n))) return true
    const matched = matchesWildcardPrefix(version, prefix)
    return op === '==' ? matched : !matched
  }

  const target = parsePep440(targetRaw)
  if (!target) return true

  if (op === '~=') {
    // PEP 440 compatible release: ~= X.Y -> >= X.Y, == X.*; ~= X.Y.Z -> >= X.Y.Z, == X.Y.*
    if (comparePep440(version, target) < 0) return false
    const prefix = target.release.length > 1 ? target.release.slice(0, -1) : target.release
    return matchesWildcardPrefix(version, prefix)
  }

  const cmp = comparePep440(version, target)
  switch (op) {
    case '===':
    case '==':
      return cmp === 0
    case '!=':
      return cmp !== 0
    case '>=':
      return cmp >= 0
    case '<=':
      return cmp <= 0
    case '>':
      return cmp > 0
    case '<':
      return cmp < 0
    default:
      return true
  }
}

export function satisfiesPep440Spec(versionStr: string, spec: string): boolean {
  const s = spec.trim()
  if (!s || s === '*') return true
  const ver = parsePep440(versionStr)
  if (!ver) return true
  const clauses = s
    .split(',')
    .map((c) => c.trim())
    .filter(Boolean)
  return clauses.every((clause) => satisfiesPep440Clause(ver, clause))
}

// ── Cargo & npm semver range matching ────────────────────────────────────────

/**
 * Converts a Cargo version requirement (e.g. `0.22`, `>=0.22, <0.24`, `=1.2.3`)
 * into a node-semver range string.
 */
export function cargoSpecToSemverRange(spec: string): string {
  const s = spec.trim()
  if (!s || s === '*') return '*'
  const clauses = s
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      // Bare version in Cargo (e.g. "0.22" or "1.2.3") is a caret requirement
      if (/^[0-9]/.test(part)) {
        return `^${part}`
      }
      return part
    })
  return clauses.join(' ')
}

export function satisfiesVersionSpec(ecosystem: VersionEcosystem, versionStr: string, spec: string): boolean {
  const s = spec.trim()
  if (!s || s === '*' || s === 'latest') return true

  if (ecosystem === 'pypi') {
    return satisfiesPep440Spec(versionStr, s)
  }

  const cleanVer = semver.valid(versionStr.trim().replace(/^v/i, '')) ?? semver.valid(semver.coerce(versionStr))
  if (!cleanVer) return true

  if (ecosystem === 'crates') {
    const range = cargoSpecToSemverRange(s)
    const validRange = semver.validRange(range)
    if (!validRange) return true
    return semver.satisfies(cleanVer, validRange, { includePrerelease: true })
  }

  // npm / bun
  // Strip workspace: / npm: prefixes cleanly
  if (s.startsWith('workspace:') || s.startsWith('catalog:') || s.startsWith('file:') || s.startsWith('git')) {
    return true
  }
  const validRange = semver.validRange(s)
  if (!validRange) return true
  return semver.satisfies(cleanVer, validRange, { includePrerelease: false })
}
