import { useMutation, useQueryClient } from '@tanstack/react-query'
import { EyeOff, Search, X } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { setReposHiddenFn } from '../functions/dashboard'
import type { DashboardSnapshot, RepoRecord } from '../lib/types'
import { cn, formatRelativeTime } from '../lib/utils'

/** Hides or shows repos and updates the loaded dashboard right away. */
export function useSetReposHidden() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (vars: { repoKeys: string[]; hidden: boolean }) => setReposHiddenFn({ data: vars }),
    onSuccess: (hiddenKeys) => {
      const hidden = new Set(hiddenKeys)
      queryClient.setQueryData<DashboardSnapshot>(
        ['dashboard-snapshot'],
        (snap) =>
          snap && { ...snap, repos: snap.repos.map((r) => ({ ...r, isHidden: hidden.has(r.key) })) },
      )
      queryClient.invalidateQueries({ queryKey: ['work-queue'] })
    },
  })
}

export function HiddenReposModal({
  open,
  repos,
  onClose,
}: {
  open: boolean
  repos: RepoRecord[]
  onClose: () => void
}) {
  const [query, setQuery] = useState('')
  const setHidden = useSetReposHidden()

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  // Longest without a push first: those are the ones to hide.
  const listed = useMemo(() => {
    const q = query.trim().toLowerCase()
    return repos
      .filter((r) => !r.isArchived || r.isHidden)
      .filter((r) => !q || `${r.key} ${r.description ?? ''}`.toLowerCase().includes(q))
      .sort((a, b) => (a.pushedAt ?? '').localeCompare(b.pushedAt ?? ''))
  }, [repos, query])

  if (!open) return null

  const hiddenCount = repos.filter((r) => r.isHidden).length
  const setAll = (hidden: boolean) =>
    setHidden.mutate({
      repoKeys: listed.filter((r) => r.isHidden !== hidden).map((r) => r.key),
      hidden,
    })

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-[2px]">
      <div className="fixed inset-0" onClick={onClose} />
      <div className="relative z-10 flex max-h-[85vh] w-full max-w-xl flex-col overflow-hidden rounded-2xl border border-white/10 bg-[#0e131e] shadow-2xl">
        <div className="flex items-center justify-between border-b border-white/8 px-5 py-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-slate-500/20 text-slate-300 ring-1 ring-slate-400/30">
              <EyeOff className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-sm font-bold text-white">Hidden Repos ({hiddenCount})</h2>
              <p className="text-[11px] text-slate-400">
                Left out of every view and the MCP tools. Nothing changes on the forge.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="rounded-lg p-1.5 text-slate-400 hover:bg-white/10 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex items-center gap-2 border-b border-white/8 px-5 py-3 text-[11px]">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filter by name or description..."
              className="w-full rounded-lg border border-white/10 bg-[#0b0e14] py-1.5 pl-8 pr-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-sky-500/50 focus:outline-none"
            />
          </div>
          {/* Only for a filtered list, so one click can't hide everything. */}
          {query.trim() && listed.length > 0 && (
            <>
              <button
                type="button"
                disabled={setHidden.isPending}
                onClick={() => setAll(true)}
                className="rounded-lg border border-white/10 bg-white/5 px-2 py-1.5 font-medium text-slate-200 hover:bg-white/10 disabled:opacity-50"
              >
                Hide these {listed.length}
              </button>
              <button
                type="button"
                disabled={setHidden.isPending}
                onClick={() => setAll(false)}
                className="rounded-lg border border-white/10 bg-white/5 px-2 py-1.5 font-medium text-slate-200 hover:bg-white/10 disabled:opacity-50"
              >
                Show these
              </button>
            </>
          )}
        </div>

        {setHidden.error && (
          <p className="px-5 pt-3 text-xs text-rose-300">{setHidden.error.message}</p>
        )}

        <div className="flex-1 divide-y divide-white/6 overflow-y-auto px-5 py-1">
          {listed.map((r) => (
            <label
              key={r.key}
              className="flex cursor-pointer items-center gap-3 py-1.5 text-xs hover:bg-white/[0.03]"
            >
              <input
                type="checkbox"
                checked={r.isHidden}
                disabled={setHidden.isPending}
                onChange={(e) =>
                  setHidden.mutate({ repoKeys: [r.key], hidden: e.target.checked })
                }
                className="accent-sky-500"
              />
              <span className={cn('min-w-0 flex-1 truncate', r.isHidden && 'opacity-50')}>
                <span className="font-mono text-slate-200">{r.fullName}</span>
                {r.description && <span className="ml-2 text-slate-500">{r.description}</span>}
              </span>
              <span className="shrink-0 font-mono text-[10px] text-slate-500">
                {r.pushedAt ? formatRelativeTime(r.pushedAt) : 'never pushed'}
              </span>
            </label>
          ))}
          {listed.length === 0 && (
            <p className="py-8 text-center text-xs text-slate-500">No repos match.</p>
          )}
        </div>
      </div>
    </div>
  )
}
