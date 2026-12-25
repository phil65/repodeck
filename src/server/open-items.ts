import { isMine } from '../lib/authors'
import { hasForgeData } from '../lib/forge-data'
import type { CiState, ForgeAccountStatus, RepoRecord } from '../lib/types'

export type OpenItemKind = 'issue' | 'pr'

export interface OpenItem {
  kind: OpenItemKind
  repo: string
  number: number
  title: string
  author: string
  updatedAt: string
  url: string
  /** Issues only: the snapshot has no PR labels */
  labels?: string[]
  isDraft?: boolean
  isBot?: boolean
  reviewDecision?: string | null
  ciState?: CiState
}

export interface OpenItemFilter {
  kind: OpenItemKind | 'all'
  label?: string
  /** A login, or "me" / "others": the owners of `accounts` or everybody else */
  author?: string
  accounts?: ForgeAccountStatus[]
  /** Every word has to be in the title, in any order */
  query?: string
}

export interface OpenItemList {
  items: OpenItem[]
  /** Repos with more open items than the snapshot holds: the filters only saw the listed ones */
  incomplete: Array<{ repo: string; kind: OpenItemKind; listed: number; open: number }>
  /** Repos no forge account answered for: not known to have no open items */
  unchecked: string[]
}

/** The open issues and PRs of the dashboard snapshot's repos in one list, newest first. */
export function listOpenItems(repos: RepoRecord[], filter: OpenItemFilter): OpenItemList {
  const wantIssues = filter.kind !== 'pr'
  const label = filter.label?.toLowerCase()
  // PRs have no labels here, so a label leaves them all out.
  const wantPrs = filter.kind !== 'issue' && !label
  const author = filter.author?.toLowerCase()
  const byAuthor = (r: RepoRecord, item: { author: string }) => {
    if (!author) return true
    if (author === 'me' || author === 'others') return isMine(filter.accounts ?? [], r, item) === (author === 'me')
    return item.author.toLowerCase() === author
  }
  const words = filter.query?.toLowerCase().split(/\s+/).filter(Boolean) ?? []

  const items: OpenItem[] = []
  const incomplete: OpenItemList['incomplete'] = []
  const unchecked: string[] = []

  for (const r of repos) {
    if (!hasForgeData(r)) {
      unchecked.push(r.key)
      continue
    }
    if (wantIssues) {
      for (const i of r.openIssues) {
        if (!byAuthor(r, i)) continue
        items.push({
          kind: 'issue',
          repo: r.key,
          number: i.number,
          title: i.title,
          author: i.author,
          updatedAt: i.updatedAt,
          url: i.url,
          labels: i.labels.map((l) => l.name),
        })
      }
      if (r.openIssues.length < r.openIssueCount) {
        incomplete.push({ repo: r.key, kind: 'issue', listed: r.openIssues.length, open: r.openIssueCount })
      }
    }
    if (wantPrs) {
      for (const p of r.openPrs) {
        if (!byAuthor(r, p)) continue
        items.push({
          kind: 'pr',
          repo: r.key,
          number: p.number,
          title: p.title,
          author: p.author,
          updatedAt: p.updatedAt,
          url: p.url,
          isDraft: p.isDraft,
          isBot: p.isBot,
          reviewDecision: p.reviewDecision,
          ciState: p.ciState,
        })
      }
      if (r.openPrs.length < r.openPrCount) {
        incomplete.push({ repo: r.key, kind: 'pr', listed: r.openPrs.length, open: r.openPrCount })
      }
    }
  }

  const matched = items.filter((i) => {
    if (label && !i.labels?.some((l) => l.toLowerCase() === label)) return false
    const title = i.title.toLowerCase()
    return words.every((w) => title.includes(w))
  })
  matched.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))

  return { items: matched, incomplete, unchecked }
}

/**
 * Finds a repo by its key, or by its GitHub or folder name when that names one repo.
 * A local repo wins over a remote-only one; throws when the name fits several.
 */
export function findRepo(repos: RepoRecord[], query: string): RepoRecord | undefined {
  const q = query.toLowerCase()
  // A repo renamed on the forge has its new name in `fullName`, and the key of its checkout
  const exact =
    repos.find((r) => r.key.toLowerCase() === q) ?? repos.find((r) => q.includes('/') && r.fullName.toLowerCase() === q)
  if (exact || q.includes('/')) return exact

  const named = repos.filter((r) => r.name.toLowerCase() === q || r.local?.folderName.toLowerCase() === q)
  const local = named.filter((r) => r.local)
  const matches = local.length > 0 ? local : named
  if (matches.length > 1) {
    throw new Error(`Repo "${query}" is ambiguous, use one of: ${matches.map((r) => r.key).join(', ')}`)
  }
  return matches[0]
}
