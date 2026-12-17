import hljs from 'highlight.js/lib/core'
import bash from 'highlight.js/lib/languages/bash'
import c from 'highlight.js/lib/languages/c'
import cpp from 'highlight.js/lib/languages/cpp'
import css from 'highlight.js/lib/languages/css'
import diffLang from 'highlight.js/lib/languages/diff'
import dockerfile from 'highlight.js/lib/languages/dockerfile'
import go from 'highlight.js/lib/languages/go'
import ini from 'highlight.js/lib/languages/ini'
import javascript from 'highlight.js/lib/languages/javascript'
import json from 'highlight.js/lib/languages/json'
import markdown from 'highlight.js/lib/languages/markdown'
import plaintext from 'highlight.js/lib/languages/plaintext'
import python from 'highlight.js/lib/languages/python'
import rust from 'highlight.js/lib/languages/rust'
import sql from 'highlight.js/lib/languages/sql'
import typescript from 'highlight.js/lib/languages/typescript'
import xml from 'highlight.js/lib/languages/xml'
import yaml from 'highlight.js/lib/languages/yaml'
import type { GitDiffLine } from './git-types'

hljs.registerLanguage('typescript', typescript)
hljs.registerLanguage('javascript', javascript)
hljs.registerLanguage('python', python)
hljs.registerLanguage('rust', rust)
hljs.registerLanguage('json', json)
hljs.registerLanguage('yaml', yaml)
hljs.registerLanguage('ini', ini)
hljs.registerLanguage('bash', bash)
hljs.registerLanguage('css', css)
hljs.registerLanguage('xml', xml)
hljs.registerLanguage('markdown', markdown)
hljs.registerLanguage('sql', sql)
hljs.registerLanguage('dockerfile', dockerfile)
hljs.registerLanguage('c', c)
hljs.registerLanguage('cpp', cpp)
hljs.registerLanguage('go', go)
hljs.registerLanguage('diff', diffLang)
hljs.registerLanguage('plaintext', plaintext)

const EXT_TO_LANG: Record<string, string> = {
  ts: 'typescript',
  tsx: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  py: 'python',
  pyi: 'python',
  rs: 'rust',
  json: 'json',
  jsonc: 'json',
  yml: 'yaml',
  yaml: 'yaml',
  toml: 'ini',
  ini: 'ini',
  cfg: 'ini',
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  css: 'css',
  scss: 'css',
  html: 'xml',
  htm: 'xml',
  xml: 'xml',
  svg: 'xml',
  md: 'markdown',
  mdx: 'markdown',
  sql: 'sql',
  c: 'c',
  h: 'c',
  cc: 'cpp',
  cpp: 'cpp',
  hpp: 'cpp',
  go: 'go',
  diff: 'diff',
  patch: 'diff',
}

