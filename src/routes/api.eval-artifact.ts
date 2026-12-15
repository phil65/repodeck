import { createReadStream } from 'node:fs'
import fs from 'node:fs/promises'
import { Readable } from 'node:stream'
import { createFileRoute } from '@tanstack/react-router'
import { z } from 'zod'
import { artifactKind } from '../lib/eval-artifacts'
import { getEvalArtifact } from '../server/eval-results'
import { isServerMirrorMode } from '../server/workspaces'

/**
 * An artifact of an eval run (an image, animation or video a task's post_run made), for the run
 * panel's <img> and <video>. The run is named by its key and the file by a name its digest lists
 * (`getEvalArtifact`): no path from the client is read. Local RepoDeck only, like the Evals tab.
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

/** `bytes=a-b`, `bytes=a-`, `bytes=-n` of one range; null: none or unusable (the whole file). */
function parseRange(header: string | null, size: number): { start: number; end: number } | null {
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
  return start <= end && start < size ? { start, end } : null
}

export const Route = createFileRoute('/api/eval-artifact')({
  server: {
    handlers: {
      GET: async ({ request }) => {
        if (isServerMirrorMode()) return notFound()
        const url = new URL(request.url)
        const parsed = query.safeParse(Object.fromEntries(url.searchParams))
        if (!parsed.success) return new Response('bad request', { status: 400, headers: { 'content-type': 'text/plain' } })
        const { repoKey, file, name, ...key } = parsed.data
        const artifact = await getEvalArtifact(repoKey, file, key, name).catch(() => null)
        if (!artifact) return notFound()
        const stat = await fs.stat(artifact.path).catch(() => null)
        if (!stat) return notFound()

        const etag = `"${stat.size.toString(36)}-${Math.floor(stat.mtimeMs).toString(36)}"`
        const headers: Record<string, string> = {
          'content-type': artifact.type,
          'x-content-type-options': 'nosniff',
          // Opened on its own (an SVG in a tab), nothing in it runs
          'content-security-policy': "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; sandbox",
          'cache-control': 'private, no-cache',
          'accept-ranges': 'bytes',
          etag,
        }
        if (artifactKind(artifact.type) === 'file') {
          headers['content-disposition'] = `attachment; filename="${name.replace(/[^\w.\- ]/g, '_')}"`
        }
        if (request.headers.get('if-none-match') === etag) return new Response(null, { status: 304, headers })

        const range = parseRange(request.headers.get('range'), stat.size)
        if (request.headers.get('range') && !range && stat.size > 0) {
          return new Response(null, { status: 416, headers: { ...headers, 'content-range': `bytes */${stat.size}` } })
        }
        const { start, end } = range ?? { start: 0, end: Math.max(0, stat.size - 1) }
        const length = stat.size === 0 ? 0 : end - start + 1
        const body =
          length === 0 ? null : (Readable.toWeb(createReadStream(artifact.path, { start, end })) as ReadableStream<Uint8Array>)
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
