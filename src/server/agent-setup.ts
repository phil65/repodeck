import fs from 'node:fs/promises'
import path from 'node:path'
import { parse as parseYaml } from 'yaml'
import type { AgentMcpServer, AgentSetup, AgentSetupFile, AgentSkill } from '../lib/types'
import { resolveRepoLocalPath } from './workspaces'

/**
 * The agent files a repo carries by convention: `AGENTS.md`, skills, `.mcp.json` and plan files.
 * Only what most agents share; settings of a single agent are left out on purpose.
 */

/** Any of these makes Claude Code skip `AGENTS.md` (https://code.claude.com/docs/en/memory#agents-md). */
const CLAUDE_FILES = ['CLAUDE.md', '.claude/CLAUDE.md', 'CLAUDE.local.md']
const PLAN_FILE = /(^|_)(TODO|STATUS|PLAN|ROADMAP|BACKLOG|SPEC)\.md$/i
const SHARED_SKILLS = '.agents/skills'
const CLAUDE_SKILLS = '.claude/skills'
/** `skills/` holds skills a repo publishes for others, it is not read by agents working in the repo. */
const SKILL_DIRS = [SHARED_SKILLS, CLAUDE_SKILLS, 'skills']
const MAX_FILE_BYTES = 512 * 1024

/**
 * Reads a file of the repo, or null if it is missing or too large. Links must stay in the repo and
 * keep the file type, so `TODO.md -> .env` is not served as Markdown.
 */
export async function readRepoFile(
  repoPath: string,
  relPath: string,
): Promise<{ text: string; realRelPath: string } | null> {
  try {
    const root = await fs.realpath(repoPath)
    const real = await fs.realpath(path.join(root, relPath))
    const realRelPath = path.relative(root, real)
    if (realRelPath.startsWith('..') || path.isAbsolute(realRelPath)) return null
    if (path.extname(real).toLowerCase() !== path.extname(relPath).toLowerCase()) return null
    const stat = await fs.stat(real)
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null
    return { text: await fs.readFile(real, 'utf8'), realRelPath }
  } catch {
    return null
  }
}

async function listDir(dir: string): Promise<string[]> {
  return (await fs.readdir(dir).catch(() => [])).sort()
}

function toSetupFile(
  relPath: string,
  file: { text: string; realRelPath: string },
): AgentSetupFile {
  return {
    path: relPath,
    lines: file.text.trimEnd().split('\n').length,
    linkTo: file.realRelPath === path.normalize(relPath) ? null : file.realRelPath,
  }
}

function skillDescription(text: string): string | null {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1]
  if (!frontmatter) return null
  try {
    const description = parseYaml(frontmatter)?.description
    return typeof description === 'string' ? description.trim() : null
  } catch {
    // Often an unquoted colon; still show the skill, with the raw line.
    return /^description:[ \t]*(.+)$/m.exec(frontmatter)?.[1]?.trim() ?? null
  }
}

async function scanSkills(repoPath: string): Promise<AgentSkill[]> {
  const found: Array<AgentSkill & { text: string }> = []
  for (const dir of SKILL_DIRS) {
    for (const name of await listDir(path.join(repoPath, dir))) {
      const relPath = `${dir}/${name}/SKILL.md`
      const file = await readRepoFile(repoPath, relPath)
      if (!file) continue
      const same = found.find((s) => s.name === name && s.text === file.text)
      if (same) same.locations.push(dir)
      else {
        found.push({
          name,
          description: skillDescription(file.text),
          path: relPath,
          locations: [dir],
          text: file.text,
        })
      }
    }
  }
  return found.map(({ text: _, ...skill }) => skill)
}

/** Names, transport and target only: args, env, headers and URL paths can contain secrets. */
function parseMcpServers(text: string): AgentMcpServer[] {
  const servers = JSON.parse(text)?.mcpServers
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) throw new Error('no "mcpServers" object')
  return Object.entries(servers as Record<string, any>).map(([name, cfg]) => {
    if (typeof cfg?.url === 'string') {
      const target = URL.canParse(cfg.url) ? new URL(cfg.url).host : null
      return { name, transport: typeof cfg.type === 'string' ? cfg.type : 'http', target }
    }
    const command = typeof cfg?.command === 'string' ? cfg.command.trim().split(/\s+/)[0] : ''
    return { name, transport: 'stdio', target: command ? path.basename(command) : null }
  })
}

