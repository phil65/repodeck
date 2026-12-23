import { createReadStream } from 'node:fs'
import fs from 'node:fs/promises'
import { Readable } from 'node:stream'
import { createFileRoute } from '@tanstack/react-router'
import { z } from 'zod'
import { artifactKind } from '../lib/eval-artifacts'
import { getEvalArtifact } from '../server/eval-results'
import { getSyncedArtifact } from '../server/eval-synced'
import { isServerMirrorMode } from '../server/workspaces'

/**
 * An artifact of an eval run (an image, animation or video a task's post_run made), for the run
 * panel's <img> and <video>. The run is named by its key and the file by a name its digest lists
 * (`getEvalArtifact`): no path from the client is read. A server (`REPODECK_MIRROR=1`) serves the
 * synced copy the same way (`getSyncedArtifact`).
 */

const query = z.object({
  repoKey: z.string().min(1),
  file: z.string().min(1),
  taskId: z.string().min(1),
  serverId: z.string().min(1),
  variantId: z.string().min(1),
  repeat: z.coerce.number().int().positive(),
  name: z.string().min(1),
})

const notFound = () => new Response('not found', { status: 404, headers: { 'content-type': 'text/plain' } })

/**
 * `bytes=a-b`, `bytes=a-`, `bytes=-n` of one range. Null: none, or a form this doesn't serve
 * (several ranges, another unit), which gets the whole file; `unsatisfiable`: outside the file.
 */
function parseRange(header: string | null, size: number): { start: number; end: number } | 'unsatisfiable' | null {
  const m = header ? /^bytes=(\d*)-(\d*)$/.exec(header.trim()) : null
  if (!m || (m[1] === '' && m[2] === '')) return null
  let start: number
  let end: number
  if (m[1] === '') {
    start = Math.max(0, size - Number(m[2]))
    end = size - 1
  } else {
    start = Number(m[1])
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1)
  }
  return start <= end && start < size ? { start, end } : 'unsatisfiable'
}

export const Route = createFileRoute('/api/eval-artifact')({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const url = new URL(request.url)
        const parsed = query.safeParse(Object.fromEntries(url.searchParams))
        if (!parsed.success)
          return new Response('bad request', { status: 400, headers: { 'content-type': 'text/plain' } })
        const { repoKey, file, name, ...key } = parsed.data
        const find = isServerMirrorMode() ? getSyncedArtifact : getEvalArtifact
        const artifact = await find(repoKey, file, key, name).catch(() => null)
        if (!artifact) return notFound()
        const stat = await fs.lstat(artifact.path).catch(() => null)
        if (!stat?.isFile()) return notFound()

        const etag = `"${stat.size.toString(36)}-${Math.floor(stat.mtimeMs).toString(36)}"`
        const headers: Record<string, string> = {
          'content-type': artifact.type,
          'x-content-type-options': 'nosniff',
          'cache-control': 'private, no-cache',
          'accept-ranges': 'bytes',
          etag,
        }
        // An SVG opened on its own in a tab: nothing in it runs or loads
        if (artifact.type === 'image/svg+xml')
          headers['content-security-policy'] = "default-src 'none'; style-src 'unsafe-inline'; sandbox"
        if (artifactKind(artifact.type) === 'file') {
          headers['content-disposition'] = `attachment; filename="${name.replace(/[^\w.\- ]/g, '_')}"`
        }
        if (request.headers.get('if-none-match') === etag) return new Response(null, { status: 304, headers })

        const asked = parseRange(request.headers.get('range'), stat.size)
        if (asked === 'unsatisfiable') {
          return new Response(null, { status: 416, headers: { ...headers, 'content-range': `bytes */${stat.size}` } })
        }
        const range = asked
        const { start, end } = range ?? { start: 0, end: Math.max(0, stat.size - 1) }
        const length = stat.size === 0 ? 0 : end - start + 1
        const body =
          length === 0
            ? null
            : (Readable.toWeb(createReadStream(artifact.path, { start, end })) as unknown as ReadableStream<Uint8Array>)
        return new Response(body, {
          status: range ? 206 : 200,
          headers: {
            ...headers,
            'content-length': String(length),
            ...(range ? { 'content-range': `bytes ${start}-${end}/${stat.size}` } : {}),
          },
        })
      },
    },
  },
})
