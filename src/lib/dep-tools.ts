import type { DepEcosystem, OutdatedDepEntry } from '../server/deps'

/** The command-line tool of each ecosystem, and what the dry-run and update buttons run. */
export const DEP_TOOLS: Record<DepEcosystem, { tool: string; dryRun: string; update: string }> = {
  pypi: { tool: 'uv', dryRun: 'uv lock --upgrade --dry-run', update: 'uv lock --upgrade' },
  crates: { tool: 'cargo', dryRun: 'cargo update --dry-run', update: 'cargo update' },
  npm: { tool: 'bun', dryRun: 'bun outdated', update: 'bun update' },
  blood: { tool: 'blood', dryRun: 'blood pkg update --dry-run', update: 'blood pkg update' },
}

/** Whether the manifest's version limit can be raised by a button, not only by hand. */
export function canRaiseLimit(dep: Pick<OutdatedDepEntry, 'constrained' | 'ecosystem' | 'group'>): boolean {
  return dep.constrained && dep.ecosystem !== 'blood' && !(dep.ecosystem === 'pypi' && dep.group === 'optional')
}