export function detectHighlightLanguage(filePath: string): string {
  const base = filePath.split('/').pop()?.toLowerCase() ?? ''
  if (base === 'dockerfile' || base.startsWith('dockerfile.')) return 'dockerfile'
  if (base === 'makefile') return 'bash'
  const dot = base.lastIndexOf('.')
  if (dot >= 0) {
    const ext = base.slice(dot + 1)
    if (EXT_TO_LANG[ext]) return EXT_TO_LANG[ext]
  }
  return 'plaintext'
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

export function highlightCodeLine(line: string, lang: string): string {
  if (!line) return ''
  if (lang === 'plaintext' || line.length > 1500) {
    return escapeHtml(line)
  }
  try {
    return hljs.highlight(line, { language: lang, ignoreIllegals: true }).value
  } catch {
    return escapeHtml(line)
  }
}

/** Highlights a fenced code block for `acp-web/ui`'s `createMarkdownView` (`null` -> plain text). */
export function highlightCodeBlock(code: string, language: string): string | null {
  const key = language.trim().toLowerCase()
  const resolved = EXT_TO_LANG[key] ?? key
  if (!resolved || resolved === 'plaintext' || code.length > 50_000) return null
  if (!hljs.getLanguage(resolved)) return null
  try {
    return hljs.highlight(code, { language: resolved, ignoreIllegals: true }).value
  } catch {
    return null
  }
}

export interface WordDiffSpan {
  text: string
  changed: boolean
}

function tokenizeWords(line: string): string[] {
  return line.match(/[A-Za-z0-9_]+|\s+|[^\sA-Za-z0-9_]+/g) ?? []
}

/**
 * Fast word-level diff for a paired (oldLine, newLine).
 * Falls back to full-line unchanged spans if lines are very long.
 */
export function computeWordDiff(
  oldText: string,
  newText: string,
): { oldSpans: WordDiffSpan[]; newSpans: WordDiffSpan[] } | null {
  if (oldText === newText) return null
  if (oldText.length > 600 || newText.length > 600) return null

  const a = tokenizeWords(oldText)
  const b = tokenizeWords(newText)
  if (a.length === 0 || b.length === 0 || a.length * b.length > 25_000) return null

  // Common prefix & suffix trimming for speed
  let prefix = 0
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
    prefix++
  }
  let suffix = 0
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++
  }

  const midA = a.slice(prefix, a.length - suffix)
  const midB = b.slice(prefix, b.length - suffix)
  const m = midA.length
  const n = midB.length

  // Standard DP LCS on middle tokens
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0))
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (midA[i] === midB[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1
      } else {
        dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1]
      }
    }
  }

  const oldSpans: WordDiffSpan[] = []
  const newSpans: WordDiffSpan[] = []

  const pushSpan = (arr: WordDiffSpan[], text: string, changed: boolean) => {
    if (!text) return
    const prev = arr[arr.length - 1]
    if (prev && prev.changed === changed) {
      prev.text += text
    } else {
      arr.push({ text, changed })
    }
  }

  if (prefix > 0) {
    const pText = a.slice(0, prefix).join('')
    pushSpan(oldSpans, pText, false)
    pushSpan(newSpans, pText, false)
  }

  let i = 0
  let j = 0
  while (i < m && j < n) {
    if (midA[i] === midB[j]) {
      pushSpan(oldSpans, midA[i], false)
      pushSpan(newSpans, midB[j], false)
      i++
      j++
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      pushSpan(oldSpans, midA[i], true)
      i++
    } else {
      pushSpan(newSpans, midB[j], true)
      j++
    }
  }
  while (i < m) {
    pushSpan(oldSpans, midA[i++], true)
  }
  while (j < n) {
    pushSpan(newSpans, midB[j++], true)
  }

  if (suffix > 0) {
    const sText = a.slice(a.length - suffix).join('')
    pushSpan(oldSpans, sText, false)
    pushSpan(newSpans, sText, false)
  }

  return { oldSpans, newSpans }
}

/**
 * Renders syntax-highlighted HTML with word-level change spans wrapped in `<mark>`.
 */
export function renderHighlightedWithWordDiff(
  line: string,
  lang: string,
  spans: WordDiffSpan[] | null,
  markClass: string,
): string {
  if (!spans || spans.every((s) => !s.changed)) {
    return highlightCodeLine(line, lang)
  }
  // Highlight each span cleanly (preserves colors while keeping exact word highlights)
  return spans
    .map((s) => {
      const html = highlightCodeLine(s.text, lang)
      return s.changed ? `<mark class="${markClass}">${html}</mark>` : html
    })
    .join('')
}

export interface SplitDiffRow {
  left: GitDiffLine | null
  right: GitDiffLine | null
  leftSpans: WordDiffSpan[] | null
  rightSpans: WordDiffSpan[] | null
}

/**
 * Aligns hunk lines into Side-by-Side rows, pairing consecutive del + add blocks
 * and computing inline word-level diffs for paired lines.
 */
export function buildSplitRows(lines: GitDiffLine[]): SplitDiffRow[] {
  const rows: SplitDiffRow[] = []
  let i = 0
  while (i < lines.length) {
    const cur = lines[i]
    if (cur.kind === 'context') {
      rows.push({ left: cur, right: cur, leftSpans: null, rightSpans: null })
      i++
      continue
    }
    if (cur.kind === 'meta') {
      rows.push({ left: cur, right: null, leftSpans: null, rightSpans: null })
      i++
      continue
    }

    // Collect contiguous del/add block
    const dels: GitDiffLine[] = []
    const adds: GitDiffLine[] = []
    while (i < lines.length && (lines[i].kind === 'del' || lines[i].kind === 'add')) {
      if (lines[i].kind === 'del') dels.push(lines[i])
      else adds.push(lines[i])
      i++
    }

    const len = Math.max(dels.length, adds.length)
    for (let k = 0; k < len; k++) {
      const left = dels[k] ?? null
      const right = adds[k] ?? null
      const wd = left && right ? computeWordDiff(left.content, right.content) : null
      rows.push({
        left,
        right,
        leftSpans: wd?.oldSpans ?? null,
        rightSpans: wd?.newSpans ?? null,
      })
    }
  }
  return rows
}
