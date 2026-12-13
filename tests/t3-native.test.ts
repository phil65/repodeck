import { afterEach, expect, test } from 'bun:test'
import type { StoredT3Runner } from '../src/server/runners'
import { probeT3RunnerQuotas, signInT3Native } from '../src/server/t3-native'

declare const Bun: { serve(options: any): { port: number; stop(force?: boolean): void } }

let server: ReturnType<typeof Bun.serve> | null = null
afterEach(() => {
  server?.stop(true)
  server = null
})

type Frame = { _tag: string; id: string; tag: string; payload: Record<string, unknown> }

/** A T3 server as far as RepoDeck needs it; frames as recorded from T3 Code 0.1.16. */
function startT3(answer: (frame: Frame) => unknown) {
  const calls: Array<[string, unknown]> = []
  let sockets = 0
  server = Bun.serve({
    port: 0,
    async fetch(req: Request, srv: any) {
      const url = new URL(req.url)
      if (url.pathname === '/oauth/token') {
        const form = new URLSearchParams(await req.text())
        // T3 rejects anything else with an empty HTTP 400.
        if (
          form.get('requested_token_type') !== 'urn:ietf:params:oauth:token-type:access_token' ||
          form.get('subject_token_type') !==
            'urn:t3:params:oauth:token-type:environment-bootstrap'
        ) {
          return new Response('', { status: 400 })
        }
        return Response.json({ access_token: 'tok', token_type: 'Bearer', expires_in: 60 })
      }
      if (url.pathname === '/api/auth/websocket-ticket') {
        if (req.headers.get('authorization') !== 'Bearer tok') {
          return new Response('', { status: 401 })
        }
        return Response.json({ ticket: 't1' })
      }
      if (url.searchParams.get('wsTicket') === 't1' && srv.upgrade(req)) return undefined
      return new Response('', { status: 404 })
    },
    websocket: {
      open: () => void sockets++,
      close: () => void sockets--,
      message(ws: any, data: string | Uint8Array) {
        const frame = JSON.parse(String(data)) as Frame
        if (frame._tag === 'Ping') return void ws.send('{"_tag":"Pong"}')
        if (frame._tag !== 'Request') return
        calls.push([frame.tag, frame.payload])
        const exit = answer(frame)
        if (exit === 'close') return void ws.close()
        ws.send(JSON.stringify({ _tag: 'Exit', requestId: frame.id, exit }))
      },
    },
  })
  return { baseUrl: `http://127.0.0.1:${server.port}`, calls, openSockets: () => sockets }
}

const runner = (baseUrl: string, nativeAccessToken = 'tok') =>
  ({
    id: 'hub',
    kind: 't3',
    label: 'Hub',
    baseUrl,
    nativeAccessToken,
    nativeExpiresAt: '2099-01-01T00:00:00Z',
  }) as unknown as StoredT3Runner

const codex = {
  instanceId: 'codex',
  driver: 'codex',
  displayName: 'Codex',
  enabled: true,
  version: '0.174.0',
  models: [],
  usageLimits: {
    checkedAt: '2026-12-13T20:13:53.222Z',
    windows: [{ id: 'primary', kind: 'some-new-kind', label: 'Monthly', usedPercent: 12 }],
  },
}

test('sign-in sends the token types T3 accepts', async () => {
  const t3 = startT3(() => null)
  const creds = await signInT3Native({ baseUrl: t3.baseUrl, pairingToken: 'p' })
  expect(creds.nativeAccessToken).toBe('tok')
})

test('reads limits from the config, because a limitsOnly refresh answers without providers', async () => {
  const t3 = startT3((frame) => ({
    _tag: 'Success',
    value: {
      providers: frame.tag === 'server.getConfig' ? [codex, { ...codex, enabled: false }] : [],
      settings: {},
    },
  }))
  const snaps = await probeT3RunnerQuotas(runner(t3.baseUrl))
  expect(t3.calls).toEqual([
    ['server.refreshProviders', { limitsOnly: true, fresh: true }],
    ['server.getConfig', {}],
  ])
  expect(snaps.map((s) => [s.runnerId, s.status, s.pools[0]?.meters[0]?.usedPercent])).toEqual([
    ['hub::codex', 'ok', 12],
  ])
  await new Promise((r) => setTimeout(r, 50))
  expect(t3.openSockets()).toBe(0)
})

test('reports defects, typed errors, dropped sockets and refused tokens', async () => {
  const errorFor = async (exit: unknown, token?: string) => {
    const t3 = startT3(() => exit)
    const [snap] = await probeT3RunnerQuotas(runner(t3.baseUrl, token))
    server?.stop(true)
    expect(snap?.status).toBe('error')
    return snap?.error
  }
  const failure = (cause: unknown) => ({ _tag: 'Failure', cause: [cause] })
  expect(
    await errorFor(failure({ _tag: 'Die', defect: 'Unknown request tag: server.refreshProviders' })),
  ).toContain('Unknown request tag')
  expect(
    await errorFor(
      failure({
        _tag: 'Fail',
        error: { _tag: 'EnvironmentAuthorizationError', message: 'missing scope' },
      }),
    ),
  ).toContain('missing scope')
  expect(await errorFor(failure({ _tag: 'Fail' }))).toContain('T3 native RPC to')
  expect(await errorFor('close')).toContain('T3 native RPC to')
  expect(await errorFor(null, 'revoked')).toBe('T3_NATIVE_AUTH_EXPIRED')
})
