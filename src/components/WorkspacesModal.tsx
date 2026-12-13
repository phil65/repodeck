import { useMutation, useQueryClient } from '@tanstack/react-query'
import {
  CheckCircle2,
  FolderGit2,
  FolderPlus,
  Loader2,
  Trash2,
  X,
  XCircle,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import {
  addWorkspaceFolderFn,
  getDashboardSnapshot,
  removeWorkspaceFolderFn,
  toggleWorkspaceFolderFn,
} from '../functions/dashboard'
import { getOutdatedDepsSnapshot } from '../functions/deps'
import { getWatchersSnapshot } from '../functions/watchers'
import { cn } from '../lib/utils'
import type { WorkspaceFolderStatus } from '../lib/types'

interface WorkspacesModalProps {
  open: boolean
  folders: WorkspaceFolderStatus[]
  onClose: () => void
}

export function WorkspacesModal({ open, folders, onClose }: WorkspacesModalProps) {
  const queryClient = useQueryClient()
  const [label, setLabel] = useState('')
  const [folderPath, setFolderPath] = useState('')
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  const refreshAll = async () => {
    const [freshDash, freshWatchers, freshDeps] = await Promise.all([
      getDashboardSnapshot({ data: { force: true } }),
      getWatchersSnapshot({ data: { force: true } }),
      getOutdatedDepsSnapshot({ data: { force: true } }),
    ])
    queryClient.setQueryData(['dashboard-snapshot'], freshDash)
    queryClient.setQueryData(['watchers-snapshot'], freshWatchers)
    queryClient.setQueryData(['outdated-deps-snapshot'], freshDeps)
  }

  const addMutation = useMutation({
    mutationFn: addWorkspaceFolderFn,
    onSuccess: async () => {
      setLabel('')
      setFolderPath('')
      setError(null)
      await refreshAll()
    },
    onError: (err) => setError(err instanceof Error ? err.message : String(err)),
  })

  const toggleMutation = useMutation({
    mutationFn: toggleWorkspaceFolderFn,
    onSuccess: async () => {
      await refreshAll()
    },
  })

  const removeMutation = useMutation({
    mutationFn: removeWorkspaceFolderFn,
    onSuccess: async () => {
      await refreshAll()
    },
  })

  if (!open) return null

  const isBusy = addMutation.isPending || toggleMutation.isPending || removeMutation.isPending

  const handleAdd = (e: React.FormEvent) => {
    e.preventDefault()
    setError(null)
    if (!folderPath.trim()) {
      setError('Enter a directory path (e.g. ~/dev/work or /home/user/projects).')
      return
    }
    addMutation.mutate({
      data: {
        path: folderPath.trim(),
        label: label.trim() || undefined,
      },
    })
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-[2px]">
      <div className="fixed inset-0" onClick={onClose} />
      <div className="relative z-10 flex max-h-[85vh] w-full max-w-xl flex-col overflow-hidden rounded-2xl border border-white/10 bg-[#0e131e] shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-white/8 px-5 py-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-emerald-500/20 text-emerald-300 ring-1 ring-emerald-400/30">
              <FolderGit2 className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-sm font-bold text-white">Local Dev Folders</h2>
              <p className="text-[11px] text-slate-400">
                Scan multiple local directories for git checkouts, dependency graphs, lockfiles &amp;{' '}
                <code className="text-sky-300">.repodeck.toml</code>
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-white/10 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {/* Configured folders */}
          <div className="space-y-2">
            <h3 className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
              Configured Folders ({folders.length})
            </h3>
            {folders.length === 0 ? (
              <div className="rounded-xl border border-dashed border-white/10 bg-[#111622] px-4 py-5 text-center text-xs text-slate-400">
                No local dev folders configured — showing remote forge repos only. Add a folder
                below to scan local git checkouts.
              </div>
            ) : (
              folders.map((f) => (
                <div
                  key={f.id}
                  className={cn(
                    'flex items-center justify-between gap-3 rounded-xl border px-3.5 py-2.5',
                    f.enabled
                      ? 'border-white/10 bg-[#111622]'
                      : 'border-white/5 bg-[#0b0e14] opacity-60',
                  )}
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-xs font-semibold text-slate-100">{f.label}</span>
                      {f.exists ? (
                        <span className="inline-flex items-center gap-1 rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[10px] text-emerald-300">
                          <CheckCircle2 className="h-2.5 w-2.5" />
                          {f.gitRepoCount} repo{f.gitRepoCount === 1 ? '' : 's'}
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 rounded bg-rose-500/15 px-1.5 py-0.5 text-[10px] text-rose-300">
                          <XCircle className="h-2.5 w-2.5" />
                          not found
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 truncate font-mono text-[11px] text-slate-400">
                      {f.path}
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-2">
                    <label className="flex cursor-pointer items-center gap-1 text-[11px] text-slate-400">
                      <input
                        type="checkbox"
                        checked={f.enabled}
                        disabled={isBusy}
                        onChange={(e) =>
                          toggleMutation.mutate({
                            data: { id: f.id, enabled: e.target.checked },
                          })
                        }
                        className="accent-emerald-500"
                      />
                      Active
                    </label>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => removeMutation.mutate({ data: { id: f.id } })}
                      className="rounded p-1 text-slate-500 hover:bg-rose-500/15 hover:text-rose-300 disabled:opacity-40"
                      title="Remove folder"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>

          {/* Add folder form */}
          <form
            onSubmit={handleAdd}
            className="space-y-3 rounded-xl border border-white/8 bg-[#111622] p-4"
          >
            <div className="flex items-center gap-1.5 text-xs font-semibold text-white">
              <FolderPlus className="h-3.5 w-3.5 text-emerald-400" />
              Add Dev Folder
            </div>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
              <div>
                <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                  Label (optional)
                </label>
                <input
                  type="text"
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                  placeholder="work / private"
                  className="w-full rounded-lg border border-white/10 bg-[#0b0e14] px-2.5 py-1.5 text-xs text-slate-100 outline-none focus:border-emerald-500/50"
                />
              </div>
              <div className="sm:col-span-2">
                <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                  Directory Path
                </label>
                <input
                  type="text"
                  value={folderPath}
                  onChange={(e) => setFolderPath(e.target.value)}
                  placeholder="~/dev/work or /home/phil65/projects"
                  className="w-full rounded-lg border border-white/10 bg-[#0b0e14] px-2.5 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-emerald-500/50"
                />
              </div>
            </div>

            {error && (
              <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
                {error}
              </div>
            )}

            <div className="flex items-center justify-between gap-2">
              <span className="text-[10px] text-slate-500">
                Also configurable via <code className="text-slate-300">REPODECK_ROOTS</code> env
                var.
              </span>
              <button
                type="submit"
                disabled={isBusy}
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500/25 px-3.5 py-1.5 text-xs font-semibold text-emerald-100 ring-1 ring-emerald-400/40 hover:bg-emerald-500/35 disabled:opacity-50"
              >
                {isBusy ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <FolderPlus className="h-3.5 w-3.5" />
                )}
                Add Folder
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  )
}
