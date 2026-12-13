import type { GitCommitNode } from './git-types'

const LANE_COLORS = [
  '#38bdf8', // sky-400
  '#34d399', // emerald-400
  '#a78bfa', // violet-400
  '#fbbf24', // amber-400
  '#fb7185', // rose-400
  '#22d3ee', // cyan-400
  '#e879f9', // fuchsia-400
  '#fb923c', // orange-400
]

export interface GraphEdge {
  fromCol: number
  toCol: number
  color: string
}

export interface GraphRowLayout {
  oid: string
  col: number
  color: string
  isMerge: boolean
  /** Vertical / converging lines from top edge of row to the commit center */
  topEdges: GraphEdge[]
  /** Vertical / diverging lines from the commit center to the bottom edge of row */
  bottomEdges: GraphEdge[]
  /** Max lane count active on this row */
  laneCount: number
}

/**
 * Deterministic commit-graph lane layout (SmartGit / Git Graph style).
 * Walks commits top-to-bottom (newest -> oldest) and maintains a list of active
 * branch lanes tracking the next expected commit OID in each column.
 */
export function computeCommitGraphLayout(commits: GitCommitNode[]): {
  rows: GraphRowLayout[]
  maxLanes: number
} {
  interface LaneSlot {
    oid: string
    color: string
  }

  let lanes: Array<LaneSlot | null> = []
  let nextColorIdx = 0
  let maxLanes = 1

  const allocColor = () => {
    const c = LANE_COLORS[nextColorIdx % LANE_COLORS.length]
    nextColorIdx++
    return c
  }

  const findFreeLane = (arr: Array<LaneSlot | null>): number => {
    const idx = arr.findIndex((s) => s === null)
    return idx >= 0 ? idx : arr.length
  }

  const trimTrailingNulls = (arr: Array<LaneSlot | null>) => {
    while (arr.length > 0 && arr[arr.length - 1] === null) {
      arr.pop()
    }
  }

  const rows: GraphRowLayout[] = []

  for (const commit of commits) {
    const topEdges: GraphEdge[] = []
    const bottomEdges: GraphEdge[] = []

    // Find all existing lanes expecting this commit
    const matchingCols: number[] = []
    for (let i = 0; i < lanes.length; i++) {
      if (lanes[i]?.oid === commit.oid) {
        matchingCols.push(i)
      }
    }

    let col: number
    let color: string

    if (matchingCols.length > 0) {
      col = matchingCols[0]
      color = lanes[col]!.color
    } else {
      col = findFreeLane(lanes)
      color = allocColor()
      lanes[col] = { oid: commit.oid, color }
    }

    // Build top edges (everything entering this row from the previous row)
    for (let i = 0; i < lanes.length; i++) {
      const slot = lanes[i]
      if (!slot) continue
      if (slot.oid === commit.oid) {
        if (matchingCols.includes(i)) {
          topEdges.push({ fromCol: i, toCol: col, color: slot.color })
        }
      } else {
        topEdges.push({ fromCol: i, toCol: i, color: slot.color })
      }
    }

    // Clone lanes for the next row
    const nextLanes: Array<LaneSlot | null> = lanes.map((s) => (s ? { ...s } : null))

    // Clear all lanes that converged into this commit
    for (const mc of matchingCols) {
      nextLanes[mc] = null
    }
    if (matchingCols.length === 0) {
      nextLanes[col] = null
    }

    // Route parents out from `col`
    const parents = commit.parents
    if (parents.length > 0) {
      // First parent stays on `col` unless another lane already tracks it
      const firstParent = parents[0]
      const existingFirst = nextLanes.findIndex((s) => s?.oid === firstParent)
      if (existingFirst >= 0) {
        bottomEdges.push({ fromCol: col, toCol: existingFirst, color })
      } else {
        nextLanes[col] = { oid: firstParent, color }
        bottomEdges.push({ fromCol: col, toCol: col, color })
      }

      // Additional parents (merge commits) branch out to existing or free lanes
      for (let p = 1; p < parents.length; p++) {
        const parentOid = parents[p]
        const existingCol = nextLanes.findIndex((s) => s?.oid === parentOid)
        if (existingCol >= 0) {
          bottomEdges.push({
            fromCol: col,
            toCol: existingCol,
            color: nextLanes[existingCol]!.color,
          })
        } else {
          const newCol = findFreeLane(nextLanes)
          const branchColor = allocColor()
          nextLanes[newCol] = { oid: parentOid, color: branchColor }
          bottomEdges.push({ fromCol: col, toCol: newCol, color: branchColor })
        }
      }
    }

    // Pass-through bottom edges for untouched lanes
    for (let i = 0; i < lanes.length; i++) {
      const slot = lanes[i]
      if (!slot || slot.oid === commit.oid) continue
      bottomEdges.push({ fromCol: i, toCol: i, color: slot.color })
    }

    trimTrailingNulls(nextLanes)
    const rowLaneCount = Math.max(col + 1, lanes.length, nextLanes.length, 1)
    if (rowLaneCount > maxLanes) maxLanes = rowLaneCount

    rows.push({
      oid: commit.oid,
      col,
      color,
      isMerge: parents.length > 1,
      topEdges,
      bottomEdges,
      laneCount: rowLaneCount,
    })

    lanes = nextLanes
  }

  return { rows, maxLanes: Math.min(maxLanes, 12) }
}
