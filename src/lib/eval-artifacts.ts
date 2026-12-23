/**
 * Artifacts of eval runs: files a task's `post_run` commands write to `<run>/artifacts/`. The
 * content type comes from this list by the file extension, never from the file or the client.
 */

const TYPES: ReadonlyMap<string, string> = new Map(
  Object.entries({
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    svg: 'image/svg+xml',
    webm: 'video/webm',
    mp4: 'video/mp4',
  }),
)

export const UNKNOWN_TYPE = 'application/octet-stream'

/** A soft limit: over this many bytes per run the runner warns (nothing is refused). */
export const ARTIFACTS_WARN_BYTES = 2_000_000

/** The MIME type of an artifact by its extension; unknown ones are downloads. */
export function artifactType(name: string): string {
  const ext = /\.([A-Za-z0-9]+)$/.exec(name)?.[1]?.toLowerCase()
  return (ext && TYPES.get(ext)) || UNKNOWN_TYPE
}

export type ArtifactKind = 'image' | 'video' | 'file'

export function artifactKind(type: string): ArtifactKind {
  if (type.startsWith('image/')) return 'image'
  if (type.startsWith('video/')) return 'video'
  return 'file'
}

/** A plain file name: no folder, no `..`, nothing hidden or odd. */
export function isArtifactName(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= 200 &&
    !name.startsWith('.') &&
    !name.includes('..') &&
    // oxlint-disable-next-line no-control-regex -- control characters are what must not be in it
    !/[/\\\u0000-\u001f]/.test(name)
  )
}

/** `construction.webp` gives "construction", `final_part-2.png` "final part 2". */
export function artifactCaption(name: string): string {
  return (
    name
      .replace(/\.[^.]+$/, '')
      .replace(/[_-]+/g, ' ')
      .trim() || name
  )
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`
  if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(1)} MB`
  if (bytes >= 1e3) return `${Math.round(bytes / 1e3)} kB`
  return `${bytes} B`
}
