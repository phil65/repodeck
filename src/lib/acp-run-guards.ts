import { AcpError, REQUEST_CANCELLED } from 'acp-web'

export function canSendAcpFollowUp(opts: {
  acpStatus: string
  runStatus: string
  promptDelivery: readonly string[]
  requestedDelivery?: 'steer' | 'queue'
}): boolean {
  if (opts.acpStatus === 'connecting' || opts.runStatus === 'starting') {
    return false
  }
  if (opts.acpStatus === 'streaming') {
    if (opts.requestedDelivery) {
      return opts.promptDelivery.includes(opts.requestedDelivery)
    }
    return opts.promptDelivery.length > 0
  }
  return true
}

export function shouldPersistAcpTurnResult(snapshotStatus: string): boolean {
  return snapshotStatus !== 'streaming' && snapshotStatus !== 'connecting'
}

/**
 * Returns true when `session/resume` was explicitly rejected by the agent
 * (JSON-RPC error from the agent), and false for local/network/HTTP transport
 * failures (where acp-web reports `AcpError` with `-32000` or `-32000 - status`).
 */
export function isAcpAgentRefusalError(err: unknown): err is AcpError {
  if (!(err instanceof AcpError)) return false
  if (err.code === -32000 || err.code === REQUEST_CANCELLED) return false
  if (err.code <= -32100 && err.code >= -32599) return false
  return true
}
