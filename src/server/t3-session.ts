import {
  getStoredRunner,
  savePairedT3Runner,
  type StoredT3Runner,
} from './runners'
import {
  createLocalT3PairingCode,
  getT3Session,
  isLoopbackT3Url,
  pairT3Environment,
  type T3McpSession,
} from './t3-client'

const RENEW_WINDOW_MS = 24 * 60 * 60 * 1000

async function renewLocalT3Runner(runner: StoredT3Runner): Promise<StoredT3Runner> {
  if (!isLoopbackT3Url(runner.baseUrl)) {
    throw new Error('Auto-renewal via local t3 CLI is only available for loopback URLs')
  }
  const code = await createLocalT3PairingCode({ ttl: '5m', label: 'repodeck' })
  const creds = await pairT3Environment({
    baseUrl: runner.baseUrl,
    pairingCode: code,
    access: runner.access,
    clientName: 'repodeck',
  })
  await savePairedT3Runner({
    label: runner.label,
    ...creds,
    autoRenewLocal: true,
  })
  const reloaded = await getStoredRunner(runner.id)
  if (reloaded && reloaded.kind === 't3') return reloaded
  return { ...runner, ...creds, autoRenewLocal: true }
}

/**
 * Runs a T3 MCP session callback, automatically renewing loopback T3 tokens
 * before expiry or on HTTP 401. Shared by both the UI server functions and the MCP server.
 */
export async function withFreshT3Session<T>(
  runner: StoredT3Runner,
  fn: (session: T3McpSession, activeRunner: StoredT3Runner) => Promise<T>,
): Promise<T> {
  let active = runner
  const expMs = Date.parse(active.expiresAt)
  if (
    active.autoRenewLocal &&
    isLoopbackT3Url(active.baseUrl) &&
    Number.isFinite(expMs) &&
    expMs - Date.now() < RENEW_WINDOW_MS
  ) {
    try {
      active = await renewLocalT3Runner(active)
    } catch {
      // Fall through and try existing token first
    }
  }

  try {
    return await fn(getT3Session(active.baseUrl, active.accessToken), active)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (
      active.autoRenewLocal &&
      isLoopbackT3Url(active.baseUrl) &&
      (msg.includes('HTTP 401') || msg.includes('rejected the credential'))
    ) {
      const renewed = await renewLocalT3Runner(active)
      return fn(getT3Session(renewed.baseUrl, renewed.accessToken), renewed)
    }
    throw err
  }
}
