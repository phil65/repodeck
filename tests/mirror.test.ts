import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { listMirrorFolders, normalizeRemoteUrl, selectMirrorTargets, syncSingleRepo } from '../src/server/mirror'
import { scanWorkspace } from '../src/server/workspace'
import type { HiddenRepo } from '../src/lib/hidden-repos'
import type { MirrorCandidateRepo, MirrorFolder } from '../src/server/mirror'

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

  test('stops the mirror of the repo the dashboard shows as hidden, not of its namesake', () => {
    const accounts = [
      { repos: [makeRepo({ host: 'github.com', owner: 'phil65', name: 'foo' })] },
      { repos: [makeRepo({ host: 'codeberg.org', owner: 'phil65', name: 'foo' })] },
    ]
    const github = { folderName: 'github.com--phil65--foo', canonicalKey: 'github.com/phil65/foo' }
    const codeberg = { folderName: 'codeberg.org--phil65--foo', canonicalKey: 'codeberg.org/phil65/foo' }
    const mirrored = (hidden: HiddenRepo[], folders: MirrorFolder[]) =>
      selectMirrorTargets(accounts, hidden, folders).map((t) => t.canonicalKey)

    // An entry with the key alone: the dashboard gives it to the first folder, whatever the order of the accounts
    expect(mirrored(['phil65/foo'], [codeberg, github])).toEqual(['github.com/phil65/foo'])
    expect(mirrored(['phil65/foo'], [])).toEqual(['codeberg.org/phil65/foo'])

    // The short key moves to the codeberg repo as soon as only that one is cloned
    const hideGithub = [{ key: 'phil65/foo', repo: 'github.com/phil65/foo' }]
    for (const folders of [[], [codeberg], [codeberg, github]]) {
      expect(mirrored(hideGithub, folders)).toEqual(['codeberg.org/phil65/foo'])
    }
  })

  test('does not put a repo into the folder of a hidden one', () => {
    const targets = selectMirrorTargets(
      [
        {
          repos: [
            makeRepo({ host: 'github.com', owner: 'orgA', name: 'docs' }),
            makeRepo({ host: 'github.com', owner: 'orgB', name: 'docs' }),
          ],
        },
      ],
      ['orga/docs'],
      [{ folderName: 'docs', canonicalKey: 'github.com/orga/docs' }],
    )
    expect(targets.map((t) => [t.canonicalKey, t.folderName])).toEqual([['github.com/orgb/docs', 'orgB--docs']])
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
  test('a repo stays in its folder when another one with the same short name appears', async () => {
    const root = path.join(tmp, 'mirror-stay')
    await fs.mkdir(root, { recursive: true })
    const docsA = makeRepo({ host: 'github.com', owner: 'orgA', name: 'docs' })
    const docsB = makeRepo({ host: 'codeberg.org', owner: 'orgB', name: 'docs' })
    const bareUrls = new Map([
      [docsA.canonicalKey, await createBareRepo('docsA', 'v.txt', 'v1')],
      [docsB.canonicalKey, await createBareRepo('docsB', 'v.txt', 'other')],
    ])
    const sync = async (repos: MirrorCandidateRepo[]) => {
      for (const t of selectMirrorTargets([{ repos }], [], await listMirrorFolders(root))) {
        const origin = (url: string) =>
          execFileSync('git', ['-C', path.join(root, t.folderName), 'remote', 'set-url', 'origin', url])
        const bareUrl = bareUrls.get(t.canonicalKey)!
        if ((await fs.readdir(root)).includes(t.folderName)) origin(bareUrl)
        expect(await syncSingleRepo(root, t.folderName, bareUrl, undefined, 'main')).not.toBe('failed')
        origin(`${t.repoUrl}.git`) // as a clone from the forge has it
      }
    }

    await sync([docsA])
    const work = path.join(tmp, 'docsA-work')
    await fs.writeFile(path.join(work, 'v.txt'), 'v2')
    const author = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com']
    execFileSync('git', ['-C', work, ...author, 'commit', '-q', '-am', 'v2'])
    execFileSync('git', ['-C', work, 'push', '-q'])
    await sync([docsA, docsB])

    expect((await fs.readdir(root)).sort()).toEqual(['docs', 'orgB--docs'])
    const { repos } = await scanWorkspace([root], null)
    const scanned = repos.find((r) => r.canonicalKey === docsA.canonicalKey)!
    expect(await fs.readFile(path.join(scanned.localPath, 'v.txt'), 'utf8')).toBe('v2')
  })
})
