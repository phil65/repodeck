import { useMemo, useState } from 'react'
import {
  Background,
  Controls,
  Handle,
  MarkerType,
  MiniMap,
  Position,
  ReactFlow,
} from '@xyflow/react'
import { Network } from 'lucide-react'
import { computeLayeredLayout, getFocusedRepoKeys } from '../lib/graph'
import { cn } from '../lib/utils'
import { TECH_META } from './StatusBadges'
import type { Edge, Node, NodeProps } from '@xyflow/react'
import type { RepoRecord } from '../lib/types'

interface RepoNodeData extends Record<string, unknown> {
  repo: RepoRecord
  isHighlighted: boolean
  isDimmed: boolean
  isSelected: boolean
  onSelect: (key: string) => void
  onFocus: (key: string) => void
}

function RepoGraphNode({ data }: NodeProps<Node<RepoNodeData>>) {
  const { repo, isHighlighted, isDimmed, isSelected, onSelect, onFocus } = data
  const tech = TECH_META[repo.tech]

  const ciDot =
    repo.ciState === 'FAILURE' || repo.ciState === 'ERROR'
      ? 'bg-rose-400 shadow-[0_0_8px_rgba(251,113,133,0.8)]'
      : repo.ciState === 'PENDING'
        ? 'bg-amber-400 animate-pulse'
        : repo.ciState === 'SUCCESS'
          ? 'bg-emerald-400'
          : 'bg-slate-600'

  return (
    <div
      onClick={() => onSelect(repo.key)}
      className={cn(
        'group relative w-[228px] cursor-pointer rounded-xl border bg-[#111622] px-3 py-2.5 shadow-lg transition',
        isSelected
          ? 'border-sky-400 ring-2 ring-sky-400/30'
          : isHighlighted
            ? 'border-sky-500/50 bg-[#151d2e]'
            : 'border-white/10 hover:border-white/25',
        isDimmed && 'opacity-25',
      )}
    >
      <Handle
        type="target"
        position={Position.Left}
        className="!h-2 !w-2 !border-0 !bg-slate-500"
      />
      <Handle
        type="source"
        position={Position.Right}
        className="!h-2 !w-2 !border-0 !bg-sky-400"
      />

      {/* Tech color accent bar */}
      <div
        className="absolute inset-y-2 left-0 w-1 rounded-r-full"
        style={{ backgroundColor: tech.dotColor }}
      />

      <div className="flex items-center justify-between gap-2 pl-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className={cn('h-2 w-2 shrink-0 rounded-full', ciDot)} />
          <span className="truncate text-xs font-semibold text-slate-100">
            {repo.key}
          </span>
        </div>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation()
            onFocus(repo.key)
          }}
          title="Filter entire dashboard to this package tree"
          className="rounded p-0.5 text-slate-500 opacity-0 transition hover:bg-white/10 hover:text-sky-300 group-hover:opacity-100"
        >
          <Network className="h-3.5 w-3.5" />
        </button>
      </div>

      <div className="mt-1.5 flex items-center justify-between gap-2 pl-1.5 font-mono text-[10px]">
        <span className="truncate text-slate-400">
          {repo.latestRelease?.tagName ?? 'no release'}
        </span>
        <div className="flex items-center gap-1.5">
          {(repo.unreleasedCommits ?? 0) > 0 && (
            <span className="rounded bg-amber-500/20 px-1 py-0.2 font-semibold text-amber-300">
              +{repo.unreleasedCommits}
              {repo.unreleasedCapped ? '+' : ''}
            </span>
          )}
          {repo.openPrCount > 0 && (
            <span className="rounded bg-violet-500/20 px-1 py-0.2 text-violet-300">
              {repo.openPrCount} PR
            </span>
          )}
        </div>
      </div>

      <div className="mt-1 flex items-center justify-between pl-1.5 font-mono text-[9px] text-slate-500">
        <span>{tech.short}</span>
        <span>
          {repo.requiredDeps.length}↓ · {repo.usedBy.length}↑
        </span>
      </div>
    </div>
  )
}

const nodeTypes = {
  repoNode: RepoGraphNode,
}

interface DepGraphViewProps {
  repos: RepoRecord[]
  selectedRepoKey: string | undefined
  focusedRepoKey: string | undefined
  onSelectRepo: (repoKey: string) => void
  onFocusTree: (repoKey: string) => void
}

