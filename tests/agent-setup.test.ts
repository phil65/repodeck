import { afterEach, beforeEach, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { saveAccounts } from '../src/server/accounts'
import { readAgentSetupFile, scanAgentSetup } from '../src/server/agent-setup'

const KEYS = ['REPODECK_CACHE_DIR', 'REPODECK_ROOT']
const origEnv = KEYS.map((key) => [key, process.env[key]] as const)
let tmp = ''
let repo = ''

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'repodeck-agents-'))
  repo = path.join(tmp, 'ws', 'app')
  await fs.mkdir(repo, { recursive: true })
})

afterEach(async () => {
  for (const [key, value] of origEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  await fs.rm(tmp, { recursive: true, force: true })
})

async function write(relPath: string, text: string) {
  const file = path.join(repo, relPath)
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, text)
}

const warnings = async () => (await scanAgentSetup(repo)).warnings

test('warns only when agents get nothing or different instructions', async () => {
  expect(await warnings()).toEqual(['No AGENTS.md'])
  await write('CLAUDE.md', 'Claude only')
  expect(await warnings()).toEqual(["No AGENTS.md: most agents don't read CLAUDE.md"])
  await write('AGENTS.md', 'Shared\nrules\n')
  expect(await warnings()).toEqual(['Claude Code reads CLAUDE.md instead of AGENTS.md'])
  await write('CLAUDE.md', 'See AGENTS.md for the rules')
  expect(await warnings()).toEqual(['Claude Code reads CLAUDE.md instead of AGENTS.md'])
  await write('CLAUDE.md', '# Claude\n\n@AGENTS.md\n')
  expect(await warnings()).toEqual([])
  await fs.rm(path.join(repo, 'CLAUDE.md'))
  await fs.symlink('AGENTS.md', path.join(repo, 'CLAUDE.md'))
  const setup = await scanAgentSetup(repo)
  expect(setup.warnings).toEqual([])
  expect(setup.instructions).toEqual([
    { path: 'AGENTS.md', lines: 2, linkTo: null },
    { path: 'CLAUDE.md', lines: 2, linkTo: 'AGENTS.md' },
  ])
  // Claude Code loads all its files together, so one that brings in AGENTS.md is enough.
  await write('CLAUDE.local.md', 'port 5433')
  expect(await warnings()).toEqual([])
})

test('resolves imports relative to the importing file', async () => {
  await write('AGENTS.md', 'Shared')
  await write('.claude/CLAUDE.md', '@AGENTS.md')
  expect(await warnings()).toEqual(['Claude Code reads .claude/CLAUDE.md instead of AGENTS.md'])
  await write('.claude/CLAUDE.md', '@../AGENTS.md')
  expect(await warnings()).toEqual([])
})

test('lists skills with their locations and flags the ones some agents miss', async () => {
  await write('AGENTS.md', 'x')
  await write('.agents/skills/shared/SKILL.md', '---\nname: shared\ndescription: >-\n  Two\n  lines\n---\n')
  await write('.agents/skills/linked/SKILL.md', '---\ndescription: Use when: always\n---\n')
  await write('.claude/skills/claude/SKILL.md', 'no frontmatter')
  await fs.symlink('../../.agents/skills/linked', path.join(repo, '.claude/skills/linked'))
  await write('skills/published/SKILL.md', '---\ndescription: For others\n---\n')

  const setup = await scanAgentSetup(repo)
  expect(setup.skills.map((s) => [s.name, s.description, s.locations])).toEqual([
    ['linked', 'Use when: always', ['.agents/skills', '.claude/skills']],
    ['shared', 'Two lines', ['.agents/skills']],
    ['claude', null, ['.claude/skills']],
    ['published', 'For others', ['skills']],
  ])
  expect(setup.warnings).toEqual([
    'Not in .claude/skills, so Claude Code misses: shared',
    'Not in .agents/skills, so some agents miss: claude',
  ])

  await write('.claude/skills/shared/SKILL.md', 'stale copy')
  const copied = await scanAgentSetup(repo)
  expect(copied.warnings).toEqual([
    'Not in .agents/skills, so some agents miss: claude',
    'Differs between .agents/skills and .claude/skills: shared',
  ])
  expect(copied.skills.map((s) => s.path)).toContain('.claude/skills/shared/SKILL.md')
})

test('never exposes secrets from .mcp.json', async () => {
  await write('AGENTS.md', 'x')
  await write(
    '.mcp.json',
    JSON.stringify({
      mcpServers: {
        local: { command: '/opt/bin/tool --key SECRET', args: ['SECRET'], env: { KEY: 'SECRET' } },
        remote: { type: 'http', url: 'https://u:SECRET@mcp.example.com/SECRET?k=SECRET', headers: { a: 'SECRET' } },
      },
    }),
  )
  const setup = await scanAgentSetup(repo)
  expect(setup.mcpServers).toEqual([
    { name: 'local', transport: 'stdio', target: 'tool' },
    { name: 'remote', transport: 'http', target: 'mcp.example.com' },
  ])
  await write('.mcp.json', '{ SECRET')
  const broken = await scanAgentSetup(repo)
  expect(broken.warnings).toHaveLength(1)
  await write('.mcp.json', '{"mcpServers": [{"command": "npx"}]}')
  expect((await scanAgentSetup(repo)).warnings).toEqual(broken.warnings)
  expect(JSON.stringify([setup, broken])).not.toContain('SECRET')
})

test('finds plan files and serves only listed files inside the repo', async () => {
  process.env.REPODECK_CACHE_DIR = path.join(tmp, 'cache')
  process.env.REPODECK_ROOT = path.join(tmp, 'ws')
  execFileSync('git', ['init', '-q'], { cwd: repo })
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/app.git'], { cwd: repo })
  await saveAccounts([])
  await write('AGENTS.md', 'rules')
  await write('CLAUDE_CODE_BACKLOG.md', 'x')
  await write('docs/roadmap.md', 'x')
  await write('docs/planning.md', 'x')
  await write('.env', 'SECRET')
  await write('.mcp.json', '{"mcpServers":{}}')
  await fs.writeFile(path.join(tmp, 'outside.md'), 'SECRET')
  await fs.symlink(path.join(tmp, 'outside.md'), path.join(repo, 'TODO.md'))
  await fs.symlink('.env', path.join(repo, 'STATUS.md'))

  const setup = await scanAgentSetup(repo)
  expect(setup.plans.map((f) => f.path)).toEqual(['CLAUDE_CODE_BACKLOG.md', 'docs/roadmap.md'])
  expect(await readAgentSetupFile('acme/app', 'AGENTS.md')).toBe('rules')
  for (const refused of ['.env', '.mcp.json', 'TODO.md', 'STATUS.md', '../../outside.md']) {
    await expect(readAgentSetupFile('acme/app', refused)).rejects.toThrow('not an agent file')
  }
})
