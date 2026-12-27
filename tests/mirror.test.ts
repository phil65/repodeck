import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { normalizeRemoteUrl, selectMirrorTargets, syncSingleRepo } from '../src/server/mirror'
import { scanWorkspace } from '../src/server/workspace'
import type { MirrorCandidateRepo } from '../src/server/mirror'

function makeRepo(
  overrides: Partial<MirrorCandidateRepo> & { host: string; owner: string; name: string },
): MirrorCandidateRepo {
  const fullName = overrides.fullName ?? `${overrides.owner}/${overrides.name}`
  return {
    canonicalKey: `${overrides.host}/${fullName}`.toLowerCase(),
    host: overrides.host,
    owner: overrides.owner,
    name: overrides.name,
    fullName,
    url: overrides.url ?? `https://${overrides.host}/${fullName}`,
    isArchived: overrides.isArchived ?? false,
    defaultBranch: overrides.defaultBranch ?? 'main',
  }
}

describe('mirror target selection (#100)', () => {
  test('keeps repos with duplicate short names across accounts and assigns flat collision-free folder names', () => {
    const targets = selectMirrorTargets(
      [
        {
          tokenEnv: 'GH_TOKEN_A',
          repos: [
            makeRepo({ host: 'github.com', owner: 'orgA', name: 'docs' }),
            makeRepo({ host: 'github.com', owner: 'orgA', name: 'unique-app' }),
          ],
        },
        {
          tokenEnv: 'CB_TOKEN_B',
          repos: [makeRepo({ host: 'codeberg.org', owner: 'orgB', name: 'docs' })],
        },
      ],
      new Set(),
    )

    expect(targets.map((t) => [t.canonicalKey, t.folderName])).toEqual([
      ['github.com/orga/docs', 'orgA--docs'],
      ['github.com/orga/unique-app', 'unique-app'],
      ['codeberg.org/orgb/docs', 'orgB--docs'],
    ])
    for (const t of targets) {
      expect(t.folderName.includes('/')).toBe(false)
      expect(t.folderName.startsWith('.')).toBe(false)
    }
  })

  test('disambiguates identical owner/repo across hosts and avoids colliding with literal owner--name repos', () => {
    const targets = selectMirrorTargets(
      [
        {
          repos: [
            makeRepo({ host: 'github.com', owner: 'phil65', name: 'foo' }),
            makeRepo({ host: 'github.com', owner: 'orgA', name: 'docs' }),
            makeRepo({ host: 'github.com', owner: 'orgC', name: 'orgA--docs' }),
          ],
        },
        {
          repos: [
            makeRepo({ host: 'codeberg.org', owner: 'phil65', name: 'foo' }),
            makeRepo({ host: 'codeberg.org', owner: 'orgB', name: 'docs' }),
          ],
        },
      ],
      new Set(),
    )

    const byKey = new Map(targets.map((t) => [t.canonicalKey, t.folderName]))
    expect(byKey.get('github.com/phil65/foo')).toBe('github.com--phil65--foo')
    expect(byKey.get('codeberg.org/phil65/foo')).toBe('codeberg.org--phil65--foo')
    expect(byKey.get('github.com/orgc/orga--docs')).toBe('orgA--docs')
    expect(byKey.get('github.com/orga/docs')).toBe('github.com--orgA--docs')
    expect(byKey.get('codeberg.org/orgb/docs')).toBe('orgB--docs')
    expect(new Set([...byKey.values()].map((n) => n.toLowerCase())).size).toBe(5)
  })

  test('respects host-qualified hidden keys without hiding the other host', () => {
    const accounts = [
      { repos: [makeRepo({ host: 'github.com', owner: 'phil65', name: 'foo' })] },
      { repos: [makeRepo({ host: 'codeberg.org', owner: 'phil65', name: 'foo' })] },
    ]

    const hideCodeberg = selectMirrorTargets(accounts, new Set(['codeberg.org/phil65/foo']))
    expect(hideCodeberg.map((t) => t.canonicalKey)).toEqual(['github.com/phil65/foo'])

    const hideGithubBare = selectMirrorTargets(accounts, new Set(['phil65/foo']))
    expect(hideGithubBare.map((t) => t.canonicalKey)).toEqual(['codeberg.org/phil65/foo'])

    const hideGithubQualified = selectMirrorTargets(accounts, new Set(['github.com/phil65/foo']))
    expect(hideGithubQualified.map((t) => t.canonicalKey)).toEqual(['codeberg.org/phil65/foo'])
  })

  test('deduplicates identical canonicalKey and skips archived repos', () => {
    const targets = selectMirrorTargets(
      [
        {
          repos: [
            makeRepo({ host: 'github.com', owner: 'phil65', name: 'old', isArchived: true }),
            makeRepo({ host: 'github.com', owner: 'phil65', name: 'live' }),
          ],
        },
        {
          repos: [makeRepo({ host: 'github.com', owner: 'phil65', name: 'live' })],
        },
      ],
      new Set(),
    )
    expect(targets.map((t) => t.canonicalKey)).toEqual(['github.com/phil65/live'])
  })

  test('normalizeRemoteUrl treats trailing slashes, .git suffix, and host/path case uniformly', () => {
    expect(normalizeRemoteUrl('https://GitHub.com/OrgA/App.git')).toBe(
      normalizeRemoteUrl('https://github.com/orga/app/'),
    )
    expect(normalizeRemoteUrl('https://github.com/orgA/app.git')).not.toBe(
      normalizeRemoteUrl('https://github.com/orgB/app.git'),
    )
  })
})

