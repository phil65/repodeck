import type { FocusDirection, RepoRecord } from './types'

export function getReachable(startKey: string, adjacency: Map<string, string[]>): Set<string> {
  const visited = new Set<string>()
  const stack = [...(adjacency.get(startKey) ?? [])]
  while (stack.length > 0) {
    const next = stack.pop()!
    if (visited.has(next) || next === startKey) continue
    visited.add(next)
    for (const neighbor of adjacency.get(next) ?? []) {
      if (!visited.has(neighbor)) {
        stack.push(neighbor)
      }
    }
  }
  return visited
}

export function getFocusedRepoKeys(
  repos: RepoRecord[],
  focusKey: string,
  direction: FocusDirection,
  includeOptional = false,
): Set<string> {
  const depsMap = new Map<string, string[]>()
  const usersMap = new Map<string, string[]>()

  for (const r of repos) {
    depsMap.set(r.key, includeOptional ? [...r.requiredDeps, ...r.optionalDeps] : r.requiredDeps)
    usersMap.set(r.key, includeOptional ? [...r.usedBy, ...r.optionalUsedBy] : r.usedBy)
  }

  const result = new Set<string>([focusKey])
  if (direction === 'upstream' || direction === 'both') {
    for (const k of getReachable(focusKey, depsMap)) result.add(k)
  }
  if (direction === 'downstream' || direction === 'both') {
    for (const k of getReachable(focusKey, usersMap)) result.add(k)
  }
  return result
}

/** A dependency cycle among `keys` that needs nothing outside itself, sorted by key. */
function findLeadingCycle(keys: string[], byKey: Map<string, RepoRecord>): string[] {
  const left = new Set(keys)
  const deps = new Map(keys.map((k) => [k, byKey.get(k)!.requiredDeps.filter((d) => left.has(d))]))
  const needs = new Map(keys.map((k) => [k, getReachable(k, deps)]))
  const start = [...keys].sort().find((k) => [...needs.get(k)!].every((d) => needs.get(d)!.has(k)))
  return start === undefined ? [] : [start, ...needs.get(start)!].sort()
}

/**
 * Topological release order: leaves (libraries with fewest internal deps) first,
 * top-level applications (agentpool, contexter, etc.) last. The members of a dependency cycle
 * stand together, by key, between what they need and what needs them.
 */
export function topologicalReleaseOrder(repos: RepoRecord[]): RepoRecord[] {
  const byKey = new Map(repos.map((r) => [r.key, r]))
  const inDegree = new Map<string, number>()
  const dependents = new Map<string, string[]>()

  for (const r of repos) {
    const internalDeps = r.requiredDeps.filter((d) => byKey.has(d))
    inDegree.set(r.key, internalDeps.length)
    for (const d of internalDeps) {
      const list = dependents.get(d) ?? []
      list.push(r.key)
      dependents.set(d, list)
    }
  }

  const queue = repos
    .filter((r) => (inDegree.get(r.key) ?? 0) === 0)
    .map((r) => r.key)
    .sort()

  const ordered: RepoRecord[] = []
  const seen = new Set<string>()

  const release = (key: string) => {
    if (seen.has(key)) return
    seen.add(key)
    const rec = byKey.get(key)
    if (rec) ordered.push(rec)

    const nextKeys = (dependents.get(key) ?? []).slice().sort()
    for (const dep of nextKeys) {
      const deg = (inDegree.get(dep) ?? 1) - 1
      inDegree.set(dep, deg)
      if (deg <= 0 && !seen.has(dep)) {
        queue.push(dep)
      }
    }
  }

  while (seen.size < byKey.size) {
    if (queue.length > 0) {
      release(queue.shift()!)
      continue
    }
    // Everything left is in a cycle or needs one: release the cycle the others wait for
    const left = [...byKey.keys()].filter((k) => !seen.has(k))
    for (const key of findLeadingCycle(left, byKey)) release(key)
  }
  return ordered
}

export interface LayeredNodePosition {
  x: number
  y: number
  layer: number
}

/**
 * Deterministic left-to-right layered DAG layout.
 * Layer 0 = foundation libraries (no internal deps); rightmost layer = top-level apps.
 */
export function computeLayeredLayout(
  repos: RepoRecord[],
  nodeWidth = 228,
  nodeHeight = 84,
  colGap = 76,
  rowGap = 24,
): Map<string, LayeredNodePosition> {
  const byKey = new Map(repos.map((r) => [r.key, r]))
  const memo = new Map<string, number>()
  const visiting = new Set<string>()

  function getLayer(key: string): number {
    if (memo.has(key)) return memo.get(key)!
    if (visiting.has(key)) return 0
    visiting.add(key)
    const repo = byKey.get(key)
    const deps = (repo?.requiredDeps ?? []).filter((d) => byKey.has(d))
    const layer = deps.length === 0 ? 0 : 1 + Math.max(...deps.map((d) => getLayer(d)))
    visiting.delete(key)
    memo.set(key, layer)
    return layer
  }

  const columns = new Map<number, RepoRecord[]>()
  for (const r of repos) {
    const layer = getLayer(r.key)
    const list = columns.get(layer) ?? []
    list.push(r)
    columns.set(layer, list)
  }

  // Sort nodes inside each layer by number of connections (hubs near center/top) then name
  const positions = new Map<string, LayeredNodePosition>()
  const sortedLayers = [...columns.keys()].sort((a, b) => a - b)

  for (const layer of sortedLayers) {
    const col = columns.get(layer)!
    col.sort((a, b) => {
      const degDiff = b.usedBy.length + b.requiredDeps.length - (a.usedBy.length + a.requiredDeps.length)
      if (degDiff !== 0) return degDiff
      return a.key.localeCompare(b.key)
    })

    const totalHeight = col.length * nodeHeight + Math.max(0, col.length - 1) * rowGap
    const startY = -totalHeight / 2

    col.forEach((repo, idx) => {
      positions.set(repo.key, {
        x: layer * (nodeWidth + colGap),
        y: startY + idx * (nodeHeight + rowGap),
        layer,
      })
    })
  }

  return positions
}