export function DepGraphView({
  repos,
  selectedRepoKey,
  focusedRepoKey,
  onSelectRepo,
  onFocusTree,
}: DepGraphViewProps) {
  const [showOptional, setShowOptional] = useState(false)
  const [hideIsolated, setHideIsolated] = useState(true)

  const visibleRepos = useMemo(() => {
    const keySet = new Set(repos.map((r) => r.key))
    if (!hideIsolated) return repos
    const connected = repos.filter((r) => {
      const hasReq =
        r.requiredDeps.some((d) => keySet.has(d)) || r.usedBy.some((u) => keySet.has(u))
      const hasOpt =
        showOptional &&
        (r.optionalDeps.some((d) => keySet.has(d)) ||
          r.optionalUsedBy.some((u) => keySet.has(u)))
      return hasReq || hasOpt
    })
    return connected.length > 0 ? connected : repos
  }, [repos, hideIsolated, showOptional])

  const highlightKey = selectedRepoKey ?? focusedRepoKey

  const highlightedSet = useMemo(() => {
    if (!highlightKey) return null
    return getFocusedRepoKeys(visibleRepos, highlightKey, 'both', showOptional)
  }, [visibleRepos, highlightKey, showOptional])

  const { nodes, edges } = useMemo(() => {
    const positions = computeLayeredLayout(visibleRepos)
    const keySet = new Set(visibleRepos.map((r) => r.key))

    const flowNodes: Node<RepoNodeData>[] = visibleRepos.map((repo) => {
      const pos = positions.get(repo.key) ?? { x: 0, y: 0, layer: 0 }
      const isHighlighted = highlightedSet ? highlightedSet.has(repo.key) : false
      const isDimmed = highlightedSet ? !highlightedSet.has(repo.key) : false

      return {
        id: repo.key,
        type: 'repoNode',
        position: { x: pos.x, y: pos.y },
        data: {
          repo,
          isHighlighted,
          isDimmed,
          isSelected: selectedRepoKey === repo.key,
          onSelect: onSelectRepo,
          onFocus: onFocusTree,
        },
      }
    })

    const flowEdges: Edge[] = []
    for (const repo of visibleRepos) {
      // Edge flows left-to-right: dependency -> consumer (release order!)
      for (const dep of repo.requiredDeps) {
        if (!keySet.has(dep)) continue
        const inHighlight =
          !highlightedSet || (highlightedSet.has(dep) && highlightedSet.has(repo.key))
        flowEdges.push({
          id: `req:${dep}->${repo.key}`,
          source: dep,
          target: repo.key,
          type: 'smoothstep',
          animated: Boolean(highlightedSet && inHighlight),
          style: {
            stroke: inHighlight ? '#38bdf8' : '#334155',
            strokeWidth: inHighlight ? 1.8 : 1,
            opacity: inHighlight ? 0.85 : 0.15,
          },
          markerEnd: {
            type: MarkerType.ArrowClosed,
            color: inHighlight ? '#38bdf8' : '#334155',
            width: 14,
            height: 14,
          },
        })
      }

      if (showOptional) {
        for (const dep of repo.optionalDeps) {
          if (!keySet.has(dep)) continue
          const inHighlight =
            !highlightedSet || (highlightedSet.has(dep) && highlightedSet.has(repo.key))
          flowEdges.push({
            id: `opt:${dep}->${repo.key}`,
            source: dep,
            target: repo.key,
            type: 'smoothstep',
            style: {
              stroke: '#94a3b8',
              strokeDasharray: '4 4',
              strokeWidth: 1.2,
              opacity: inHighlight ? 0.5 : 0.08,
            },
          })
        }
      }
    }

    return { nodes: flowNodes, edges: flowEdges }
  }, [visibleRepos, highlightedSet, selectedRepoKey, showOptional, onSelectRepo, onFocusTree])

  return (
    <div className="relative h-[680px] overflow-hidden rounded-xl border border-white/8 bg-[#0c1018]">
      {/* Graph toolbar overlay */}
      <div className="absolute left-3 top-3 z-10 flex flex-wrap items-center gap-2 rounded-lg border border-white/10 bg-[#111622]/90 px-2.5 py-1.5 text-[11px] backdrop-blur">
        <span className="font-medium text-slate-300">
          {visibleRepos.length} nodes · {edges.length} edges
        </span>
        <span className="text-slate-600">|</span>
        <span className="text-slate-500">Flow: base libs → consumers (release order)</span>
        <span className="text-slate-600">|</span>
        <label className="flex cursor-pointer items-center gap-1.5 text-slate-300">
          <input
            type="checkbox"
            checked={hideIsolated}
            onChange={(e) => setHideIsolated(e.target.checked)}
            className="accent-sky-500"
          />
          Connected only
        </label>
        <label className="flex cursor-pointer items-center gap-1.5 text-slate-300">
          <input
            type="checkbox"
            checked={showOptional}
            onChange={(e) => setShowOptional(e.target.checked)}
            className="accent-sky-500"
          />
          Optional extras
        </label>
      </div>

      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        fitView
        fitViewOptions={{ padding: 0.18 }}
        minZoom={0.2}
        maxZoom={1.6}
        proOptions={{ hideAttribution: true }}
      >
        <Background color="#1e293b" gap={22} size={1} />
        <Controls />
        <MiniMap
          nodeColor={(n) => {
            const r = (n.data as RepoNodeData).repo
            if (r.ciState === 'FAILURE' || r.ciState === 'ERROR') return '#fb7185'
            if ((r.unreleasedCommits ?? 0) > 0) return '#fbbf24'
            return '#38bdf8'
          }}
          maskColor="rgba(11, 14, 20, 0.72)"
        />
      </ReactFlow>
    </div>
  )
}
