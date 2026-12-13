import type {
  AcpTransport,
  CreateElicitationRequest,
  ElicitationEnumOption,
  ElicitationPropertySchema,
  FormElicitationRequest,
  JsonRpcMessage,
  UrlElicitationRequest,
} from 'acp-web'

export function isFormElicitation(
  req: CreateElicitationRequest,
): req is FormElicitationRequest {
  return req.mode === 'form' && 'requestedSchema' in req
}

export function isUrlElicitation(
  req: CreateElicitationRequest,
): req is UrlElicitationRequest {
  return req.mode === 'url' && typeof req.url === 'string' && typeof req.elicitationId === 'string'
}

export interface SelectOption {
  value: string
  label: string
}

export function getSingleSelectOptions(prop: ElicitationPropertySchema): SelectOption[] {
  const rec = prop as Record<string, unknown>
  if (Array.isArray(rec.oneOf) && rec.oneOf.length > 0) {
    return (rec.oneOf as ElicitationEnumOption[]).map((o) => ({
      value: o.const,
      label: o.title,
    }))
  }
  if (Array.isArray(rec.enum) && rec.enum.length > 0) {
    return (rec.enum as string[]).map((v) => ({ value: v, label: v }))
  }
  return []
}

export function getMultiSelectOptions(prop: ElicitationPropertySchema): SelectOption[] {
  if (prop.type !== 'array' || !('items' in prop) || !prop.items || typeof prop.items !== 'object') {
    return []
  }
  const items = prop.items as Record<string, unknown>
  if (Array.isArray(items.anyOf)) {
    return (items.anyOf as ElicitationEnumOption[]).map((o) => ({
      value: o.const,
      label: o.title,
    }))
  }
  if (Array.isArray(items.enum)) {
    return (items.enum as string[]).map((v) => ({ value: v, label: v }))
  }
  return []
}

export function getInitialFieldValue(prop: ElicitationPropertySchema): unknown {
  const rec = prop as Record<string, unknown>
  if (rec.default !== undefined && rec.default !== null) return rec.default
  if (prop.type === 'boolean') return false
  if (prop.type === 'array') return []
  const opts = getSingleSelectOptions(prop)
  if (opts.length > 0) return opts[0].value
  return ''
}

/**
 * Passive observer for ACP v2 `elicitation/complete` notifications when using
 * `AcpSessionStore` (which wraps `AcpClient` internally without exposing its
 * `onElicitationComplete` subscription method). All `initialize` capabilities
 * and `elicitation/create` requests are handled natively by `acp-web >= 0.13`.
 */
export function observeElicitationComplete(
  inner: AcpTransport,
  onComplete: (elicitationId: string) => void,
): AcpTransport {
  return {
    get ready() {
      return inner.ready
    },
    send: (message: JsonRpcMessage) => inner.send(message),
    onMessage(handler: (message: JsonRpcMessage) => void): () => void {
      return inner.onMessage((msg) => {
        if (
          'method' in msg &&
          !('id' in msg) &&
          msg.method === 'elicitation/complete' &&
          msg.params &&
          typeof msg.params === 'object'
        ) {
          const eid = (msg.params as { elicitationId?: unknown }).elicitationId
          if (typeof eid === 'string' && eid) {
            onComplete(eid)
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
