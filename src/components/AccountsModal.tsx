import { useMutation, useQueryClient } from '@tanstack/react-query'
import {
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  Plus,
  Server,
  Trash2,
  X,
} from 'lucide-react'
import { useState } from 'react'
import {
  addForgeAccount,
  getDashboardSnapshot,
  removeForgeAccount,
  toggleForgeAccount,
} from '../functions/dashboard'
import { cn } from '../lib/utils'
import { ForgeBadge } from './StatusBadges'
import type { ForgeAccountStatus, ForgeKind } from '../lib/types'

interface AccountsModalProps {
  open: boolean
  accounts: ForgeAccountStatus[]
  onClose: () => void
}

export function AccountsModal({ open, accounts, onClose }: AccountsModalProps) {
  const queryClient = useQueryClient()
  const [url, setUrl] = useState('')
  const [label, setLabel] = useState('')
  const [forge, setForge] = useState<ForgeKind | ''>('')
  const [baseUrl, setBaseUrl] = useState('')
  const [tokenEnv, setTokenEnv] = useState('')
  const [formError, setFormError] = useState<string | null>(null)

  const refreshAll = async () => {
    const fresh = await getDashboardSnapshot({ data: { force: true } })
    queryClient.setQueryData(['dashboard-snapshot'], fresh)
  }

  const addMutation = useMutation({
    mutationFn: () =>
      addForgeAccount({
        data: {
          url: url.trim(),
          label: label.trim() || undefined,
          forge: forge || undefined,
          baseUrl: baseUrl.trim() || undefined,
          tokenEnv: tokenEnv.trim() || undefined,
        },
      }),
    onSuccess: async () => {
      setUrl('')
      setLabel('')
      setForge('')
      setBaseUrl('')
      setTokenEnv('')
      setFormError(null)
      await refreshAll()
    },
    onError: (err) => {
      setFormError(err instanceof Error ? err.message : String(err))
    },
  })

  const toggleMutation = useMutation({
    mutationFn: (vars: { id: string; enabled: boolean }) =>
      toggleForgeAccount({ data: vars }),
    onSuccess: refreshAll,
  })

  const removeMutation = useMutation({
    mutationFn: (id: string) => removeForgeAccount({ data: { id } }),
    onSuccess: refreshAll,
  })

  if (!open) return null

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-[2px]">
      <div className="w-full max-w-[640px] overflow-hidden rounded-2xl border border-white/10 bg-[#0e131e] shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-white/8 px-5 py-4">
          <div className="flex items-center gap-2.5">
            <Server className="h-4 w-4 text-sky-400" />
            <div>
              <h2 className="text-sm font-bold text-white">Forge Providers & Accounts</h2>
              <p className="text-[11px] text-slate-400">
                Powered by <code className="text-sky-300">githarbor-rs</code> — GitHub, GitLab, Codeberg / Gitea / Forgejo, Gitly, GitCafe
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

        {/* Account list */}
        <div className="max-h-[300px] divide-y divide-white/6 overflow-y-auto px-5 py-2">
          {accounts.map((acct) => (
            <div key={acct.id} className="flex items-center justify-between gap-3 py-2.5 text-xs">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <ForgeBadge forge={acct.forge} host={acct.host} compact={false} />
                  <span className={cn('font-semibold', acct.enabled ? 'text-slate-100' : 'text-slate-500')}>
                    {acct.label}
                  </span>
                  <a
                    href={acct.url}
                    target="_blank"
                    rel="noreferrer"
                    className="text-slate-500 hover:text-sky-300"
                  >
                    <ExternalLink className="h-3 w-3" />
                  </a>
                  {acct.enabled && !acct.error && (
                    <span className="inline-flex items-center gap-1 font-mono text-[10px] text-emerald-400">
                      <CheckCircle2 className="h-3 w-3" />
                      {acct.repoCount} repos
                    </span>
                  )}
                </div>
                <div className="mt-0.5 flex flex-wrap items-center gap-2 font-mono text-[10px] text-slate-500">
                  <span>{acct.url}</span>
                  {acct.tokenEnv && <span>env: ${acct.tokenEnv}</span>}
                </div>
                {acct.error && (
                  <p className="mt-1 flex items-center gap-1 text-[11px] text-amber-300">
                    <AlertTriangle className="h-3 w-3 shrink-0" />
                    <span className="truncate">{acct.error}</span>
                  </p>
                )}
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={toggleMutation.isPending}
                  onClick={() => toggleMutation.mutate({ id: acct.id, enabled: !acct.enabled })}
                  className={cn(
                    'rounded-md border px-2 py-1 text-[10px] font-medium transition',
                    acct.enabled
                      ? 'border-emerald-500/35 bg-emerald-500/15 text-emerald-300'
                      : 'border-white/10 bg-white/5 text-slate-400',
                  )}
                >
                  {acct.enabled ? 'Enabled' : 'Paused'}
                </button>
                {accounts.length > 1 && (
                  <button
                    type="button"
                    disabled={removeMutation.isPending}
                    onClick={() => removeMutation.mutate(acct.id)}
                    className="rounded-md p-1 text-slate-500 hover:bg-rose-500/15 hover:text-rose-300"
                    title="Remove account"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>

        {/* Add account form */}
        <form
          onSubmit={(e) => {
            e.preventDefault()
            if (!url.trim()) return
            addMutation.mutate()
          }}
          className="space-y-3 border-t border-white/8 bg-[#111622] px-5 py-4 text-xs"
        >
          <div className="font-semibold text-slate-200">Add Provider / Account</div>

          <div className="grid gap-2.5 sm:grid-cols-2">
            <div className="sm:col-span-2">
              <label className="mb-1 block text-[10px] uppercase tracking-wider text-slate-400">
                Owner / Org / Group URL *
              </label>
              <input
                type="url"
                required
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="https://codeberg.org/phil65  or  https://gitlab.com/my-group"
                className="w-full rounded-lg border border-white/10 bg-[#0b0e14] px-3 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:border-sky-500/50 focus:outline-none"
              />
            </div>

            <div>
              <label className="mb-1 block text-[10px] uppercase tracking-wider text-slate-400">
                Display Label (optional)
              </label>
              <input
                type="text"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder="e.g. Codeberg (@phil65)"
                className="w-full rounded-lg border border-white/10 bg-[#0b0e14] px-3 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:border-sky-500/50 focus:outline-none"
              />
            </div>

            <div>
              <label className="mb-1 block text-[10px] uppercase tracking-wider text-slate-400">
                Forge Override (self-hosted)
              </label>
              <select
                value={forge}
                onChange={(e) => setForge(e.target.value as ForgeKind | '')}
                className="w-full rounded-lg border border-white/10 bg-[#0b0e14] px-3 py-1.5 text-xs text-slate-100 focus:border-sky-500/50 focus:outline-none"
              >
                <option value="">Auto-detect from URL</option>
                <option value="github">GitHub / GHE</option>
                <option value="gitlab">GitLab</option>
                <option value="gitea">Gitea / Forgejo / Codeberg</option>
                <option value="gitly">Gitly</option>
                <option value="gitcafe">GitCafe</option>
              </select>
            </div>

            <div>
              <label className="mb-1 block text-[10px] uppercase tracking-wider text-slate-400">
                Token Env Var Name (optional)
              </label>
              <input
                type="text"
                value={tokenEnv}
                onChange={(e) => setTokenEnv(e.target.value.toUpperCase())}
                placeholder="e.g. CODEBERG_TOKEN (auto uses gh/glab/tea)"
                className="w-full rounded-lg border border-white/10 bg-[#0b0e14] px-3 py-1.5 font-mono text-xs text-slate-100 placeholder:text-slate-500 focus:border-sky-500/50 focus:outline-none"
              />
            </div>

            <div>
              <label className="mb-1 block text-[10px] uppercase tracking-wider text-slate-400">
                API Base URL (optional)
              </label>
              <input
                type="url"
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                placeholder="https://git.example.com/api/v1"
                className="w-full rounded-lg border border-white/10 bg-[#0b0e14] px-3 py-1.5 font-mono text-xs text-slate-100 placeholder:text-slate-500 focus:border-sky-500/50 focus:outline-none"
              />
            </div>
          </div>

          {formError && <p className="text-[11px] text-rose-300">{formError}</p>}

          <div className="flex items-center justify-between pt-1">
            <span className="text-[10px] text-slate-500">
              Tokens are never written to disk; githarbor-rs discovers CLI creds (gh/glab/tea) & host-scoped env vars.
            </span>
            <button
              type="submit"
              disabled={addMutation.isPending || !url.trim()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/20 px-3 py-1.5 text-xs font-medium text-sky-200 hover:bg-sky-500/30 disabled:opacity-50"
            >
              <Plus className="h-3.5 w-3.5" />
              {addMutation.isPending ? 'Adding & syncing...' : 'Add account'}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