describe('syncSingleRepo origin verification (#100)', () => {
  let tmp = ''

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'repodeck-mirror-test-'))
  })

  afterEach(async () => {
    await fs.rm(tmp, { recursive: true, force: true })
  })

  async function createBareRepo(name: string, fileName: string, content: string): Promise<string> {
    const bareDir = path.join(tmp, `${name}.git`)
    const workDir = path.join(tmp, `${name}-work`)
    execFileSync('git', ['init', '-q', '--bare', bareDir])
    await fs.mkdir(workDir, { recursive: true })
    const git = (...args: string[]) =>
      execFileSync('git', args, {
        cwd: workDir,
        encoding: 'utf8',
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 'Test',
          GIT_AUTHOR_EMAIL: 'test@example.com',
          GIT_COMMITTER_NAME: 'Test',
          GIT_COMMITTER_EMAIL: 'test@example.com',
        },
      })
    git('init', '-q', '-b', 'main')
    await fs.writeFile(path.join(workDir, fileName), content)
    git('add', '.')
    git('commit', '-q', '-m', 'init')
    git('remote', 'add', 'origin', bareDir)
    git('push', '-q', '-u', 'origin', 'main')
    return `file://${bareDir}`
  }

  test('updates when origin matches and re-clones cleanly when existing folder points to a different origin', async () => {
    const mirrorRoot = path.join(tmp, 'mirror')
    await fs.mkdir(mirrorRoot, { recursive: true })

    const orgAUrl = await createBareRepo('orgA-app', 'origin.txt', 'from-orgA\n')
    const orgBUrl = await createBareRepo('orgB-app', 'origin.txt', 'from-orgB\n')

    expect(await syncSingleRepo(mirrorRoot, 'app', orgAUrl, undefined, 'main')).toBe('cloned')
    expect(await fs.readFile(path.join(mirrorRoot, 'app', 'origin.txt'), 'utf8')).toBe('from-orgA\n')

    // Same origin updates in place
    expect(await syncSingleRepo(mirrorRoot, 'app', orgAUrl, undefined, 'main')).toBe('updated')
    expect(await fs.readFile(path.join(mirrorRoot, 'app', 'origin.txt'), 'utf8')).toBe('from-orgA\n')

    // Reusing the same folder for a different origin re-clones instead of fetching the wrong remote
    expect(await syncSingleRepo(mirrorRoot, 'app', orgBUrl, undefined, 'main')).toBe('cloned')
    expect(await fs.readFile(path.join(mirrorRoot, 'app', 'origin.txt'), 'utf8')).toBe('from-orgB\n')
    const actualOrigin = execFileSync('git', ['-C', path.join(mirrorRoot, 'app'), 'remote', 'get-url', 'origin'], {
      encoding: 'utf8',
    }).trim()
    expect(normalizeRemoteUrl(actualOrigin)).toBe(normalizeRemoteUrl(orgBUrl))
  })

  test('disambiguated depth-1 mirror folders are all discovered by scanWorkspaces', async () => {
    const mirrorRoot = path.join(tmp, 'mirror-scan')
    await fs.mkdir(mirrorRoot, { recursive: true })

    const targets = selectMirrorTargets(
      [
        { repos: [makeRepo({ host: 'github.com', owner: 'orgA', name: 'docs' })] },
        { repos: [makeRepo({ host: 'codeberg.org', owner: 'orgB', name: 'docs' })] },
      ],
      new Set(),
    )

    for (const t of targets) {
      const bare = await createBareRepo(t.folderName, 'README.md', `${t.canonicalKey}\n`)
      expect(await syncSingleRepo(mirrorRoot, t.folderName, bare, undefined, 'main')).toBe('cloned')
      // Point origin to the forge HTTPS URL as a real forge clone would have
      execFileSync('git', [
        '-C',
        path.join(mirrorRoot, t.folderName),
        'remote',
        'set-url',
        'origin',
        `${t.repoUrl}.git`,
      ])
    }

    const scanned = await scanWorkspace([mirrorRoot], null)
    expect(scanned.repos.map((r) => r.canonicalKey).sort()).toEqual(['codeberg.org/orgb/docs', 'github.com/orga/docs'])
  })
})
