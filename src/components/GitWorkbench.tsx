import { useInfiniteQuery, useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Archive,
  ArrowDownToLine,
  ArrowUpFromLine,
  CheckCircle2,
  FolderGit2,
  GitBranch,
  GitCommitHorizontal,
  GitPullRequest,
  Info,
  Keyboard,
  Loader2,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Tag,
  Terminal,
  Trash2,
  X,
  XCircle,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  applyGitHunkFn,
  applyGitStashFn,
  checkoutGitBranchFn,
  commitGitChangesFn,
  createGitStashFn,
  deleteGitBranchFn,
  discardGitFileFn,
  draftGitCommitMessageFn,
  getGitBranchesFn,
  getGitCommitDetailFn,
  getGitFileDiffFn,
  getGitRepoStateFn,
  getGitStashDetailFn,
  getGitStashFileDiffFn,
  getGitStashesFn,
  runGitRemoteOpFn,
  stageGitFilesFn,
  unstageGitFilesFn,
} from '../functions/git'
import { GIT_COMMITS_PAGE_SIZE, gitActionErrorResult, gitActionKey, mergeGitRepoStatePages } from '../lib/git-workbench'
import { needsLocalCheck } from '../lib/local-git'
import { cn, formatRelativeTime } from '../lib/utils'
import { GitCommitGraph } from './GitCommitGraph'
import { GitDiffPane } from './GitDiffPane'
import { GitFilesPane } from './GitFilesPane'
import { UpstreamGoneBadge } from './StatusBadges'
import type { GitActionResult, GitChangedFile, GitDiffHunk } from '../lib/git-types'
import type { RepoRecord } from '../lib/types'

interface GitWorkbenchProps {
  localRepos: RepoRecord[]
  selectedRepoKey: string | undefined
  onSelectRepoKey: (repoKey: string) => void
  onOpenRepoInspector: (repoKey: string) => void
}

