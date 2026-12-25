export const SSE_KEEPALIVE_INTERVAL_MS = 20_000
export const SSE_KEEPALIVE_COMMENT = ': keep-alive\n\n'

const enum SseBoundaryState {
  AtBoundary = 0,
  AfterCrAtBoundary = 1,
  InLine = 2,
  InLineCr = 3,
  OneEol = 4,
  OneEolCr = 5,
}

function advanceBoundaryState(state: SseBoundaryState, chunk: Uint8Array): SseBoundaryState {
  let s = state
  for (let i = 0; i < chunk.length; i++) {
    const b = chunk[i]
    switch (s) {
      case SseBoundaryState.AtBoundary:
        if (b === 0x0a) s = SseBoundaryState.AtBoundary
        else if (b === 0x0d) s = SseBoundaryState.AfterCrAtBoundary
        else s = SseBoundaryState.InLine
        break
      case SseBoundaryState.AfterCrAtBoundary:
        if (b === 0x0a) s = SseBoundaryState.AtBoundary
        else if (b === 0x0d) s = SseBoundaryState.AfterCrAtBoundary
        else s = SseBoundaryState.InLine
        break
      case SseBoundaryState.InLine:
        if (b === 0x0a) s = SseBoundaryState.OneEol
        else if (b === 0x0d) s = SseBoundaryState.InLineCr
        break
      case SseBoundaryState.InLineCr:
        if (b === 0x0a) s = SseBoundaryState.OneEol
        else if (b === 0x0d) s = SseBoundaryState.AfterCrAtBoundary
        else s = SseBoundaryState.InLine
        break
      case SseBoundaryState.OneEol:
        if (b === 0x0a) s = SseBoundaryState.AtBoundary
        else if (b === 0x0d) s = SseBoundaryState.OneEolCr
        else s = SseBoundaryState.InLine
        break
      case SseBoundaryState.OneEolCr:
        if (b === 0x0a) s = SseBoundaryState.AtBoundary
        else if (b === 0x0d) s = SseBoundaryState.AfterCrAtBoundary
        else s = SseBoundaryState.InLine
        break
    }
  }
  return s
}

/**
 * Wraps an upstream `text/event-stream` byte stream so silent stretches emit
 * SSE keep-alive comments (`: keep-alive\n\n`) only at event boundaries.
 */
export function withSseKeepAlive(
  source: ReadableStream<Uint8Array>,
  intervalMs: number = SSE_KEEPALIVE_INTERVAL_MS,
): ReadableStream<Uint8Array> {
  const keepAliveBytes = new TextEncoder().encode(SSE_KEEPALIVE_COMMENT)
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  let closed = false
  let state: SseBoundaryState = SseBoundaryState.AtBoundary

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  return new ReadableStream<Uint8Array>({
    start(controller) {
      reader = source.getReader()

      const scheduleKeepAlive = () => {
        clearTimer()
        if (closed) return
        timer = setTimeout(() => {
          timer = null
          if (closed) return
          if (state === SseBoundaryState.AtBoundary) {
            try {
              controller.enqueue(keepAliveBytes)
            } catch {
              closed = true
              clearTimer()
              return
            }
          }
          scheduleKeepAlive()
        }, intervalMs)
        if (typeof timer.unref === 'function') {
          timer.unref()
        }
      }

      scheduleKeepAlive()

      void (async () => {
        try {
          while (!closed) {
            const { done, value } = await reader.read()
            if (done) break
            if (value && value.byteLength > 0) {
              state = advanceBoundaryState(state, value)
              scheduleKeepAlive()
              controller.enqueue(value)
            }
          }
          if (!closed) {
            closed = true
            clearTimer()
            controller.close()
          }
        } catch (err) {
          if (!closed) {
            closed = true
            clearTimer()
            try {
              controller.error(err)
            } catch {
              // Stream already errored or closed
            }
          }
        } finally {
          clearTimer()
          try {
            reader?.releaseLock()
          } catch {
            // Already released
          }
        }
      })()
    },
    cancel(reason) {
      closed = true
      clearTimer()
      return reader?.cancel(reason).catch(() => {})
    },
  })
}
