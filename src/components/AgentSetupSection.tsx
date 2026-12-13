import { useQuery } from '@tanstack/react-query'
import { BookOpen, ChevronDown, ChevronRight, Loader2, TriangleAlert } from 'lucide-react'
import { useState } from 'react'
import type { ReactNode } from 'react'
import { getAgentSetupFile } from '../functions/agent-setup'
import type { AgentSetup } from '../lib/types'

/** AGENTS.md, skills, MCP servers and plan files of a repo; Markdown files open in place. */
export function AgentSetupSection({ repoKey, setup }: { repoKey: string; setup: AgentSetup }) {
  const { instructions, skills, mcpServers, plans, warnings } = setup
  return (
    <section className="space-y-2">
      <h3 className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-emerald-300">
        <BookOpen className="h-3.5 w-3.5" />
        Agent Setup
      </h3>
      {warnings.map((w) => (
        <p key={w} className="flex items-start gap-1.5 text-[11px] text-amber-300">
          <TriangleAlert className="mt-0.5 h-3 w-3 shrink-0" />
          {w}
        </p>
      ))}
      <Group label="Instructions" show={instructions.length > 0}>
        {instructions.map((f) => (
          <FileRow
            key={f.path}
            repoKey={repoKey}
            path={f.path}
            note={f.linkTo ? `→ ${f.linkTo}` : `${f.lines} lines`}
          />
        ))}
      </Group>
      <Group label="Skills" show={skills.length > 0}>
        {skills.map((s) => (
          <FileRow
            key={s.path}
            repoKey={repoKey}
            path={s.path}
            title={s.name}
            note={s.locations.join(' + ')}
            description={s.description}
          />
        ))}
      </Group>
      <Group label="MCP servers (.mcp.json)" show={mcpServers.length > 0}>
        {mcpServers.map((s) => (
          <div key={s.name} className="flex items-center justify-between gap-2 px-3 py-1.5">
            <span className="truncate font-mono text-slate-200">{s.name}</span>
            <span className="shrink-0 font-mono text-[10px] text-slate-500">
              {s.transport}
              {s.target && ` · ${s.target}`}
            </span>
          </div>
        ))}
      </Group>
      <Group label="Plans" show={plans.length > 0}>
        {plans.map((f) => (
          <FileRow
            key={f.path}
            repoKey={repoKey}
            path={f.path}
            note={f.linkTo ? `→ ${f.linkTo}` : `${f.lines} lines`}
          />
        ))}
      </Group>
    </section>
  )
}

function Group({ label, show, children }: { label: string; show: boolean; children: ReactNode }) {
  if (!show) return null
  return (
    <div>
      <span className="text-[10px] text-slate-500">{label}</span>
      <div className="mt-1 divide-y divide-white/6 overflow-hidden rounded-lg border border-white/8 bg-[#111622]">
        {children}
      </div>
    </div>
  )
}

function FileRow({
  repoKey,
  path,
  title = path,
  note,
  description,
}: {
  repoKey: string
  path: string
  title?: string
  note: string
  description?: string | null
}) {
  const [open, setOpen] = useState(false)
  const file = useQuery({
    queryKey: ['agent-setup-file', repoKey, path],
    queryFn: () => getAgentSetupFile({ data: { repoKey, path } }),
    enabled: open,
  })
  const Chevron = open ? ChevronDown : ChevronRight
  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex w-full items-start gap-1.5 px-3 py-1.5 text-left hover:bg-white/[0.03]"
      >
        <Chevron className="mt-0.5 h-3 w-3 shrink-0 text-slate-500" />
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline justify-between gap-2">
            <span className="truncate font-mono text-slate-200">{title}</span>
            <span className="shrink-0 font-mono text-[10px] text-slate-500">{note}</span>
          </span>
          {description && (
            <span className="mt-0.5 line-clamp-2 block text-[11px] text-slate-400">
              {description}
            </span>
          )}
        </span>
      </button>
      {open && (
        <div className="max-h-96 overflow-auto border-t border-white/6 bg-[#0b0e14] px-3 py-2">
          {file.isPending ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin text-slate-500" />
          ) : file.error ? (
            <p className="text-rose-300">{file.error.message}</p>
          ) : (
            <pre className="whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-slate-300">
              {file.data}
            </pre>
          )}
        </div>
      )}
    </div>
  )
}