/** True if the Claude file `relPath` imports the root `AGENTS.md`; paths are relative to that file. */
function importsAgentsMd(relPath: string, text: string): boolean {
  return [...text.matchAll(/(?:^|\s)@([\w./-]*AGENTS\.md)\b/g)].some(
    (m) => path.posix.join(path.posix.dirname(relPath), m[1]!) === 'AGENTS.md',
  )
}

export async function scanAgentSetup(repoPath: string): Promise<AgentSetup> {
  const warnings: string[] = []

  const agentsMd = await readRepoFile(repoPath, 'AGENTS.md')
  const instructions = agentsMd ? [toSetupFile('AGENTS.md', agentsMd)] : []
  const claudeFiles: string[] = []
  let claudeSeesAgentsMd = false
  for (const relPath of CLAUDE_FILES) {
    const file = await readRepoFile(repoPath, relPath)
    if (!file) continue
    instructions.push(toSetupFile(relPath, file))
    claudeFiles.push(relPath)
    claudeSeesAgentsMd ||= file.text === agentsMd?.text || importsAgentsMd(relPath, file.text)
  }
  if (!agentsMd) {
    warnings.push(
      claudeFiles.length > 0
        ? `No AGENTS.md: most agents don't read ${claudeFiles.join(', ')}`
        : 'No AGENTS.md',
    )
  } else if (claudeFiles.length > 0 && !claudeSeesAgentsMd) {
    warnings.push(`Claude Code reads ${claudeFiles.join(', ')} instead of AGENTS.md`)
  }

  const skills = await scanSkills(repoPath)
  const namesIn = (dir: string) => skills.filter((s) => s.locations.includes(dir)).map((s) => s.name)
  const shared = namesIn(SHARED_SKILLS)
  const claude = namesIn(CLAUDE_SKILLS)
  const sharedOnly = shared.filter((name) => !claude.includes(name))
  if (sharedOnly.length > 0) {
    warnings.push(`Not in ${CLAUDE_SKILLS}, so Claude Code misses: ${sharedOnly.join(', ')}`)
  }
  const claudeOnly = claude.filter((name) => !shared.includes(name))
  if (claudeOnly.length > 0) {
    warnings.push(`Not in ${SHARED_SKILLS}, so some agents miss: ${claudeOnly.join(', ')}`)
  }
  // Equal copies and links are one entry; a name in both folders with two entries has two versions.
  const differing = skills
    .filter((s) => s.locations.includes(SHARED_SKILLS) && !s.locations.includes(CLAUDE_SKILLS))
    .map((s) => s.name)
    .filter((name) => claude.includes(name))
  if (differing.length > 0) {
    warnings.push(`Differs between ${SHARED_SKILLS} and ${CLAUDE_SKILLS}: ${differing.join(', ')}`)
  }

  let mcpServers: AgentMcpServer[] = []
  const mcpJson = await readRepoFile(repoPath, '.mcp.json')
  if (mcpJson) {
    try {
      mcpServers = parseMcpServers(mcpJson.text)
    } catch {
      // The parser's message can quote the file, so it is not repeated here.
      warnings.push('.mcp.json could not be read: it needs valid JSON with an "mcpServers" object')
    }
  }

  const plans: AgentSetupFile[] = []
  for (const dir of ['', 'docs/']) {
    for (const name of await listDir(path.join(repoPath, dir))) {
      if (!PLAN_FILE.test(name)) continue
      const file = await readRepoFile(repoPath, dir + name)
      if (file) plans.push(toSetupFile(dir + name, file))
    }
  }

  return { instructions, skills, mcpServers, plans, warnings }
}

/** Text of one of the Markdown files `scanAgentSetup` lists; nothing else in the repo is served. */
export async function readAgentSetupFile(repoKey: string, relPath: string): Promise<string> {
  const repoPath = await resolveRepoLocalPath(repoKey)
  if (!repoPath) throw new Error(`Repo "${repoKey}" is not in the workspace`)
  const setup = await scanAgentSetup(repoPath)
  const listed = [...setup.instructions, ...setup.skills, ...setup.plans]
  const file = listed.some((f) => f.path === relPath)
    ? await readRepoFile(repoPath, relPath)
    : null
  if (!file) throw new Error(`"${relPath}" is not an agent file of ${repoKey}`)
  return file.text
}
