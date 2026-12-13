import type { AcpTransport, JsonRpcMessage, JsonRpcRequest } from 'acp-web'

export interface ElicitationEnumOption {
  const: string
  title: string
  description?: string | null
}

export interface ElicitationPropertySchema {
  type: string
  title?: string | null
  description?: string | null
  format?: string | null
  default?: unknown
  enum?: string[] | null
  oneOf?: ElicitationEnumOption[] | null
  minimum?: number | null
  maximum?: number | null
  items?: {
    type?: string
    enum?: string[]
    anyOf?: ElicitationEnumOption[]
  }
  [key: string]: unknown
}

export interface ElicitationSchema {
  type: 'object'
  title?: string | null
  description?: string | null
  properties: Record<string, ElicitationPropertySchema>
  required?: string[] | null
}

export interface FormElicitationRequest {
  mode: 'form'
  message: string
  sessionId?: string
  toolCallId?: string | null
  requestedSchema: ElicitationSchema
}

export interface UrlElicitationRequest {
  mode: 'url'
  message: string
  sessionId?: string
  toolCallId?: string | null
  elicitationId: string
  url: string
}

export type CreateElicitationRequest = FormElicitationRequest | UrlElicitationRequest

export type CreateElicitationResponse =
  | { action: 'accept'; content?: Record<string, unknown> }
  | { action: 'decline' }
  | { action: 'cancel' }

/**
 * Wraps an `AcpTransport` to:
 * 1. Advertise `capabilities.elicitation = { form: {}, url: {} }` on outgoing `initialize`.
 * 2. Intercept incoming ACP v2 `elicitation/create` requests and reply directly with the
 *    user's form/URL response (compatible with both `acp-web@0.12` and `@0.13+`).
 * 3. Forward `elicitation/complete` notifications so URL elicitation cards auto-dismiss.
 */
export function wrapTransportWithElicitation(
  inner: AcpTransport,
  onElicitationRequest: (
    params: CreateElicitationRequest,
  ) => Promise<CreateElicitationResponse>,
  onElicitationComplete?: (elicitationId: string) => void,
): AcpTransport {
  return {
    get ready() {
      return inner.ready
    },
    async send(message: JsonRpcMessage): Promise<void> {
      if (
        'method' in message &&
        message.method === 'initialize' &&
        message.params &&
        typeof message.params === 'object'
      ) {
        const params = message.params as Record<string, unknown>
        const existingCaps =
          params.capabilities && typeof params.capabilities === 'object'
            ? (params.capabilities as Record<string, unknown>)
            : {}
        const patched: JsonRpcMessage = {
          ...message,
          params: {
            ...params,
            capabilities: {
              ...existingCaps,
              elicitation: existingCaps.elicitation ?? { form: {}, url: {} },
            },
          },
        }
        return inner.send(patched)
      }
      return inner.send(message)
    },
    onMessage(handler: (message: JsonRpcMessage) => void): () => void {
      return inner.onMessage((msg) => {
        if ('method' in msg && 'id' in msg && msg.method === 'elicitation/create') {
          const req = msg as JsonRpcRequest
          const params = (req.params ?? {}) as unknown as CreateElicitationRequest
          void (async () => {
            try {
              const result = await onElicitationRequest(params)
              await inner.send({ jsonrpc: '2.0', id: req.id, result })
            } catch (err) {
              await inner.send({
                jsonrpc: '2.0',
                id: req.id,
                error: {
                  code: -32603,
                  message: err instanceof Error ? err.message : String(err),
                },
              })
            }
          })()
          return
        }

        if (
          'method' in msg &&
          !('id' in msg) &&
          msg.method === 'elicitation/complete' &&
          msg.params &&
          typeof msg.params === 'object'
        ) {
          const eid = (msg.params as { elicitationId?: unknown }).elicitationId
          if (typeof eid === 'string' && eid) {
            onElicitationComplete?.(eid)
          }
        }

        handler(msg)
      })
    },
    onClose: inner.onClose ? (handler) => inner.onClose!(handler) : undefined,
    close: () => inner.close(),
  }
}

export function isSafeHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw)
    return u.protocol === 'https:' || u.protocol === 'http:'
  } catch {
    return false
  }
}
