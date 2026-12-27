import { AlignJustify, Columns2, FileDiff, Minus, Plus, RotateCcw, WrapText } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import {
  buildSplitRows,
  detectHighlightLanguage,
  highlightCodeLine,
  renderHighlightedWithWordDiff,
} from '../lib/diff-highlight'
import { hunkConfirmSignature } from '../lib/git-workbench'
import { cn } from '../lib/utils'
import type { GitChangedFile, GitDiffHunk, GitFileDiff } from '../lib/git-types'

interface GitDiffPaneProps {
  mode: 'working' | 'commit'
  file: GitChangedFile | null
  diff: GitFileDiff | undefined
  isLoading: boolean
  showingStaged: boolean
  ignoreWhitespace: boolean
  busyAction?: boolean
  onToggleStagedView: (staged: boolean) => void
  onToggleIgnoreWhitespace: () => void
  onHunkAction?: (hunk: GitDiffHunk, action: 'stage' | 'unstage' | 'discard') => void
}

export function GitDiffPane({
  mode,
  file,
  diff,
  isLoading,
  showingStaged,
  ignoreWhitespace,
  busyAction = false,
  onToggleStagedView,
  onToggleIgnoreWhitespace,
  onHunkAction,
}: GitDiffPaneProps) {
  const [viewMode, setViewMode] = useState<'split' | 'unified'>('split')
  const [wordWrap, setWordWrap] = useState(false)
  const [confirmDiscardHunkKey, setConfirmDiscardHunkKey] = useState<string | null>(null)

  useEffect(() => {
    setConfirmDiscardHunkKey(null)
  }, [file?.path, showingStaged])

  useEffect(() => {
    if (!confirmDiscardHunkKey || !file || !diff) return
    const stillExists = diff.hunks.some(
      (h) => hunkConfirmSignature(file.path, showingStaged, h) === confirmDiscardHunkKey,
    )
    if (!stillExists) setConfirmDiscardHunkKey(null)
  }, [confirmDiscardHunkKey, diff, file, showingStaged])

  const lang = useMemo(() => (file ? detectHighlightLanguage(file.path) : 'plaintext'), [file])

  const canStageHunks =
    mode === 'working' &&
    Boolean(file) &&
    !diff?.isUntracked &&
    !diff?.isBinary &&
    !ignoreWhitespace &&
    Boolean(onHunkAction)

  return (
    <div className="flex h-full min-h-0 flex-col bg-[#0b0e14]">
      {/* Diff toolbar */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-white/8 bg-[#111622] px-3 py-1.5 text-xs">
        <div className="flex min-w-0 items-center gap-2">
          <FileDiff className="h-3.5 w-3.5 shrink-0 text-sky-400" />
          {file ? (
            <>
              <span className="truncate font-mono text-[11.5px] font-semibold text-slate-100">{file.path}</span>
              {diff && !diff.isBinary && (
                <span className="flex shrink-0 items-center gap-1.5 font-mono text-[10.5px]">
                  <span className="text-emerald-400">+{diff.additions}</span>
                  <span className="text-rose-400">-{diff.deletions}</span>
                </span>
              )}
              {mode === 'working' && file.staged && file.unstaged && (
                <div className="inline-flex rounded border border-white/10 bg-[#0b0e14] p-0.5 text-[10px]">
                  <button
                    type="button"
                    onClick={() => onToggleStagedView(false)}
                    className={cn(
                      'rounded px-1.5 py-0.5 font-medium transition',
                      !showingStaged ? 'bg-amber-500/20 text-amber-200' : 'text-slate-400 hover:text-slate-200',
                    )}
                  >
                    Unstaged
                  </button>
                  <button
                    type="button"
                    onClick={() => onToggleStagedView(true)}
                    className={cn(
                      'rounded px-1.5 py-0.5 font-medium transition',
                      showingStaged ? 'bg-emerald-500/20 text-emerald-200' : 'text-slate-400 hover:text-slate-200',
                    )}
                  >
                    Staged
                  </button>
                </div>
              )}
              {mode === 'working' && file.staged && !file.unstaged && (
                <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[10px] text-emerald-300">
                  Staged (Index)
                </span>
              )}
            </>
          ) : (
            <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">Changes</span>
          )}
        </div>

        <div className="flex items-center gap-1.5 text-[11px]">
          <div className="inline-flex rounded border border-white/10 bg-[#0b0e14] p-0.5">
            <button
              type="button"
              onClick={() => setViewMode('split')}
              className={cn(
                'inline-flex items-center gap-1 rounded px-2 py-0.5 text-[10.5px] font-medium transition',
                viewMode === 'split' ? 'bg-sky-500/20 text-sky-200' : 'text-slate-400 hover:text-slate-200',
              )}
            >
              <Columns2 className="h-3 w-3" />
              Side by Side
            </button>
            <button
              type="button"
              onClick={() => setViewMode('unified')}
              className={cn(
                'inline-flex items-center gap-1 rounded px-2 py-0.5 text-[10.5px] font-medium transition',
                viewMode === 'unified' ? 'bg-sky-500/20 text-sky-200' : 'text-slate-400 hover:text-slate-200',
              )}
            >
              <AlignJustify className="h-3 w-3" />
              Unified
            </button>
          </div>

          <button
            type="button"
            onClick={() => setWordWrap((v) => !v)}
            className={cn(
              'inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[10.5px] font-medium transition',
              wordWrap
                ? 'border-sky-500/40 bg-sky-500/15 text-sky-200'
                : 'border-white/10 bg-[#0b0e14] text-slate-400 hover:text-slate-200',
            )}
            title="Toggle word wrap"
          >
            <WrapText className="h-3 w-3" />
            Wrap
          </button>

          <button
            type="button"
            onClick={onToggleIgnoreWhitespace}
            className={cn(
              'rounded border px-2 py-0.5 text-[10.5px] font-medium transition',
              ignoreWhitespace
                ? 'border-amber-500/40 bg-amber-500/15 text-amber-200'
                : 'border-white/10 bg-[#0b0e14] text-slate-400 hover:text-slate-200',
            )}
            title="Ignore whitespace changes (-w); disables hunk staging while active"
          >
            Ignore WS
          </button>
        </div>
      </div>

      {/* Diff body */}
      <div className="git-diff-code min-h-0 flex-1 overflow-auto font-mono text-[12px] leading-[19px]">
        {!file ? (
          <div className="flex h-full items-center justify-center font-sans text-xs text-slate-500">
            Select a file in the Files pane to inspect its diff.
          </div>
        ) : isLoading ? (
          <div className="flex h-full items-center justify-center font-sans text-xs text-slate-500">
            Loading diff for {file.path}...
          </div>
        ) : !diff ? (
          <div className="flex h-full items-center justify-center font-sans text-xs text-slate-500">
            No diff data available.
          </div>
        ) : diff.isBinary ? (
          <div className="flex h-full items-center justify-center font-sans text-xs text-slate-400">
            Binary file changed ({file.path})
          </div>
        ) : diff.hunks.length === 0 ? (
          <div className="flex h-full items-center justify-center font-sans text-xs text-slate-500">
            No textual differences{ignoreWhitespace ? ' (whitespace ignored)' : ''}.
          </div>
        ) : (
          <div className="min-w-full pb-4">
            {diff.truncated && (
              <div className="border-b border-amber-500/25 bg-amber-500/10 px-3 py-1 font-sans text-[11px] text-amber-200">
                Diff output was truncated for performance.
              </div>
            )}

            {diff.hunks.map((hunk) => {
              const splitRows = viewMode === 'split' ? buildSplitRows(hunk.lines) : []
              const hunkSig = hunkConfirmSignature(file.path, showingStaged, hunk)
              const isConfirmingDiscard = confirmDiscardHunkKey === hunkSig

              return (
                <div key={hunk.index} className="border-b border-white/8">
                  {/* Hunk header bar */}
                  <div className="sticky top-0 z-10 flex items-center justify-between gap-2 border-y border-white/8 bg-[#121927] px-3 py-1 text-[11px] text-sky-300/85">
                    <span className="truncate">{hunk.header}</span>
                    {canStageHunks && (
                      <div className="flex shrink-0 items-center gap-1.5 font-sans">
                        {showingStaged ? (
                          <button
                            type="button"
                            disabled={busyAction}
                            onClick={() => {
                              setConfirmDiscardHunkKey(null)
                              onHunkAction!(hunk, 'unstage')
                            }}
                            className="inline-flex items-center gap-1 rounded border border-white/15 bg-white/6 px-2 py-0.5 text-[10px] font-medium text-slate-200 hover:bg-white/12 disabled:opacity-50"
                          >
                            <Minus className="h-2.5 w-2.5" />
                            Unstage Hunk
                          </button>
                        ) : (
                          <>
                            <button
                              type="button"
                              disabled={busyAction}
                              onClick={() => {
                                setConfirmDiscardHunkKey(null)
                                onHunkAction!(hunk, 'stage')
                              }}
                              className="inline-flex items-center gap-1 rounded border border-emerald-500/35 bg-emerald-500/15 px-2 py-0.5 text-[10px] font-medium text-emerald-200 hover:bg-emerald-500/25 disabled:opacity-50"
                            >
                              <Plus className="h-2.5 w-2.5" />
                              Stage Hunk
                            </button>
                            {isConfirmingDiscard ? (
                              <div className="inline-flex items-center gap-1 rounded border border-rose-500/40 bg-rose-500/15 px-1.5 py-0.5 text-[10px]">
                                <button
                                  type="button"
                                  disabled={busyAction}
                                  onClick={() => {
                                    setConfirmDiscardHunkKey(null)
                                    onHunkAction!(hunk, 'discard')
                                  }}
                                  className="font-semibold text-rose-200 hover:underline"
                                >
                                  Discard?
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setConfirmDiscardHunkKey(null)}
                                  className="text-slate-400 hover:text-white"
                                >
                                  ✕
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                disabled={busyAction}
                                onClick={() => setConfirmDiscardHunkKey(hunkSig)}
                                className="inline-flex items-center gap-1 rounded border border-rose-500/25 bg-rose-500/10 px-1.5 py-0.5 text-[10px] font-medium text-rose-300 hover:bg-rose-500/20 disabled:opacity-50"
                                title="Discard this hunk from working tree"
                              >
                                <RotateCcw className="h-2.5 w-2.5" />
                                Discard
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Side-by-side table */}
                  {viewMode === 'split' ? (
                    <table className="w-full table-fixed border-collapse">
                      <colgroup>
                        <col className="w-[46px]" />
                        <col className="w-[calc(50%-46px)]" />
                        <col className="w-[46px]" />
                        <col className="w-[calc(50%-46px)]" />
                      </colgroup>
                      <tbody>
                        {splitRows.map((row, rIdx) => {
                          const leftBg =
                            row.left?.kind === 'del'
                              ? 'bg-rose-500/[0.13]'
                              : row.left === null
                                ? 'git-diff-filler bg-white/[0.015]'
                                : ''
                          const rightBg =
                            row.right?.kind === 'add'
                              ? 'bg-emerald-500/[0.13]'
                              : row.right === null
                                ? 'git-diff-filler bg-white/[0.015]'
                                : ''

                          const leftHtml = row.left
                            ? renderHighlightedWithWordDiff(
                                row.left.content,
                                lang,
                                row.leftSpans,
                                'rounded-sm bg-rose-500/40 text-inherit',
                              )
                            : ''
                          const rightHtml = row.right
                            ? renderHighlightedWithWordDiff(
                                row.right.content,
                                lang,
                                row.rightSpans,
                                'rounded-sm bg-emerald-500/40 text-inherit',
                              )
                            : ''

                          return (
                            <tr key={rIdx} className="hover:bg-white/[0.02]">
                              <td
                                className={cn(
                                  'select-none border-r border-white/6 px-2 text-right text-[10.5px] text-slate-600 align-top',
                                  leftBg,
                                )}
                              >
                                {row.left?.oldLine ?? ''}
                              </td>
                              <td
                                className={cn(
                                  'border-r border-white/10 px-2.5 align-top text-slate-200',
                                  wordWrap
                                    ? 'whitespace-pre-wrap break-all'
                                    : 'whitespace-pre overflow-x-hidden text-ellipsis',
                                  leftBg,
                                )}
                                dangerouslySetInnerHTML={{ __html: leftHtml || '&nbsp;' }}
                              />
                              <td
                                className={cn(
                                  'select-none border-r border-white/6 px-2 text-right text-[10.5px] text-slate-600 align-top',
                                  rightBg,
                                )}
                              >
                                {row.right?.newLine ?? ''}
                              </td>
                              <td
                                className={cn(
                                  'px-2.5 align-top text-slate-200',
                                  wordWrap
                                    ? 'whitespace-pre-wrap break-all'
                                    : 'whitespace-pre overflow-x-hidden text-ellipsis',
                                  rightBg,
                                )}
                                dangerouslySetInnerHTML={{ __html: rightHtml || '&nbsp;' }}
                              />
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  ) : (
                    /* Unified table */
                    <table className="w-full border-collapse">
                      <colgroup>
                        <col className="w-[46px]" />
                        <col className="w-[46px]" />
                        <col className="w-[20px]" />
                        <col />
                      </colgroup>
                      <tbody>
                        {hunk.lines.map((line, lIdx) => {
                          const rowBg =
                            line.kind === 'add'
                              ? 'bg-emerald-500/[0.13]'
                              : line.kind === 'del'
                                ? 'bg-rose-500/[0.13]'
                                : line.kind === 'meta'
                                  ? 'bg-white/[0.03] text-slate-500'
                                  : ''
                          const sign = line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' '
                          const html = highlightCodeLine(line.content, lang)
                          return (
                            <tr key={lIdx} className={cn('hover:bg-white/[0.02]', rowBg)}>
                              <td className="select-none border-r border-white/6 px-2 text-right text-[10.5px] text-slate-600 align-top">
                                {line.oldLine ?? ''}
                              </td>
                              <td className="select-none border-r border-white/6 px-2 text-right text-[10.5px] text-slate-600 align-top">
                                {line.newLine ?? ''}
                              </td>
                              <td
                                className={cn(
                                  'select-none text-center align-top font-bold',
                                  line.kind === 'add'
                                    ? 'text-emerald-400'
                                    : line.kind === 'del'
                                      ? 'text-rose-400'
                                      : 'text-slate-600',
                                )}
                              >
                                {sign}
                              </td>
                              <td
                                className={cn(
                                  'px-2 align-top text-slate-200',
                                  wordWrap ? 'whitespace-pre-wrap break-all' : 'whitespace-pre',
                                )}
                                dangerouslySetInnerHTML={{ __html: html || '&nbsp;' }}
                              />
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
