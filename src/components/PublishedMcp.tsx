import { Plug, TriangleAlert } from 'lucide-react'
import { cn } from '../lib/utils'
import type { PublishedMcpServer } from '../lib/types'

/** Marks a repo that provides an MCP server; amber if its `server.json` needs a look. */
export function McpBadge({ server }: { server: PublishedMcpServer }) {
  const lines = [
    server.title ?? server.name,
    server.description,
    ...server.endpoints.map((e) => [e.target, e.transport].filter(Boolean).join(' · ')),
    server.problem,
  ]
  return (
    <span
      title={lines.filter(Boolean).join('\n')}
      className={cn(
        'inline-flex shrink-0 items-center gap-0.5 rounded px-1 text-[9px] font-medium',
        server.problem ? 'bg-amber-500/15 text-amber-300' : 'bg-sky-500/15 text-sky-300',
      )}
    >
      <Plug className="h-2.5 w-2.5" />
      MCP
    </span>
  )
}

export function PublishedMcpSection({ server }: { server: PublishedMcpServer }) {
  return (
    <section className="space-y-2">
      <h3 className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-sky-300">
        <Plug className="h-3.5 w-3.5" />
        Provides an MCP Server
      </h3>
      {server.problem && (
        <p className="flex items-start gap-1.5 text-[11px] text-amber-300">
          <TriangleAlert className="mt-0.5 h-3 w-3 shrink-0" />
          {server.problem}
        </p>
      )}
      {server.name && (
        <div className="space-y-1 rounded-lg border border-white/8 bg-[#111622] px-3 py-2 text-[11px]">
          <div className="flex items-center justify-between gap-2 font-mono">
            <span className="truncate text-slate-200">{server.name}</span>
            <span className="shrink-0 text-[10px] text-slate-500">{server.version}</span>
          </div>
          {server.description && <p className="text-slate-400">{server.description}</p>}
          {server.endpoints.map((e, i) => (
            <div key={i} className="font-mono text-[10px] text-slate-500">
              {[e.target, e.transport].filter(Boolean).join(' · ')}
            </div>
          ))}
        </div>
      )}
    </section>
  )
}
