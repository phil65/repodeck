import { ArrowDown, ArrowUp } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { cn } from '../lib/utils'

export interface Column<T> {
  id: string
  label: ReactNode
  title?: string
  /** What it is sorted by; without it the column can't be sorted. Null comes last either way. */
  sortBy?: (row: T) => string | number | null
  cell: (row: T) => ReactNode
  /** The longest text of the row: it gets the space that is left and is cut off */
  isWide?: boolean
  isRight?: boolean
}

interface SortableTableProps<T> {
  rows: T[]
  columns: Array<Column<T>>
  rowKey: (row: T) => string
  initialSort?: { id: string; isDescending: boolean }
  activeKey?: string | null
  onActivate?: (row: T) => void
  /** The rows in the order they are shown, for the keyboard */
  onOrder?: (keys: string[]) => void
  empty: ReactNode
}

/** A dense table with a fixed header; a click on a column's name sorts by it. */
export function SortableTable<T>(props: SortableTableProps<T>) {
  const { rows, columns, rowKey, activeKey, onActivate, onOrder } = props
  const [sort, setSort] = useState(props.initialSort ?? null)
  const activeRow = useRef<HTMLTableRowElement | null>(null)

  const sorted = useMemo(() => {
    const sortBy = columns.find((c) => c.id === sort?.id)?.sortBy
    if (!sort || !sortBy) return rows
    const direction = sort.isDescending ? -1 : 1
    return rows
      .map((row) => ({ row, by: sortBy(row) }))
      .sort((a, b) => {
        if (a.by === null || b.by === null) return Number(a.by === null) - Number(b.by === null)
        const order =
          typeof a.by === 'number' && typeof b.by === 'number'
            ? a.by - b.by
            : String(a.by).localeCompare(String(b.by), undefined, { numeric: true })
        return order * direction
      })
      .map(({ row }) => row)
  }, [rows, columns, sort])

  const order = sorted.map(rowKey).join('\n')
  useEffect(() => {
    onOrder?.(order ? order.split('\n') : [])
  }, [order, onOrder])

  useEffect(() => {
    activeRow.current?.scrollIntoView({ block: 'nearest' })
  }, [activeKey])

  if (rows.length === 0) return <div className="p-4 text-xs text-slate-500">{props.empty}</div>

  return (
    <table className="w-full border-collapse text-left font-mono text-[11px]">
      <thead className="sticky top-0 z-10 bg-[#111622]">
        <tr>
          {columns.map((column) => {
            const isSorted = sort?.id === column.id
            const Arrow = sort?.isDescending ? ArrowDown : ArrowUp
            return (
              <th
                key={column.id}
                title={column.title}
                aria-sort={isSorted ? (sort.isDescending ? 'descending' : 'ascending') : undefined}
                className={cn(
                  'whitespace-nowrap border-b border-white/10 px-1.5 py-1 text-[10px] font-semibold text-slate-400',
                  column.isWide && 'w-full',
                  column.isRight && 'text-right',
                )}
              >
                {column.sortBy ? (
                  <button
                    type="button"
                    onClick={() => setSort({ id: column.id, isDescending: isSorted ? !sort.isDescending : false })}
                    className={cn('inline-flex items-center gap-0.5 hover:text-white', isSorted && 'text-sky-300')}
                  >
                    {column.label}
                    {isSorted && <Arrow className="h-2.5 w-2.5" />}
                  </button>
                ) : (
                  column.label
                )}
              </th>
            )
          })}
        </tr>
      </thead>
      <tbody>
        {sorted.map((row) => {
          const key = rowKey(row)
          const isActive = key === activeKey
          return (
            <tr
              key={key}
              ref={isActive ? activeRow : undefined}
              onClick={onActivate && (() => onActivate(row))}
              className={cn(
                'border-b border-white/[0.04]',
                onActivate && 'cursor-pointer',
                isActive ? 'bg-sky-500/20' : 'hover:bg-white/[0.04]',
              )}
            >
              {columns.map((column) => (
                <td
                  key={column.id}
                  className={cn(
                    'whitespace-nowrap px-1.5 py-[3px]',
                    column.isWide && 'max-w-0 truncate',
                    column.isRight && 'text-right tabular-nums',
                  )}
                >
                  {column.cell(row)}
                </td>
              ))}
            </tr>
          )
        })}
      </tbody>
    </table>
  )
}
