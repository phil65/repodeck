#!/usr/bin/env bun
/**
 * Production HTTP server for RepoDeck (`dist/client` static assets + TanStack Start SSR/API).
 *
 * When `REPODECK_MIRROR=1` is set (server deployments such as `phil65.cloud`), also runs
 * a lightweight background shallow-mirror sync of enabled forge repos into `REPODECK_ROOT`
 * on startup and every `REPODECK_MIRROR_INTERVAL_MIN` minutes (default 15).
 */

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

declare const Bun: {
  file(path: string): Blob
  serve(options: {
    hostname: string
    port: number
    idleTimeout?: number
    fetch(req: Request): Response | Promise<Response>
  }): { hostname: string; port: number }
}

const repoRoot = path.resolve(import.meta.dirname, '..')
const clientDir = path.join(repoRoot, 'dist', 'client')
const serverEntryPath = path.join(repoRoot, 'dist', 'server', 'server.js')

if (!process.env.APP_COMMIT) {
  try {
    process.env.APP_COMMIT = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    // Non-git runtime without APP_COMMIT set
  }
}

const serverMod = (await import(serverEntryPath)) as {
  default: { fetch: (req: Request) => Response | Promise<Response> }
}
const handler = serverMod.default

const port = Number(process.env.PORT ?? 3000)
const host = process.env.HOST ?? '127.0.0.1'

function tryServeStatic(pathname: string): Response | null {
  if (pathname === '/' || pathname.startsWith('/api/')) return null
  const decoded = decodeURIComponent(pathname)
  const resolved = path.resolve(clientDir, `.${decoded}`)
  if (!resolved.startsWith(clientDir + path.sep)) return null
  if (!fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) return null

  const file = Bun.file(resolved)
  const headers: Record<string, string> = {}
  if (pathname.startsWith('/assets/')) {
    headers['cache-control'] = 'public, max-age=31536000, immutable'
  } else if (pathname === '/sw.js') {
    headers['cache-control'] = 'no-cache'
    headers['service-worker-allowed'] = '/'
  } else if (pathname === '/manifest.webmanifest') {
    headers['content-type'] = 'application/manifest+json; charset=utf-8'
    headers['cache-control'] = 'public, max-age=300'
  } else {
    headers['cache-control'] = 'public, max-age=300'
  }
  return new Response(file, { headers })
}

const server = Bun.serve({
  hostname: host,
  port,
  idleTimeout: 120,
  async fetch(req) {
    const url = new URL(req.url)
    if (req.method === 'GET' || req.method === 'HEAD') {
      const staticRes = tryServeStatic(url.pathname)
      if (staticRes) return staticRes
    }
    return handler.fetch(req)
  },
})

console.log(`[repodeck] listening on http://${server.hostname}:${server.port}`)

if (process.env.REPODECK_MIRROR === '1' && process.env.REPODECK_MIRROR_SYNC !== '0') {
  const intervalMin = Math.max(5, Number(process.env.REPODECK_MIRROR_INTERVAL_MIN ?? 15))
  const { syncWorkspaceMirror } = await import('../src/server/mirror')

  const runMirror = async () => {
    try {
      const res = await syncWorkspaceMirror()
      console.log(
        `[repodeck:mirror] synced ${res.total} repos (${res.cloned} cloned, ${res.updated} updated, ${res.failed} failed) in ${res.durationMs}ms`,
      )
    } catch (err) {
      console.error('[repodeck:mirror] sync error:', err)
    }
  }

  // Kick off initial mirror in background so healthcheck passes immediately
  setTimeout(() => void runMirror(), 1500)
  setInterval(() => void runMirror(), intervalMin * 60 * 1000)
}

// Optional passive read-only quota poller (never spawns runs; collects history for pacing curves)
if (process.env.REPODECK_QUOTA_POLL !== '0') {
  const quotaIntervalMin = Math.max(5, Number(process.env.REPODECK_QUOTA_POLL_INTERVAL_MIN ?? 15))
  const { pollAllRunnerQuotas } = await import('../src/server/quota')

  const pollQuotas = async () => {
    try {
      const res = await pollAllRunnerQuotas()
      if (res.length > 0) {
        const okCount = res.filter((r) => r.status === 'ok').length
        console.log(
          `[repodeck:quota] polled ${res.length} ACP runner(s) (${okCount} reported quota)`,
        )
      }
    } catch (err) {
      console.error('[repodeck:quota] poll error:', err)
    }
  }

  setTimeout(() => void pollQuotas(), 4000)
  setInterval(() => void pollQuotas(), quotaIntervalMin * 60 * 1000)
}

// Background cache warm-up so even the first browser load after a restart/deploy hits warm cache
if (process.env.REPODECK_WARMUP !== '0') {
  const dashIntervalMin = Math.max(3, Number(process.env.REPODECK_DASHBOARD_REFRESH_MIN ?? 5))
  const warmAll = async () => {
    try {
      const { collectDashboardSnapshot } = await import('../src/server/collector')
      await collectDashboardSnapshot({ force: false })
      const { collectWatchersSnapshot } = await import('../src/server/watchers')
      await collectWatchersSnapshot({ force: false })
      const { collectOutdatedDepsSnapshot } = await import('../src/server/deps')
      await collectOutdatedDepsSnapshot({ force: false })
      console.log('[repodeck:warmup] dashboard, watchers, and deps caches warm')
    } catch (err) {
      console.error('[repodeck:warmup] error:', err)
    }
  }

  const refreshDashboard = async () => {
    try {
      const { collectDashboardSnapshot } = await import('../src/server/collector')
      await collectDashboardSnapshot({ force: false })
    } catch (err) {
      console.error('[repodeck:refresh] dashboard error:', err)
    }
  }

  setTimeout(() => void warmAll(), 600)
  setInterval(() => void refreshDashboard(), dashIntervalMin * 60 * 1000)
}