export function GitWorkbench({ localRepos, selectedRepoKey, onSelectRepoKey, onOpenRepoInspector }: GitWorkbenchProps) {
  // Sort repos: alphabetical (matching SmartGit sidebar), with optional dirty-only filter
  const sortedRepos = useMemo(() => localRepos.slice().sort((a, b) => a.key.localeCompare(b.key)), [localRepos])

  const activeRepoKey = useMemo(() => {
    if (selectedRepoKey && sortedRepos.some((r) => r.key === selectedRepoKey)) {
      return selectedRepoKey
    }
    return sortedRepos[0]?.key ?? null
  }, [selectedRepoKey, sortedRepos])

  // Sidebar state
  const [sidebarOpen, setSidebarOpen] = useState(true)
  const [repoFilter, setRepoFilter] = useState('')
  const [dirtyOnly, setDirtyOnly] = useState(false)

  // Cross-repo view preferences & session log
  const [allBranches, setAllBranches] = useState(true)
  const [ignoreWhitespace, setIgnoreWhitespace] = useState(false)
  const [outputOpen, setOutputOpen] = useState(false)
  const [shortcutsOpen, setShortcutsOpen] = useState(false)
  const [outputLog, setOutputLog] = useState<Array<GitActionResult & { repoKey: string }>>([])

  // Resizable split ratios
  const [topHeightPct, setTopHeightPct] = useState(47)
  const [graphWidthPct, setGraphWidthPct] = useState(58)

  const recordOutput = useCallback((repoKey: string, res: GitActionResult) => {
    setOutputLog((prev) => [{ ...res, repoKey }, ...prev].slice(0, 40))
    if (!res.ok) {
      setOutputOpen(true)
    }
  }, [])

  const activeRepoRecord = useMemo(
    () => sortedRepos.find((r) => r.key === activeRepoKey) ?? null,
    [sortedRepos, activeRepoKey],
  )

  const hasMultipleOwners = useMemo(
    () => new Set(sortedRepos.map((r) => r.owner.toLowerCase())).size > 1,
    [sortedRepos],
  )

  // Filtered sidebar repo list
  const filteredSidebarRepos = useMemo(() => {
    const q = repoFilter.trim().toLowerCase()
    return sortedRepos.filter((r) => {
      if (dirtyOnly && !needsLocalCheck(r.local)) return false
      if (
        q &&
        !r.key.toLowerCase().includes(q) &&
        !r.name.toLowerCase().includes(q) &&
        !(r.local?.folderName ?? '').toLowerCase().includes(q) &&
        !(r.local?.branch ?? '').toLowerCase().includes(q)
      ) {
        return false
      }
      return true
    })
  }, [sortedRepos, repoFilter, dirtyOnly])

  if (sortedRepos.length === 0) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-6 text-center text-sm text-slate-400">
        No local git repositories found in your configured dev folders. Click the{' '}
        <strong className="mx-1 text-slate-200">folders</strong> button in the top bar to add a dev directory.
      </div>
    )
  }

  return (
    <div className="relative flex min-h-0 w-full flex-1 overflow-hidden bg-[#0b0e14]">
      {/* Left Sidebar: Repositories */}
      {sidebarOpen && (
        <aside className="flex w-[228px] shrink-0 flex-col border-r border-white/10 bg-[#0e131e]">
          <div className="flex shrink-0 items-center justify-between gap-1 border-b border-white/8 bg-[#111622] px-2.5 py-1.5">
            <span className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-300">
              <FolderGit2 className="h-3.5 w-3.5 text-emerald-400" />
              Repositories
              <span className="font-mono text-[10px] font-normal text-slate-500">({filteredSidebarRepos.length})</span>
            </span>
            <button
              type="button"
              onClick={() => setSidebarOpen(false)}
              className="rounded p-0.5 text-slate-500 hover:bg-white/10 hover:text-slate-200"
              title="Collapse repositories sidebar"
            >
              <PanelLeftClose className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="flex shrink-0 items-center gap-1 border-b border-white/6 bg-[#0b0e14]/70 px-2 py-1.5">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-slate-500" />
              <input
                type="text"
                value={repoFilter}
                onChange={(e) => setRepoFilter(e.target.value)}
                placeholder="Filter repos..."
                className="w-full rounded border border-white/10 bg-[#0e131e] py-0.5 pl-6 pr-5 text-[11px] text-slate-200 placeholder:text-slate-500 focus:border-sky-500/50 focus:outline-none"
              />
              {repoFilter && (
                <button
                  type="button"
                  onClick={() => setRepoFilter('')}
                  className="absolute right-1.5 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-200"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>
            <button
              type="button"
              onClick={() => setDirtyOnly((v) => !v)}
              className={cn(
                'shrink-0 rounded border px-1.5 py-0.5 font-mono text-[10px] font-medium transition',
                dirtyOnly
                  ? 'border-amber-500/40 bg-amber-500/20 text-amber-200'
                  : 'border-white/10 bg-[#0e131e] text-slate-400 hover:text-slate-200',
              )}
              title="Show only repos with uncommitted changes"
            >
              *
            </button>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto py-1 font-mono text-[11.5px]">
            {filteredSidebarRepos.map((repo) => {
              const active = repo.key === activeRepoKey
              const loc = repo.local
              const dirty = loc?.dirtyCount ?? 0
              const ahead = loc?.ahead ?? 0
              const behind = loc?.behind ?? 0
              return (
                <button
                  key={repo.key}
                  type="button"
                  onClick={() => onSelectRepoKey(repo.key)}
                  className={cn(
                    'flex w-full items-center gap-1.5 px-2.5 py-1 text-left transition',
                    active ? 'bg-sky-500/22 text-white' : 'text-slate-300 hover:bg-white/[0.04]',
                  )}
                >
                  <span
                    className={cn(
                      'h-1.5 w-1.5 shrink-0 rounded-full',
                      loc?.statusError ? 'bg-rose-400' : dirty > 0 ? 'bg-amber-400' : 'bg-emerald-500/50',
                    )}
                    title={loc?.statusError && `git status failed: ${loc.statusError}`}
                  />
                  <span className="truncate font-medium" title={repo.key}>
                    {hasMultipleOwners && <span className="font-normal text-slate-500">{repo.owner}/</span>}
                    {repo.name}
                    {dirty > 0 && <span className="text-amber-300">*</span>}
                  </span>
                  <span className="truncate text-[10px] text-slate-500">({loc?.branch ?? '?'})</span>
                  {(ahead > 0 || behind > 0) && (
                    <span className="ml-auto flex shrink-0 items-center gap-0.5 text-[9.5px]">
                      {ahead > 0 && <span className="text-emerald-400">↑{ahead}</span>}
                      {behind > 0 && <span className="text-rose-400">↓{behind}</span>}
                    </span>
                  )}
                </button>
              )
            })}
          </div>
        </aside>
      )}

      {/* Right Workspace Column — keyed by repoKey so all per-repo drafts, drawers, armed confirms, and mutation closures are isolated */}
      {activeRepoKey && (
        <GitRepoWorkbench
          key={activeRepoKey}
          repoKey={activeRepoKey}
          repoRecord={activeRepoRecord}
          sidebarOpen={sidebarOpen}
          onOpenSidebar={() => setSidebarOpen(true)}
          onOpenRepoInspector={onOpenRepoInspector}
          allBranches={allBranches}
          onToggleAllBranches={() => setAllBranches((v) => !v)}
          ignoreWhitespace={ignoreWhitespace}
          onToggleIgnoreWhitespace={() => setIgnoreWhitespace((v) => !v)}
          topHeightPct={topHeightPct}
          onChangeTopHeightPct={setTopHeightPct}
          graphWidthPct={graphWidthPct}
          onChangeGraphWidthPct={setGraphWidthPct}
          outputLog={outputLog}
          outputOpen={outputOpen}
          onToggleOutput={() => setOutputOpen((v) => !v)}
          onCloseOutput={() => setOutputOpen(false)}
          onClearOutput={() => setOutputLog([])}
          onRecordOutput={recordOutput}
          shortcutsOpen={shortcutsOpen}
          onToggleShortcuts={() => setShortcutsOpen((v) => !v)}
          onCloseShortcuts={() => setShortcutsOpen(false)}
        />
      )}
    </div>
  )
}

interface GitRepoWorkbenchProps {
  repoKey: string
  repoRecord: RepoRecord | null
  sidebarOpen: boolean
  onOpenSidebar: () => void
  onOpenRepoInspector: (repoKey: string) => void
  allBranches: boolean
  onToggleAllBranches: () => void
  ignoreWhitespace: boolean
  onToggleIgnoreWhitespace: () => void
  topHeightPct: number
  onChangeTopHeightPct: (pct: number) => void
  graphWidthPct: number
  onChangeGraphWidthPct: (pct: number) => void
  outputLog: Array<GitActionResult & { repoKey: string }>
  outputOpen: boolean
  onToggleOutput: () => void
  onCloseOutput: () => void
  onClearOutput: () => void
  onRecordOutput: (repoKey: string, res: GitActionResult) => void
  shortcutsOpen: boolean
  onToggleShortcuts: () => void
  onCloseShortcuts: () => void
}

function GitRepoWorkbench({
  repoKey,
  repoRecord,
  sidebarOpen,
  onOpenSidebar,
  onOpenRepoInspector,
  allBranches,
  onToggleAllBranches,
  ignoreWhitespace,
  onToggleIgnoreWhitespace,
  topHeightPct,
  onChangeTopHeightPct,
  graphWidthPct,
  onChangeGraphWidthPct,
  outputLog,
  outputOpen,
  onToggleOutput,
  onCloseOutput,
  onClearOutput,
  onRecordOutput,
  shortcutsOpen,
  onToggleShortcuts,
  onCloseShortcuts,
}: GitRepoWorkbenchProps) {
  const queryClient = useQueryClient()
  const isMountedRef = useRef(true)
  useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
    }
  }, [])

  // Selection state (fresh per repo via key={activeRepoKey})
  const [selectedTarget, setSelectedTarget] = useState<string>('WORKING_TREE')
  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null)
  const [showingStagedDiff, setShowingStagedDiff] = useState(false)

  // Toggleable per-repo panels
  const [branchesOpen, setBranchesOpen] = useState(false)
  const [stashesOpen, setStashesOpen] = useState(false)
  const [commitOpen, setCommitOpen] = useState(false)

  // Commit composer state
  const [commitMsg, setCommitMsg] = useState('')
  const [amendMode, setAmendMode] = useState(false)
  const commitTextareaRef = useRef<HTMLTextAreaElement | null>(null)

  // Branches & Stashes panel state
  const [branchFilter, setBranchFilter] = useState('')
  const [newBranchName, setNewBranchName] = useState('')
  const [stashMessage, setStashMessage] = useState('')
  const [stashIncludeUntracked, setStashIncludeUntracked] = useState(false)
  const [confirmStashAction, setConfirmStashAction] = useState<{
    oid: string
    action: 'pop' | 'drop'
  } | null>(null)

  const mainAreaRef = useRef<HTMLDivElement | null>(null)
  const topRowRef = useRef<HTMLDivElement | null>(null)

  const startVerticalResize = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault()
      const container = mainAreaRef.current
      if (!container) return
      const rect = container.getBoundingClientRect()
      const onMove = (ev: MouseEvent) => {
        const pct = ((ev.clientY - rect.top) / rect.height) * 100
        onChangeTopHeightPct(Math.min(Math.max(pct, 22), 75))
      }
      const onUp = () => {
        window.removeEventListener('mousemove', onMove)
        window.removeEventListener('mouseup', onUp)
      }
      window.addEventListener('mousemove', onMove)
      window.addEventListener('mouseup', onUp)
    },
    [onChangeTopHeightPct],
  )

  const startHorizontalResize = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault()
      const container = topRowRef.current
      if (!container) return
      const rect = container.getBoundingClientRect()
      const onMove = (ev: MouseEvent) => {
        const pct = ((ev.clientX - rect.left) / rect.width) * 100
        onChangeGraphWidthPct(Math.min(Math.max(pct, 30), 78))
      }
      const onUp = () => {
        window.removeEventListener('mousemove', onMove)
        window.removeEventListener('mouseup', onUp)
      }
      window.addEventListener('mousemove', onMove)
      window.addEventListener('mouseup', onUp)
    },
    [onChangeGraphWidthPct],
  )

  const repoStateQuery = useInfiniteQuery({
    queryKey: ['git-repo-state', repoKey, allBranches],
    initialPageParam: 0,
    staleTime: 10_000,
    queryFn: ({ pageParam }) =>
      getGitRepoStateFn({
        data: {
          repoKey,
          limit: GIT_COMMITS_PAGE_SIZE,
          skip: pageParam,
          allBranches,
        },
      }),
    getNextPageParam: (lastPage, allPages) =>
      lastPage.hasMoreCommits ? allPages.length * GIT_COMMITS_PAGE_SIZE : undefined,
  })

  const repoState = useMemo(
    () => mergeGitRepoStatePages(repoStateQuery.data?.pages ?? []),
    [repoStateQuery.data?.pages],
  )

  // If Working Tree is clean on initial repo load, auto-select latest commit so Files + Diff show immediately
  const hasAutoSwitched = useRef(false)
  useEffect(() => {
    if (!repoState || hasAutoSwitched.current) return
    hasAutoSwitched.current = true
    if (repoState.workingFiles.length === 0 && repoState.commits.length > 0) {
      setSelectedTarget(repoState.commits[0]!.oid)
    } else {
      setSelectedTarget('WORKING_TREE')
    }
  }, [repoState])

  const isWorkingMode = selectedTarget === 'WORKING_TREE'
  const activeStashRef = selectedTarget.startsWith('STASH:') ? selectedTarget.slice('STASH:'.length) : null

  const commitDetailQuery = useQuery({
    queryKey: ['git-commit-detail', repoKey, selectedTarget],
    enabled: Boolean(!isWorkingMode && !activeStashRef),
    staleTime: 60_000,
    queryFn: () =>
      getGitCommitDetailFn({
        data: {
          repoKey,
          oid: selectedTarget,
        },
      }),
  })

  const stashDetailQuery = useQuery({
    queryKey: ['git-stash-detail', repoKey, activeStashRef],
    enabled: Boolean(activeStashRef),
    staleTime: 30_000,
    queryFn: () =>
      getGitStashDetailFn({
        data: {
          repoKey,
          stashRef: activeStashRef!,
        },
      }),
  })

  const branchesQuery = useQuery({
    queryKey: ['git-branches', repoKey],
    enabled: branchesOpen,
    staleTime: 15_000,
    queryFn: () => getGitBranchesFn({ data: { repoKey } }),
  })

  const stashesQuery = useQuery({
    queryKey: ['git-stashes', repoKey],
    enabled: stashesOpen,
    staleTime: 15_000,
    queryFn: () => getGitStashesFn({ data: { repoKey, limit: 100 } }),
  })

  // Disarm stash confirmation when the drawer closes or the armed stash disappears
  useEffect(() => {
    if (!stashesOpen) {
      setConfirmStashAction(null)
    }
  }, [stashesOpen])

  useEffect(() => {
    if (!confirmStashAction || !stashesQuery.data) return
    if (!stashesQuery.data.some((s) => s.oid === confirmStashAction.oid)) {
      setConfirmStashAction(null)
    }
  }, [confirmStashAction, stashesQuery.data])

  const activeFiles: GitChangedFile[] = useMemo(() => {
    if (isWorkingMode) return repoState?.workingFiles ?? []
    if (activeStashRef) return stashDetailQuery.data?.files ?? []
    return commitDetailQuery.data?.files ?? []
  }, [
    isWorkingMode,
    activeStashRef,
    repoState?.workingFiles,
    stashDetailQuery.data?.files,
    commitDetailQuery.data?.files,
  ])

  // Auto-select first file when switching target or when selected file disappears
  useEffect(() => {
    if (activeFiles.length === 0) {
      setSelectedFilePath(null)
      return
    }
    if (!selectedFilePath || !activeFiles.some((f) => f.path === selectedFilePath)) {
      const first = activeFiles[0]!
      setSelectedFilePath(first.path)
      setShowingStagedDiff(first.staged && !first.unstaged)
    }
  }, [activeFiles, selectedFilePath])

  const selectedFile = useMemo(
    () => activeFiles.find((f) => f.path === selectedFilePath) ?? null,
    [activeFiles, selectedFilePath],
  )

  // Keep showingStagedDiff valid when a file's staged/unstaged flags change
  const effectiveStagedDiff = useMemo(() => {
    if (!isWorkingMode || !selectedFile) return false
    if (selectedFile.staged && !selectedFile.unstaged) return true
    if (!selectedFile.staged && selectedFile.unstaged) return false
    return showingStagedDiff
  }, [isWorkingMode, selectedFile, showingStagedDiff])

  const diffQuery = useQuery({
    queryKey: [
      'git-file-diff',
      repoKey,
      isWorkingMode ? 'WORKING' : selectedTarget,
      selectedFile?.path,
      effectiveStagedDiff,
      selectedFile?.untracked ?? false,
      ignoreWhitespace,
    ],
    enabled: Boolean(selectedFile),
    staleTime: 5_000,
    queryFn: () => {
      if (activeStashRef) {
        return getGitStashFileDiffFn({
          data: {
            repoKey,
            stashRef: activeStashRef,
            filePath: selectedFile!.path,
            ignoreWhitespace,
          },
        })
      }
      return getGitFileDiffFn({
        data: {
          repoKey,
          filePath: selectedFile!.path,
          commitOid: isWorkingMode ? null : selectedTarget,
          staged: effectiveStagedDiff,
          untracked: selectedFile!.untracked,
          ignoreWhitespace,
        },
      })
    },
  })

  const refreshGitState = useCallback(() => {
    queryClient.invalidateQueries({ queryKey: ['git-repo-state', repoKey] })
    queryClient.invalidateQueries({ queryKey: ['git-file-diff', repoKey] })
    queryClient.invalidateQueries({ queryKey: ['git-branches', repoKey] })
    queryClient.invalidateQueries({ queryKey: ['git-stashes', repoKey] })
    queryClient.invalidateQueries({ queryKey: ['git-stash-detail', repoKey] })
    queryClient.invalidateQueries({ queryKey: ['dashboard-snapshot'] })
  }, [repoKey, queryClient])

  const actionKey = gitActionKey(repoKey)
  const stageMutation = useMutation({
    mutationKey: actionKey,
    mutationFn: (paths: string[]) => stageGitFilesFn({ data: { repoKey, paths } }),
    onSuccess: (res) => {
      onRecordOutput(repoKey, res)
      refreshGitState()
    },
    onError: (err, paths) => {
      onRecordOutput(
        repoKey,
        gitActionErrorResult(paths.length > 0 ? `git add -- ${paths.join(' ')}` : 'git add -A', err),
      )
    },
  })

  const unstageMutation = useMutation({
    mutationKey: actionKey,
    mutationFn: (paths: string[]) => unstageGitFilesFn({ data: { repoKey, paths } }),
    onSuccess: (res) => {
      onRecordOutput(repoKey, res)
      refreshGitState()
    },
    onError: (err, paths) => {
      onRecordOutput(
        repoKey,
        gitActionErrorResult(paths.length > 0 ? `git reset HEAD -- ${paths.join(' ')}` : 'git reset HEAD', err),
      )
    },
  })

  const discardMutation = useMutation({
    mutationKey: actionKey,
    mutationFn: (file: GitChangedFile) =>
      discardGitFileFn({
        data: { repoKey, filePath: file.path, untracked: file.untracked },
      }),
    onSuccess: (res) => {
      onRecordOutput(repoKey, res)
      refreshGitState()
    },
    onError: (err, file) => {
      onRecordOutput(
        repoKey,
        gitActionErrorResult(file.untracked ? `git clean -f -- ${file.path}` : `git checkout -- ${file.path}`, err),
      )
    },
  })

  const hunkMutation = useMutation({
    mutationKey: actionKey,
    mutationFn: (vars: {
      hunk: GitDiffHunk
      action: 'stage' | 'unstage' | 'discard'
      filePath: string
      patchHeader: string[]
    }) =>
      applyGitHunkFn({
        data: {
          repoKey,
          filePath: vars.filePath,
          patchHeader: vars.patchHeader,
          hunkRawLines: vars.hunk.rawLines,
          action: vars.action,
        },
      }),
    onSuccess: (res) => {
      onRecordOutput(repoKey, res)
      refreshGitState()
    },
    onError: (err, vars) => {
      onRecordOutput(repoKey, gitActionErrorResult(`git apply (${vars.action}) ${vars.filePath}`, err))
    },
  })

  const commitMutation = useMutation({
    mutationKey: actionKey,
    mutationFn: (vars: { message: string; amend: boolean }) =>
      commitGitChangesFn({
        data: { repoKey, message: vars.message, amend: vars.amend },
      }),
    onSuccess: (res) => {
      onRecordOutput(repoKey, res)
      if (res.ok && isMountedRef.current) {
        setCommitMsg('')
        setAmendMode(false)
        setCommitOpen(false)
      }
      refreshGitState()
    },
    onError: (err, vars) => {
      onRecordOutput(repoKey, gitActionErrorResult(vars.amend ? 'git commit --amend' : 'git commit', err))
    },
  })

  const remoteOpMutation = useMutation({
    mutationKey: actionKey,
    mutationFn: (vars: { op: 'fetch' | 'pull' | 'push'; setUpstream?: boolean }) =>
      runGitRemoteOpFn({ data: { repoKey, ...vars } }),
    onSuccess: (res) => {
      onRecordOutput(repoKey, res)
      refreshGitState()
    },
    onError: (err, vars) => {
      onRecordOutput(repoKey, gitActionErrorResult(`git ${vars.op}`, err))
    },
  })

  const createStashMutation = useMutation({
    mutationKey: actionKey,
    mutationFn: (vars: { message?: string; includeUntracked?: boolean }) =>
      createGitStashFn({ data: { repoKey, ...vars } }),
    onSuccess: (res) => {
      onRecordOutput(repoKey, res)
      if (res.ok && isMountedRef.current) {
        setStashMessage('')
        setStashIncludeUntracked(false)
      }
      refreshGitState()
    },
    onError: (err) => {
      onRecordOutput(repoKey, gitActionErrorResult('git stash push', err))
    },
  })

  const applyStashMutation = useMutation({
    mutationKey: actionKey,
    mutationFn: (vars: { stashRef: string; oid: string; action: 'apply' | 'pop' | 'drop' }) =>
      applyGitStashFn({ data: { repoKey, ...vars } }),
    onSuccess: (res, vars) => {
      onRecordOutput(repoKey, res)
      if (res.ok && isMountedRef.current && (vars.action === 'pop' || vars.action === 'drop')) {
        setSelectedTarget((prev) => {
          if (prev === `STASH:${vars.stashRef}`) {
            setSelectedFilePath(null)
            return 'WORKING_TREE'
          }
          return prev
        })
      }
      refreshGitState()
    },
    onError: (err, vars) => {
      onRecordOutput(repoKey, gitActionErrorResult(`git stash ${vars.action} ${vars.stashRef}`, err))
    },
  })

  const draftCommitMutation = useMutation({
    mutationFn: () => draftGitCommitMessageFn({ data: { repoKey } }),
    onSuccess: ({ message }) => {
      if (isMountedRef.current && message) {
        setCommitMsg(message)
        commitTextareaRef.current?.focus()
      }
    },
    onError: (err) => {
      onRecordOutput(repoKey, gitActionErrorResult('draft commit message', err))
    },
  })

  const checkoutMutation = useMutation({
    mutationKey: actionKey,
    mutationFn: (vars: { branch: string; create?: boolean; startPoint?: string }) =>
      checkoutGitBranchFn({ data: { repoKey, ...vars } }),
    onSuccess: (res) => {
      onRecordOutput(repoKey, res)
      if (res.ok && isMountedRef.current) {
        setNewBranchName('')
      }
      refreshGitState()
    },
    onError: (err, vars) => {
      onRecordOutput(
        repoKey,
        gitActionErrorResult(vars.create ? `git checkout -b ${vars.branch}` : `git checkout ${vars.branch}`, err),
      )
    },
  })

  const deleteBranchMutation = useMutation({
    mutationKey: actionKey,
    mutationFn: (vars: { branch: string; force?: boolean }) => deleteGitBranchFn({ data: { repoKey, ...vars } }),
    onSuccess: (res) => {
      onRecordOutput(repoKey, res)
      refreshGitState()
    },
    onError: (err, vars) => {
      onRecordOutput(repoKey, gitActionErrorResult(`git branch ${vars.force ? '-D' : '-d'} ${vars.branch}`, err))
    },
  })

  // Counted in the query client: an action goes on when its repo is left, and is still busy on coming back
  const busyAction = useIsMutating({ mutationKey: actionKey }) > 0

  // SmartGit-style keyboard shortcuts (ignored when typing inside inputs/textareas/selects)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return
      const el = document.activeElement
      const tag = el?.tagName.toLowerCase()
      const isEditing =
        tag === 'input' || tag === 'textarea' || tag === 'select' || (el instanceof HTMLElement && el.isContentEditable)

      if (e.key === 'Escape') {
        if (shortcutsOpen) onCloseShortcuts()
        else if (branchesOpen) setBranchesOpen(false)
        else if (stashesOpen) setStashesOpen(false)
        else if (commitOpen) setCommitOpen(false)
        else if (outputOpen) onCloseOutput()
        return
      }
      if (isEditing) return

      const commits = repoState?.commits ?? []
      if (e.key === 'j' || e.key === 'ArrowDown') {
        e.preventDefault()
        if (selectedTarget === 'WORKING_TREE') {
          if (commits.length > 0) {
            setSelectedTarget(commits[0]!.oid)
            setSelectedFilePath(null)
          }
        } else {
          const idx = commits.findIndex((c) => c.oid === selectedTarget)
          if (idx >= 0 && idx + 1 < commits.length) {
            setSelectedTarget(commits[idx + 1]!.oid)
            setSelectedFilePath(null)
          }
        }
      } else if (e.key === 'k' || e.key === 'ArrowUp') {
        e.preventDefault()
        const idx = commits.findIndex((c) => c.oid === selectedTarget)
        if (idx === 0) {
          setSelectedTarget('WORKING_TREE')
          setSelectedFilePath(null)
        } else if (idx > 0) {
          setSelectedTarget(commits[idx - 1]!.oid)
          setSelectedFilePath(null)
        }
      } else if (e.key === ']') {
        if (activeFiles.length > 0) {
          e.preventDefault()
          const idx = activeFiles.findIndex((f) => f.path === selectedFilePath)
          const next = activeFiles[(idx + 1) % activeFiles.length]!
          setSelectedFilePath(next.path)
          if (isWorkingMode) setShowingStagedDiff(next.staged && !next.unstaged)
        }
      } else if (e.key === '[') {
        if (activeFiles.length > 0) {
          e.preventDefault()
          const idx = activeFiles.findIndex((f) => f.path === selectedFilePath)
          const prev = activeFiles[(idx - 1 + activeFiles.length) % activeFiles.length]!
          setSelectedFilePath(prev.path)
          if (isWorkingMode) setShowingStagedDiff(prev.staged && !prev.unstaged)
        }
      } else if (e.key === 'w') {
        e.preventDefault()
        setSelectedTarget('WORKING_TREE')
        setSelectedFilePath(null)
      } else if (e.key === 's' && isWorkingMode && selectedFile && !busyAction) {
        e.preventDefault()
        if (selectedFile.staged && !selectedFile.unstaged) {
          unstageMutation.mutate([selectedFile.path])
        } else {
          stageMutation.mutate([selectedFile.path])
        }
      } else if (e.key === 'c') {
        e.preventDefault()
        setCommitOpen((v) => {
          const next = !v
          if (next) {
            setBranchesOpen(false)
            setStashesOpen(false)
            setTimeout(() => commitTextareaRef.current?.focus(), 0)
          }
          return next
        })
      } else if (e.key === 'b') {
        e.preventDefault()
        setBranchesOpen((v) => !v)
        setCommitOpen(false)
        setStashesOpen(false)
      } else if (e.key === 't') {
        e.preventDefault()
        setStashesOpen((v) => !v)
        setCommitOpen(false)
        setBranchesOpen(false)
      } else if (e.key === 'o') {
        e.preventDefault()
        onToggleOutput()
      } else if (e.key === 'r') {
        e.preventDefault()
        refreshGitState()
      } else if (e.key === '?') {
        e.preventDefault()
        onToggleShortcuts()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    activeFiles,
    branchesOpen,
    busyAction,
    commitOpen,
    isWorkingMode,
    onCloseOutput,
    onCloseShortcuts,
    onToggleOutput,
    onToggleShortcuts,
    outputOpen,
    refreshGitState,
    repoState?.commits,
    selectedFile,
    selectedFilePath,
    selectedTarget,
    shortcutsOpen,
    stageMutation,
    stashesOpen,
    unstageMutation,
  ])

  const latestOutput = outputLog[0] ?? null

  const filteredBranches = useMemo(() => {
    const list = branchesQuery.data ?? []
    const q = branchFilter.trim().toLowerCase()
    if (!q) return list
    return list.filter((b) => b.name.toLowerCase().includes(q))
  }, [branchesQuery.data, branchFilter])

  return (
    <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
      {/* Compact Git Action Toolbar */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-white/10 bg-[#111622] px-3 py-1.5 text-xs">
        <div className="flex min-w-0 items-center gap-2">
          {!sidebarOpen && (
            <button
              type="button"
              onClick={onOpenSidebar}
              className="rounded border border-white/10 bg-[#0b0e14] p-1 text-slate-400 hover:text-white"
              title="Show repositories sidebar"
            >
              <PanelLeftOpen className="h-3.5 w-3.5" />
            </button>
          )}
          <span className="truncate font-mono text-xs font-bold text-white">{repoKey}</span>
          {repoState && (
            <span className="inline-flex items-center gap-1 rounded border border-emerald-500/35 bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[10.5px] font-medium text-emerald-200">
              <GitBranch className="h-3 w-3" />
              {repoState.branch}
            </span>
          )}
          {repoState?.upstreamGone && <UpstreamGoneBadge ahead={repoState.ahead} />}
          {repoState && repoState.ahead > 0 && (
            <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[10px] text-emerald-300">
              ↑{repoState.ahead}
            </span>
          )}
          {repoState && repoState.behind > 0 && (
            <span className="rounded bg-rose-500/15 px-1.5 py-0.5 font-mono text-[10px] text-rose-300">
              ↓{repoState.behind}
            </span>
          )}
        </div>

        {/* Actions */}
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            disabled={busyAction}
            onClick={() => remoteOpMutation.mutate({ op: 'fetch' })}
            className="inline-flex items-center gap-1 rounded-md border border-white/10 bg-[#0b0e14] px-2 py-1 text-[11px] font-medium text-slate-200 hover:border-white/20 hover:bg-white/5 disabled:opacity-50"
            title="git fetch --all --prune"
          >
            {remoteOpMutation.isPending && remoteOpMutation.variables?.op === 'fetch' ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : (
              <RefreshCw className="h-3 w-3 text-sky-400" />
            )}
            Fetch
          </button>
          <button
            type="button"
            disabled={busyAction}
            onClick={() => remoteOpMutation.mutate({ op: 'pull' })}
            className="inline-flex items-center gap-1 rounded-md border border-white/10 bg-[#0b0e14] px-2 py-1 text-[11px] font-medium text-slate-200 hover:border-white/20 hover:bg-white/5 disabled:opacity-50"
            title="git pull --ff-only"
          >
            {remoteOpMutation.isPending && remoteOpMutation.variables?.op === 'pull' ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : (
              <ArrowDownToLine className="h-3 w-3 text-emerald-400" />
            )}
            Pull
          </button>
          <button
            type="button"
            disabled={busyAction}
            onClick={() =>
              remoteOpMutation.mutate({
                op: 'push',
                setUpstream: Boolean(repoState && !repoState.upstream && !repoState.isDetached),
              })
            }
            className="inline-flex items-center gap-1 rounded-md border border-white/10 bg-[#0b0e14] px-2 py-1 text-[11px] font-medium text-slate-200 hover:border-white/20 hover:bg-white/5 disabled:opacity-50"
            title={
              repoState && !repoState.upstream && !repoState.isDetached
                ? `git push -u origin ${repoState.branch} (sets upstream)`
                : 'git push'
            }
          >
            {remoteOpMutation.isPending && remoteOpMutation.variables?.op === 'push' ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : (
              <ArrowUpFromLine className="h-3 w-3 text-violet-400" />
            )}
            {repoState && !repoState.upstream && !repoState.isDetached ? 'Push -u' : 'Push'}
          </button>

          {repoState &&
            !repoState.isDetached &&
            repoRecord &&
            repoRecord.defaultBranch &&
            repoState.branch !== repoRecord.defaultBranch && (
              <a
                href={`${repoRecord.url}/compare/${encodeURIComponent(repoRecord.defaultBranch)}...${encodeURIComponent(repoState.branch)}?expand=1`}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 rounded-md border border-violet-500/35 bg-violet-500/15 px-2 py-1 text-[11px] font-medium text-violet-200 hover:bg-violet-500/25"
                title={`Open Pull Request for ${repoState.branch} -> ${repoRecord.defaultBranch}`}
              >
                <GitPullRequest className="h-3 w-3" />
                New PR
              </a>
            )}

          <div className="mx-0.5 h-4 w-px bg-white/10" />

          <button
            type="button"
            onClick={() => {
              setCommitOpen((v) => {
                const next = !v
                if (next) {
                  setBranchesOpen(false)
                  setStashesOpen(false)
                  setTimeout(() => commitTextareaRef.current?.focus(), 0)
                }
                return next
              })
            }}
            className={cn(
              'inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition',
              commitOpen
                ? 'border-emerald-400/50 bg-emerald-500/25 text-emerald-100'
                : (repoState?.stagedCount ?? 0) > 0
                  ? 'border-emerald-500/35 bg-emerald-500/15 text-emerald-200 hover:bg-emerald-500/25'
                  : 'border-white/10 bg-[#0b0e14] text-slate-200 hover:border-white/20',
            )}
            title="Toggle Commit composer (shortcut: c)"
          >
            <GitCommitHorizontal className="h-3 w-3" />
            Commit
            {(repoState?.stagedCount ?? 0) > 0 && (
              <span className="rounded-full bg-emerald-400/25 px-1.5 font-mono text-[10px]">
                {repoState!.stagedCount}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => {
              setBranchesOpen((v) => !v)
              setCommitOpen(false)
              setStashesOpen(false)
            }}
            className={cn(
              'inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition',
              branchesOpen
                ? 'border-sky-400/50 bg-sky-500/20 text-sky-100'
                : 'border-white/10 bg-[#0b0e14] text-slate-200 hover:border-white/20',
            )}
            title="Browse, checkout, create, or delete branches & tags (shortcut: b)"
          >
            <GitBranch className="h-3 w-3 text-sky-400" />
            Branches
          </button>

          <button
            type="button"
            onClick={() => {
              setStashesOpen((v) => !v)
              setCommitOpen(false)
              setBranchesOpen(false)
            }}
            className={cn(
              'inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition',
              stashesOpen || activeStashRef
                ? 'border-amber-400/50 bg-amber-500/20 text-amber-100'
                : 'border-white/10 bg-[#0b0e14] text-slate-200 hover:border-white/20',
            )}
            title="Inspect, create, apply, pop, or drop stashes (shortcut: t)"
          >
            <Archive className="h-3 w-3 text-amber-400" />
            Stashes
          </button>

          <button
            type="button"
            onClick={onToggleOutput}
            className={cn(
              'inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition',
              outputOpen
                ? 'border-amber-400/50 bg-amber-500/20 text-amber-100'
                : latestOutput && !latestOutput.ok
                  ? 'border-rose-500/40 bg-rose-500/15 text-rose-200'
                  : 'border-white/10 bg-[#0b0e14] text-slate-300 hover:border-white/20',
            )}
            title="Show Git command output log (shortcut: o)"
          >
            <Terminal className="h-3 w-3" />
            Output
            {outputLog.length > 0 && <span className="font-mono text-[10px] opacity-80">{outputLog.length}</span>}
          </button>

          <button
            type="button"
            onClick={onToggleShortcuts}
            className={cn(
              'rounded-md border p-1 transition',
              shortcutsOpen
                ? 'border-sky-400/50 bg-sky-500/20 text-sky-200'
                : 'border-white/10 bg-[#0b0e14] text-slate-400 hover:text-white',
            )}
            title="Keyboard shortcuts (?)"
          >
            <Keyboard className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            onClick={refreshGitState}
            disabled={repoStateQuery.isFetching}
            className="rounded-md border border-white/10 bg-[#0b0e14] p-1 text-slate-400 hover:text-white disabled:opacity-50"
            title="Refresh git status & graph"
          >
            <RefreshCw className={cn('h-3.5 w-3.5', repoStateQuery.isFetching && 'animate-spin')} />
          </button>

          <button
            type="button"
            onClick={() => onOpenRepoInspector(repoKey)}
            className="inline-flex items-center gap-1 rounded-md border border-white/10 bg-[#0b0e14] px-2 py-1 text-[11px] text-slate-300 hover:border-white/20 hover:text-white"
            title="Open GitHub PRs / CI / Deps / Dispatch drawer for this repo"
          >
            <Info className="h-3 w-3 text-sky-400" />
            Repo
          </button>
        </div>
      </div>

      {/* Collapsible Commit Composer Bar */}
      {commitOpen && (
        <div className="shrink-0 border-b border-emerald-500/25 bg-[#0e1720] px-3 py-2.5">
          <form
            onSubmit={(e) => {
              e.preventDefault()
              if (!commitMsg.trim()) return
              commitMutation.mutate({ message: commitMsg, amend: amendMode })
            }}
            className="flex flex-col gap-2 sm:flex-row sm:items-end"
          >
            <div className="min-w-0 flex-1">
              <div className="mb-1 flex items-center justify-between text-[11px]">
                <span className="font-semibold text-emerald-200">
                  Commit to <code className="text-sky-300">{repoState?.branch}</code> ({repoState?.stagedCount ?? 0}{' '}
                  staged file
                  {(repoState?.stagedCount ?? 0) === 1 ? '' : 's'})
                </span>
                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    disabled={draftCommitMutation.isPending || (repoState?.stagedCount ?? 0) === 0}
                    onClick={() => draftCommitMutation.mutate()}
                    className="inline-flex items-center gap-1 rounded border border-sky-500/35 bg-sky-500/15 px-1.5 py-0.5 text-[10.5px] font-medium text-sky-200 hover:bg-sky-500/25 disabled:opacity-40"
                    title="Generate a conventional commit draft from staged files"
                  >
                    {draftCommitMutation.isPending ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <Sparkles className="h-3 w-3" />
                    )}
                    Auto-draft
                  </button>
                  <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-slate-300">
                    <input
                      type="checkbox"
                      checked={amendMode}
                      onChange={(e) => {
                        const checked = e.target.checked
                        setAmendMode(checked)
                        if (checked && !commitMsg.trim() && repoState?.lastCommitMessage) {
                          setCommitMsg(repoState.lastCommitMessage)
                        }
                      }}
                      className="rounded border-white/20 bg-[#0b0e14]"
                    />
                    Amend last commit
                  </label>
                </div>
              </div>
              <textarea
                ref={commitTextareaRef}
                rows={2}
                value={commitMsg}
                onChange={(e) => setCommitMsg(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && commitMsg.trim() && !busyAction) {
                    e.preventDefault()
                    commitMutation.mutate({ message: commitMsg, amend: amendMode })
                  }
                }}
                placeholder="Commit summary (Ctrl/Cmd+Enter to commit — pre-commit hooks run normally)"
                className="w-full rounded-lg border border-white/12 bg-[#0b0e14] px-2.5 py-1.5 font-mono text-xs text-slate-100 placeholder:text-slate-500 focus:border-emerald-500/50 focus:outline-none"
              />
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="submit"
                disabled={busyAction || !commitMsg.trim() || (!amendMode && (repoState?.stagedCount ?? 0) === 0)}
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500/25 px-3 py-1.5 text-xs font-semibold text-emerald-100 ring-1 ring-emerald-400/40 hover:bg-emerald-500/35 disabled:opacity-40"
              >
                {commitMutation.isPending ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <GitCommitHorizontal className="h-3.5 w-3.5" />
                )}
                {amendMode ? 'Amend' : 'Commit'}
              </button>
              <button
                type="button"
                onClick={() => setCommitOpen(false)}
                className="rounded-lg p-1.5 text-slate-400 hover:bg-white/10 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </form>
        </div>
      )}

      {repoStateQuery.error && (
        <div className="shrink-0 border-b border-rose-500/30 bg-rose-500/10 px-3 py-2 font-mono text-xs text-rose-200">
          {repoStateQuery.error.message}
        </div>
      )}

      {/* Main Resizable 3-Pane SmartGit Layout; without an answer its panes would say "clean" */}
      <div
        ref={mainAreaRef}
        className={cn(
          'relative flex min-h-0 flex-1 flex-col overflow-hidden',
          repoStateQuery.error && !repoState && 'invisible',
        )}
      >
        {/* Top Half: Graph | Files */}
        <div ref={topRowRef} className="flex min-h-0 overflow-hidden" style={{ height: `${topHeightPct}%` }}>
          <div className="min-h-0 min-w-0 overflow-hidden" style={{ width: `${graphWidthPct}%` }}>
            <GitCommitGraph
              state={repoState}
              isLoading={repoStateQuery.isLoading}
              isLoadingMore={repoStateQuery.isFetchingNextPage}
              selectedTarget={selectedTarget}
              allBranches={allBranches}
              onToggleAllBranches={onToggleAllBranches}
              onSelectTarget={(target) => {
                setSelectedTarget(target)
                setSelectedFilePath(null)
              }}
              onLoadMore={() => {
                if (repoStateQuery.hasNextPage && !repoStateQuery.isFetchingNextPage) {
                  void repoStateQuery.fetchNextPage()
                }
              }}
            />
          </div>

          {/* Horizontal Drag Handle */}
          <div
            onMouseDown={startHorizontalResize}
            className="w-1 shrink-0 cursor-col-resize bg-white/10 transition hover:bg-sky-500/60"
            title="Drag to resize Graph / Files"
          />

          <div className="min-h-0 min-w-0 flex-1 overflow-hidden">
            <GitFilesPane
              mode={isWorkingMode ? 'working' : 'commit'}
              files={activeFiles}
              commitDetail={
                activeStashRef && stashDetailQuery.data
                  ? {
                      oid: activeStashRef,
                      shortOid: activeStashRef,
                      parents: [],
                      subject: stashDetailQuery.data.message,
                      body: '',
                      authorName: 'Stash',
                      authorEmail: '',
                      committedAt:
                        stashesQuery.data?.find((s) => s.ref === activeStashRef)?.createdAt ?? new Date().toISOString(),
                      files: stashDetailQuery.data.files,
                    }
                  : commitDetailQuery.data
              }
              isLoading={
                isWorkingMode
                  ? repoStateQuery.isLoading
                  : activeStashRef
                    ? stashDetailQuery.isLoading
                    : commitDetailQuery.isLoading
              }
              selectedFilePath={selectedFilePath}
              busyAction={busyAction}
              onSelectFile={(file) => {
                setSelectedFilePath(file.path)
                if (isWorkingMode) {
                  setShowingStagedDiff(file.staged && !file.unstaged)
                }
              }}
              onStageFiles={(paths) => stageMutation.mutate(paths)}
              onUnstageFiles={(paths) => unstageMutation.mutate(paths)}
              onDiscardFile={(file) => discardMutation.mutate(file)}
            />
          </div>
        </div>

        {/* Vertical Drag Handle */}
        <div
          onMouseDown={startVerticalResize}
          className="h-1 shrink-0 cursor-row-resize bg-white/10 transition hover:bg-sky-500/60"
          title="Drag to resize Diff pane"
        />

        {/* Bottom Half: Full-Width Changes / Diff */}
        <div className="min-h-0 flex-1 overflow-hidden">
          <GitDiffPane
            mode={isWorkingMode ? 'working' : 'commit'}
            file={selectedFile}
            diff={diffQuery.data}
            isLoading={diffQuery.isLoading}
            showingStaged={effectiveStagedDiff}
            ignoreWhitespace={ignoreWhitespace}
            busyAction={busyAction}
            onToggleStagedView={(staged) => setShowingStagedDiff(staged)}
            onToggleIgnoreWhitespace={onToggleIgnoreWhitespace}
            onHunkAction={(hunk, action) =>
              hunkMutation.mutate({
                hunk,
                action,
                filePath: diffQuery.data?.path ?? selectedFile?.path ?? '',
                patchHeader: diffQuery.data?.patchHeader ?? [],
              })
            }
          />
        </div>

        {/* Slide-over Branches & Tags Drawer (hidden behind Branches button) */}
        {branchesOpen && (
          <div className="absolute right-0 top-0 z-30 flex h-full w-80 max-w-full flex-col border-l border-white/12 bg-[#0e131e] shadow-2xl">
            <div className="flex items-center justify-between border-b border-white/8 bg-[#111622] px-3 py-2">
              <span className="flex items-center gap-1.5 text-xs font-bold text-white">
                <GitBranch className="h-3.5 w-3.5 text-sky-400" />
                Branches &amp; Tags
              </span>
              <button
                type="button"
                onClick={() => setBranchesOpen(false)}
                className="rounded p-1 text-slate-400 hover:bg-white/10 hover:text-white"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>

            {/* Create branch form */}
            <form
              onSubmit={(e) => {
                e.preventDefault()
                if (!newBranchName.trim()) return
                checkoutMutation.mutate({ branch: newBranchName.trim(), create: true })
              }}
              className="flex items-center gap-1.5 border-b border-white/8 p-2.5"
            >
              <input
                type="text"
                value={newBranchName}
                onChange={(e) => setNewBranchName(e.target.value)}
                placeholder="New branch from HEAD..."
                className="min-w-0 flex-1 rounded border border-white/10 bg-[#0b0e14] px-2 py-1 font-mono text-[11px] text-slate-100 placeholder:text-slate-500 focus:border-sky-500/50 focus:outline-none"
              />
              <button
                type="submit"
                disabled={busyAction || !newBranchName.trim()}
                className="inline-flex shrink-0 items-center gap-1 rounded bg-sky-500/20 px-2 py-1 text-[11px] font-medium text-sky-200 hover:bg-sky-500/30 disabled:opacity-40"
              >
                <Plus className="h-3 w-3" />
                Create
              </button>
            </form>

            {/* Filter */}
            <div className="border-b border-white/6 px-2.5 py-1.5">
              <input
                type="text"
                value={branchFilter}
                onChange={(e) => setBranchFilter(e.target.value)}
                placeholder="Filter branches / tags..."
                className="w-full rounded border border-white/10 bg-[#0b0e14] px-2 py-1 text-[11px] text-slate-200 placeholder:text-slate-500 focus:border-sky-500/50 focus:outline-none"
              />
            </div>

            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-2.5 text-xs">
              {branchesQuery.isLoading ? (
                <div className="py-8 text-center text-slate-500">Loading refs...</div>
              ) : (
                (['local', 'remote', 'tag'] as const).map((kind) => {
                  const items = filteredBranches.filter((b) => b.kind === kind)
                  if (items.length === 0) return null
                  return (
                    <div key={kind} className="space-y-1">
                      <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                        {kind === 'local'
                          ? `Local Branches (${items.length})`
                          : kind === 'remote'
                            ? `Remote Branches (${items.length})`
                            : `Tags (${items.length})`}
                      </div>
                      <div className="space-y-0.5">
                        {items.map((b) => (
                          <div
                            key={`${b.kind}:${b.name}`}
                            className={cn(
                              'group flex items-center justify-between gap-1.5 rounded px-2 py-1 font-mono text-[11px]',
                              b.isCurrent
                                ? 'bg-emerald-500/15 text-emerald-200'
                                : 'text-slate-300 hover:bg-white/[0.04]',
                            )}
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5">
                                {kind === 'tag' ? (
                                  <Tag className="h-3 w-3 shrink-0 text-amber-400" />
                                ) : (
                                  <GitBranch className="h-3 w-3 shrink-0 text-sky-400" />
                                )}
                                <span className="truncate">{b.name}</span>
                              </div>
                              {(b.ahead > 0 || b.behind > 0 || b.upstreamGone) && (
                                <div className="ml-4 text-[9.5px]">
                                  {b.upstreamGone && <UpstreamGoneBadge ahead={b.ahead} />}{' '}
                                  {b.ahead > 0 && <span className="mr-1 text-emerald-400">↑{b.ahead}</span>}
                                  {b.behind > 0 && <span className="text-rose-400">↓{b.behind}</span>}
                                </div>
                              )}
                            </div>

                            <div className="flex shrink-0 items-center gap-1">
                              {!b.isCurrent && kind !== 'tag' && (
                                <button
                                  type="button"
                                  disabled={busyAction}
                                  onClick={() => {
                                    if (kind === 'remote') {
                                      const localName = b.name.includes('/')
                                        ? b.name.slice(b.name.indexOf('/') + 1)
                                        : b.name
                                      checkoutMutation.mutate({
                                        branch: localName,
                                        create: true,
                                        startPoint: b.name,
                                      })
                                    } else {
                                      checkoutMutation.mutate({ branch: b.name })
                                    }
                                  }}
                                  className="rounded border border-white/10 bg-white/5 px-1.5 py-0.5 font-sans text-[10px] text-slate-300 opacity-0 transition hover:bg-sky-500/20 hover:text-sky-200 group-hover:opacity-100"
                                >
                                  Checkout
                                </button>
                              )}
                              {!b.isCurrent && kind === 'local' && (
                                <button
                                  type="button"
                                  disabled={busyAction}
                                  onClick={() => deleteBranchMutation.mutate({ branch: b.name, force: false })}
                                  className="rounded p-0.5 text-slate-500 opacity-0 transition hover:bg-rose-500/15 hover:text-rose-300 group-hover:opacity-100"
                                  title="Delete merged local branch (-d)"
                                >
                                  <Trash2 className="h-3 w-3" />
                                </button>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )
                })
              )}
            </div>
          </div>
        )}

        {/* Slide-over Stashes Drawer (hidden behind Stashes button) */}
        {stashesOpen && (
          <div className="absolute right-0 top-0 z-30 flex h-full w-96 max-w-full flex-col border-l border-white/12 bg-[#0e131e] shadow-2xl">
            <div className="flex items-center justify-between border-b border-white/8 bg-[#111622] px-3 py-2">
              <span className="flex items-center gap-1.5 text-xs font-bold text-white">
                <Archive className="h-3.5 w-3.5 text-amber-400" />
                Stashes ({stashesQuery.data?.length ?? 0})
              </span>
              <button
                type="button"
                onClick={() => setStashesOpen(false)}
                className="rounded p-1 text-slate-400 hover:bg-white/10 hover:text-white"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>

            {/* Create stash form */}
            <form
              onSubmit={(e) => {
                e.preventDefault()
                createStashMutation.mutate({
                  message: stashMessage.trim() || undefined,
                  includeUntracked: stashIncludeUntracked,
                })
              }}
              className="space-y-1.5 border-b border-white/8 p-2.5 text-xs"
            >
              <div className="flex items-center gap-1.5">
                <input
                  type="text"
                  value={stashMessage}
                  onChange={(e) => setStashMessage(e.target.value)}
                  placeholder="Optional stash message..."
                  className="min-w-0 flex-1 rounded border border-white/10 bg-[#0b0e14] px-2 py-1 text-[11px] text-slate-100 placeholder:text-slate-500 focus:border-amber-500/50 focus:outline-none"
                />
                <button
                  type="submit"
                  disabled={busyAction || (repoState?.workingFiles.length ?? 0) === 0}
                  className="inline-flex shrink-0 items-center gap-1 rounded bg-amber-500/20 px-2 py-1 text-[11px] font-medium text-amber-200 hover:bg-amber-500/30 disabled:opacity-40"
                  title="Push current working tree changes onto the stash stack"
                >
                  <Plus className="h-3 w-3" />
                  Stash
                </button>
              </div>
              <label className="inline-flex cursor-pointer items-center gap-1.5 text-[10.5px] text-slate-400">
                <input
                  type="checkbox"
                  checked={stashIncludeUntracked}
                  onChange={(e) => setStashIncludeUntracked(e.target.checked)}
                  className="rounded border-white/20 bg-[#0b0e14]"
                />
                Include untracked files (-u)
              </label>
            </form>

            <div className="min-h-0 flex-1 divide-y divide-white/6 overflow-y-auto text-xs">
              {stashesQuery.isLoading ? (
                <div className="py-8 text-center text-slate-500">Loading stashes...</div>
              ) : (stashesQuery.data ?? []).length === 0 ? (
                <div className="py-10 text-center text-slate-500">No stashes in this repo.</div>
              ) : (
                (stashesQuery.data ?? []).map((st) => {
                  const isSelected = activeStashRef === st.ref
                  const isConfirmingPop = confirmStashAction?.oid === st.oid && confirmStashAction.action === 'pop'
                  const isConfirmingDrop = confirmStashAction?.oid === st.oid && confirmStashAction.action === 'drop'
                  return (
                    <div
                      key={st.ref}
                      onClick={() => {
                        setSelectedTarget(`STASH:${st.ref}`)
                        setSelectedFilePath(null)
                      }}
                      className={cn(
                        'cursor-pointer px-3 py-2 transition',
                        isSelected ? 'bg-amber-500/15' : 'hover:bg-white/[0.03]',
                      )}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono text-[10.5px] font-semibold text-amber-300">{st.ref}</span>
                        <span className="font-mono text-[10px] text-slate-500">{formatRelativeTime(st.createdAt)}</span>
                      </div>
                      <p className="mt-0.5 truncate text-[11.5px] text-slate-200" title={st.message}>
                        {st.message}
                      </p>
                      <div className="mt-1.5 flex items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
                        <button
                          type="button"
                          disabled={busyAction}
                          onClick={() => {
                            setConfirmStashAction(null)
                            applyStashMutation.mutate({ stashRef: st.ref, oid: st.oid, action: 'apply' })
                          }}
                          className="rounded border border-emerald-500/30 bg-emerald-500/12 px-1.5 py-0.5 text-[10px] font-medium text-emerald-200 hover:bg-emerald-500/25 disabled:opacity-50"
                          title="Apply stash without removing it from stack"
                        >
                          Apply
                        </button>
                        {isConfirmingPop ? (
                          <span className="inline-flex items-center gap-1 rounded border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 text-[10px]">
                            <button
                              type="button"
                              disabled={busyAction}
                              onClick={() => {
                                setConfirmStashAction(null)
                                applyStashMutation.mutate({ stashRef: st.ref, oid: st.oid, action: 'pop' })
                              }}
                              className="font-semibold text-amber-200 hover:underline disabled:opacity-50"
                            >
                              Confirm Pop
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmStashAction(null)}
                              className="text-slate-400 hover:text-white"
                            >
                              ✕
                            </button>
                          </span>
                        ) : (
                          <button
                            type="button"
                            disabled={busyAction}
                            onClick={() => setConfirmStashAction({ oid: st.oid, action: 'pop' })}
                            className="rounded border border-white/10 bg-white/5 px-1.5 py-0.5 text-[10px] text-slate-300 hover:bg-white/10 disabled:opacity-50"
                          >
                            Pop
                          </button>
                        )}
                        {isConfirmingDrop ? (
                          <span className="ml-auto inline-flex items-center gap-1 rounded border border-rose-500/40 bg-rose-500/15 px-1.5 py-0.5 text-[10px]">
                            <button
                              type="button"
                              disabled={busyAction}
                              onClick={() => {
                                setConfirmStashAction(null)
                                applyStashMutation.mutate({ stashRef: st.ref, oid: st.oid, action: 'drop' })
                              }}
                              className="font-semibold text-rose-200 hover:underline disabled:opacity-50"
                            >
                              Drop?
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmStashAction(null)}
                              className="text-slate-400 hover:text-white"
                            >
                              ✕
                            </button>
                          </span>
                        ) : (
                          <button
                            type="button"
                            disabled={busyAction}
                            onClick={() => setConfirmStashAction({ oid: st.oid, action: 'drop' })}
                            className="ml-auto rounded p-0.5 text-slate-500 hover:bg-rose-500/15 hover:text-rose-300 disabled:opacity-50"
                            title="Drop this stash permanently"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        )}
                      </div>
                    </div>
                  )
                })
              )}
            </div>
          </div>
        )}

        {/* Keyboard Shortcuts Popover */}
        {shortcutsOpen && (
          <div className="absolute right-3 top-3 z-40 w-64 rounded-xl border border-white/15 bg-[#0e131e] p-3 text-xs shadow-2xl">
            <div className="mb-2 flex items-center justify-between">
              <span className="font-semibold text-white">Keyboard Shortcuts</span>
              <button
                type="button"
                onClick={onCloseShortcuts}
                className="rounded p-0.5 text-slate-400 hover:text-white"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
            <div className="space-y-1 text-[11px] text-slate-300">
              {[
                ['j / k or ↓ / ↑', 'Next / prev commit'],
                ['[ / ]', 'Prev / next file'],
                ['w', 'Jump to Working Tree'],
                ['s', 'Stage / unstage file'],
                ['c', 'Commit composer'],
                ['b / t / o', 'Branches / Stashes / Output'],
                ['r', 'Refresh repo'],
                ['Esc', 'Close active drawer'],
              ].map(([keys, desc]) => (
                <div key={keys} className="flex items-center justify-between gap-2">
                  <kbd className="rounded border border-white/15 bg-[#0b0e14] px-1.5 py-0.5 font-mono text-[10px] text-sky-300">
                    {keys}
                  </kbd>
                  <span className="text-slate-400">{desc}</span>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Collapsible Bottom Output Drawer (hidden behind Output button) */}
        {outputOpen && (
          <div className="absolute bottom-0 left-0 right-0 z-30 flex h-56 flex-col border-t border-white/15 bg-[#0a0d12] shadow-2xl">
            <div className="flex shrink-0 items-center justify-between border-b border-white/8 bg-[#111622] px-3 py-1.5">
              <span className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-300">
                <Terminal className="h-3.5 w-3.5 text-amber-400" />
                Git Output ({outputLog.length})
              </span>
              <div className="flex items-center gap-2">
                {outputLog.length > 0 && (
                  <button type="button" onClick={onClearOutput} className="text-[10px] text-slate-400 hover:text-white">
                    Clear
                  </button>
                )}
                <button
                  type="button"
                  onClick={onCloseOutput}
                  className="rounded p-0.5 text-slate-400 hover:bg-white/10 hover:text-white"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>

            <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-3 font-mono text-[11px]">
              {outputLog.length === 0 ? (
                <p className="text-slate-500">
                  No git commands run in this session yet. Fetch, Pull, Push, Stage, Commit, or Checkout actions will
                  log here.
                </p>
              ) : (
                outputLog.map((entry, idx) => (
                  <div
                    key={`${entry.ranAt}-${idx}`}
                    className={cn(
                      'rounded border p-2',
                      entry.ok ? 'border-white/8 bg-[#111622]/60' : 'border-rose-500/30 bg-rose-500/[0.08]',
                    )}
                  >
                    <div className="flex items-center justify-between gap-2 text-[10.5px]">
                      <span className="flex items-center gap-1.5 font-semibold">
                        {entry.ok ? (
                          <CheckCircle2 className="h-3 w-3 text-emerald-400" />
                        ) : (
                          <XCircle className="h-3 w-3 text-rose-400" />
                        )}
                        <span className="text-sky-300">[{entry.repoKey}]</span>
                        <span className="text-slate-100">$ {entry.command}</span>
                      </span>
                      <span className="shrink-0 text-[10px] text-slate-500">
                        exit {entry.exitCode} · {entry.durationMs}ms · {formatRelativeTime(entry.ranAt)}
                      </span>
                    </div>
                    {(entry.stdout || entry.stderr) && (
                      <pre className="mt-1 max-h-28 overflow-auto whitespace-pre-wrap text-[10.5px] text-slate-300">
                        {[entry.stdout, entry.stderr].filter(Boolean).join('\n')}
                      </pre>
                    )}
                  </div>
                ))
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
