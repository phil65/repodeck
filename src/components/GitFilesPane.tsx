import {
  CheckSquare,
  FileCode2,
  Folder,
  FolderOpen,
  Minus,
  Plus,
  RotateCcw,
  Search,
  Square,
  X,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import { cn, formatRelativeTime } from '../lib/utils'
import type { GitChangedFile, GitCommitDetail, GitFileStatusCode } from '../lib/git-types'

interface GitFilesPaneProps {
  mode: 'working' | 'commit'
  files: GitChangedFile[]
  commitDetail?: GitCommitDetail | null
  isLoading: boolean
  selectedFilePath: string | null
  busyAction?: boolean
  onSelectFile: (file: GitChangedFile) => void
  onStageFiles?: (paths: string[]) => void
  onUnstageFiles?: (paths: string[]) => void
  onDiscardFile?: (file: GitChangedFile) => void
}

function statusMeta(code: GitFileStatusCode): { label: string; badgeClass: string } {
  switch (code) {
    case 'M':
      return { label: 'Modified', badgeClass: 'text-amber-300 bg-amber-500/15' }
    case 'A':
      return { label: 'Added', badgeClass: 'text-emerald-300 bg-emerald-500/15' }
    case 'D':
      return { label: 'Deleted', badgeClass: 'text-rose-300 bg-rose-500/15' }
    case 'R':
      return { label: 'Renamed', badgeClass: 'text-sky-300 bg-sky-500/15' }
    case 'C':
      return { label: 'Copied', badgeClass: 'text-cyan-300 bg-cyan-500/15' }
    case 'U':
      return { label: 'Conflict', badgeClass: 'text-rose-200 bg-rose-500/30' }
    case '?':
      return { label: 'Untracked', badgeClass: 'text-sky-300 bg-sky-500/15' }
  }
}

function splitDirName(filePath: string): { name: string; dir: string } {
  const idx = filePath.lastIndexOf('/')
  if (idx < 0) return { name: filePath, dir: '' }
  return { name: filePath.slice(idx + 1), dir: filePath.slice(0, idx) }
}

export function GitFilesPane({
  mode,
  files,
  commitDetail,
  isLoading,
  selectedFilePath,
  busyAction = false,
  onSelectFile,
  onStageFiles,
  onUnstageFiles,
  onDiscardFile,
}: GitFilesPaneProps) {
  const [filter, setFilter] = useState('')
  const [selectedDir, setSelectedDir] = useState<string | null>(null)
  const [showTree, setShowTree] = useState(true)
  const [workingFilter, setWorkingFilter] = useState<'all' | 'staged' | 'unstaged'>('all')
  const [confirmDiscardPath, setConfirmDiscardPath] = useState<string | null>(null)

  // Compute unique top-level & nested directory prefixes for the tree filter
  const directories = useMemo(() => {
    const counts = new Map<string, number>()
    for (const f of files) {
      const { dir } = splitDirName(f.path)
      if (!dir) continue
      const parts = dir.split('/')
      let acc = ''
      for (const p of parts) {
        acc = acc ? `${acc}/${p}` : p
        counts.set(acc, (counts.get(acc) ?? 0) + 1)
      }
    }
    return [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0]))
  }, [files])

  const visibleFiles = useMemo(() => {
    const q = filter.trim().toLowerCase()
    return files.filter((f) => {
      if (mode === 'working') {
        if (workingFilter === 'staged' && !f.staged) return false
        if (workingFilter === 'unstaged' && !f.unstaged) return false
      }
      if (selectedDir) {
        if (!(f.path === selectedDir || f.path.startsWith(`${selectedDir}/`))) return false
      }
      if (q && !f.path.toLowerCase().includes(q)) return false
      return true
    })
  }, [files, filter, mode, selectedDir, workingFilter])

  const stagedCount = files.filter((f) => f.staged).length
  const unstagedCount = files.filter((f) => f.unstaged).length

  return (
    <div className="flex h-full min-h-0 flex-col bg-[#0e131e]">
      {/* Header */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-1.5 border-b border-white/8 bg-[#111622] px-2.5 py-1.5">
        <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-300">
          <FileCode2 className="h-3.5 w-3.5 text-amber-400" />
          <span>Files</span>
          <span className="font-mono text-[10px] font-normal text-slate-500">
            ({visibleFiles.length}
            {visibleFiles.length !== files.length ? `/${files.length}` : ''})
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          {mode === 'working' && files.length > 0 && (
            <>
              {unstagedCount > 0 && onStageFiles && (
                <button
                  type="button"
                  disabled={busyAction}
                  onClick={() => onStageFiles([])}
                  className="inline-flex items-center gap-0.5 rounded border border-emerald-500/35 bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-200 hover:bg-emerald-500/25 disabled:opacity-50"
                  title="Stage all changes (git add -A)"
                >
                  <Plus className="h-2.5 w-2.5" />
                  Stage all
                </button>
              )}
              {stagedCount > 0 && onUnstageFiles && (
                <button
                  type="button"
                  disabled={busyAction}
                  onClick={() => onUnstageFiles([])}
                  className="inline-flex items-center gap-0.5 rounded border border-white/10 bg-white/5 px-1.5 py-0.5 text-[10px] font-medium text-slate-300 hover:bg-white/10 disabled:opacity-50"
                  title="Unstage all files (git reset HEAD)"
                >
                  <Minus className="h-2.5 w-2.5" />
                  Unstage all
                </button>
              )}
            </>
          )}

          {directories.length > 0 && (
            <button
              type="button"
              onClick={() => setShowTree((v) => !v)}
              className={cn(
                'rounded border p-1 text-slate-400 transition',
                showTree
                  ? 'border-sky-500/35 bg-sky-500/15 text-sky-200'
                  : 'border-white/10 bg-[#0b0e14] hover:text-slate-200',
              )}
              title="Toggle directory tree filter"
            >
              <Folder className="h-3 w-3" />
            </button>
          )}

          <div className="relative">
            <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-slate-500" />
            <input
              type="text"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="File Filter"
              className="w-28 rounded border border-white/10 bg-[#0b0e14] py-0.5 pl-6 pr-5 text-[11px] text-slate-200 placeholder:text-slate-500 focus:border-sky-500/50 focus:outline-none sm:w-36"
            />
            {filter && (
              <button
                type="button"
                onClick={() => setFilter('')}
                className="absolute right-1.5 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-200"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Commit summary banner (when inspecting a commit) */}
      {mode === 'commit' && commitDetail && (
        <div className="shrink-0 border-b border-white/8 bg-[#0b0e14]/70 px-3 py-2 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="truncate font-semibold text-slate-100">{commitDetail.subject}</span>
            <span className="shrink-0 font-mono text-[10px] text-sky-300">
              {commitDetail.shortOid}
            </span>
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[10px] text-slate-400">
            <span>{commitDetail.authorName}</span>
            <span>·</span>
            <span title={new Date(commitDetail.committedAt).toLocaleString()}>
              {formatRelativeTime(commitDetail.committedAt)}
            </span>
          </div>
          {commitDetail.body && (
            <pre className="mt-1.5 max-h-20 overflow-y-auto whitespace-pre-wrap font-sans text-[11px] text-slate-400">
              {commitDetail.body}
            </pre>
          )}
        </div>
      )}

      {/* Working tree filter tabs */}
      {mode === 'working' && files.length > 0 && (
        <div className="flex shrink-0 items-center gap-1 border-b border-white/6 bg-[#0b0e14]/60 px-2.5 py-1 text-[10px]">
          {(
            [
              { id: 'all', label: `All (${files.length})` },
              { id: 'staged', label: `Staged (${stagedCount})` },
              { id: 'unstaged', label: `Unstaged (${unstagedCount})` },
            ] as const
          ).map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setWorkingFilter(t.id)}
              className={cn(
                'rounded px-1.5 py-0.5 font-medium transition',
                workingFilter === t.id
                  ? 'bg-sky-500/20 text-sky-200'
                  : 'text-slate-400 hover:text-slate-200',
              )}
            >
              {t.label}
            </button>
          ))}
        </div>
      )}

      {/* Main split: optional Directory tree + File table */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {showTree && directories.length > 0 && (
          <div className="w-[155px] shrink-0 overflow-y-auto border-r border-white/8 bg-[#0b0e14]/50 p-1.5 font-mono text-[11px]">
            <button
              type="button"
              onClick={() => setSelectedDir(null)}
              className={cn(
                'flex w-full items-center gap-1.5 rounded px-1.5 py-1 text-left transition',
                selectedDir === null
                  ? 'bg-sky-500/20 text-sky-200'
                  : 'text-slate-400 hover:bg-white/5 hover:text-slate-200',
              )}
            >
              <FolderOpen className="h-3 w-3 shrink-0 text-amber-400/80" />
              <span className="truncate">.</span>
              <span className="ml-auto text-[9.5px] text-slate-500">{files.length}</span>
            </button>
            {directories.map(([dir, count]) => {
              const depth = dir.split('/').length - 1
              const leaf = dir.split('/').pop() ?? dir
              const active = selectedDir === dir
              return (
                <button
                  key={dir}
                  type="button"
                  onClick={() => setSelectedDir(active ? null : dir)}
                  style={{ paddingLeft: `${8 + depth * 10}px` }}
                  className={cn(
                    'flex w-full items-center gap-1.5 rounded py-0.5 pr-1.5 text-left transition',
                    active
                      ? 'bg-sky-500/20 text-sky-200'
                      : 'text-slate-400 hover:bg-white/5 hover:text-slate-200',
                  )}
                  title={dir}
                >
                  <Folder className="h-3 w-3 shrink-0 text-slate-500" />
                  <span className="truncate">{leaf}</span>
                  <span className="ml-auto text-[9.5px] text-slate-600">{count}</span>
                </button>
              )
            })}
          </div>
        )}

        {/* File list */}
        <div className="min-h-0 flex-1 overflow-y-auto">
          {isLoading ? (
            <div className="py-10 text-center text-xs text-slate-500">Loading files...</div>
          ) : visibleFiles.length === 0 ? (
            <div className="py-10 text-center text-xs text-slate-500">
              {mode === 'working' && files.length === 0
                ? 'Working tree is clean.'
                : 'No matching files.'}
            </div>
          ) : (
            <div className="divide-y divide-white/[0.04]">
              {visibleFiles.map((file) => {
                const { name, dir } = splitDirName(file.path)
                const meta = statusMeta(file.status)
                const isSelected = selectedFilePath === file.path
                const isConfirmingDiscard = confirmDiscardPath === file.path

                return (
                  <div
                    key={file.path}
                    onClick={() => onSelectFile(file)}
                    className={cn(
                      'group flex cursor-pointer items-center gap-2 px-2.5 py-1.5 text-xs transition',
                      isSelected ? 'bg-sky-500/22 text-white' : 'hover:bg-white/[0.04]',
                    )}
                  >
                    {/* Stage / unstage checkbox in working mode */}
                    {mode === 'working' && onStageFiles && onUnstageFiles && (
                      <button
                        type="button"
                        disabled={busyAction}
                        onClick={(e) => {
                          e.stopPropagation()
                          if (file.staged && !file.unstaged) {
                            onUnstageFiles([file.path])
                          } else {
                            onStageFiles([file.path])
                          }
                        }}
                        title={
                          file.staged && !file.unstaged
                            ? 'Unstage file'
                            : file.staged && file.unstaged
                              ? 'Stage remaining unstaged changes'
                              : 'Stage file'
                        }
                        className={cn(
                          'shrink-0 rounded p-0.5 transition disabled:opacity-50',
                          file.staged && !file.unstaged
                            ? 'text-emerald-400 hover:bg-emerald-500/15'
                            : file.staged && file.unstaged
                              ? 'text-amber-300 hover:bg-amber-500/15'
                              : 'text-slate-500 hover:bg-white/10 hover:text-emerald-300',
                        )}
                      >
                        {file.staged ? (
                          <CheckSquare className="h-3.5 w-3.5" />
                        ) : (
                          <Square className="h-3.5 w-3.5" />
                        )}
                      </button>
                    )}

                    {/* Name & dir */}
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate font-mono text-[11.5px] font-medium text-slate-100">
                          {name}
                        </span>
                        <span
                          className={cn(
                            'shrink-0 rounded px-1 py-0 font-mono text-[9.5px] font-semibold',
                            meta.badgeClass,
                          )}
                        >
                          {meta.label}
                        </span>
                        {mode === 'working' && file.staged && file.unstaged && (
                          <span className="shrink-0 rounded bg-emerald-500/15 px-1 font-mono text-[9px] text-emerald-300">
                            partial
                          </span>
                        )}
                      </div>
                      {dir && (
                        <div className="truncate font-mono text-[10px] text-slate-500">{dir}</div>
                      )}
                    </div>

                    {/* Commit line stats */}
                    {mode === 'commit' &&
                      (file.additions !== null || file.deletions !== null) && (
                        <div className="flex shrink-0 items-center gap-1 font-mono text-[10px]">
                          {typeof file.additions === 'number' && file.additions > 0 && (
                            <span className="text-emerald-400">+{file.additions}</span>
                          )}
                          {typeof file.deletions === 'number' && file.deletions > 0 && (
                            <span className="text-rose-400">-{file.deletions}</span>
                          )}
                        </div>
                      )}

                    {/* Working tree hover actions: unstage (when partially staged) & discard */}
                    {mode === 'working' && (
                      <div
                        className="flex shrink-0 items-center gap-1"
                        onClick={(e) => e.stopPropagation()}
                      >
                        {file.staged && file.unstaged && onUnstageFiles && (
                          <button
                            type="button"
                            disabled={busyAction}
                            onClick={() => onUnstageFiles([file.path])}
                            className="rounded px-1 py-0.5 text-[10px] text-slate-400 hover:bg-white/10 hover:text-white"
                            title="Unstage staged hunks"
                          >
                            Unstage
                          </button>
                        )}
                        {file.unstaged && onDiscardFile && (
                          isConfirmingDiscard ? (
                            <div className="inline-flex items-center gap-1 rounded border border-rose-500/40 bg-rose-500/15 px-1.5 py-0.5 text-[10px]">
                              <button
                                type="button"
                                disabled={busyAction}
                                onClick={() => {
                                  setConfirmDiscardPath(null)
                                  onDiscardFile(file)
                                }}
                                className="font-semibold text-rose-200 hover:underline"
                              >
                                Confirm
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmDiscardPath(null)}
                                className="text-slate-400 hover:text-white"
                              >
                                ✕
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              disabled={busyAction}
                              onClick={() => setConfirmDiscardPath(file.path)}
                              className="rounded p-1 text-slate-500 opacity-0 transition hover:bg-rose-500/15 hover:text-rose-300 group-hover:opacity-100"
                              title={file.untracked ? 'Delete untracked file' : 'Discard unstaged changes'}
                            >
                              <RotateCcw className="h-3 w-3" />
                            </button>
                          )
                        )}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
