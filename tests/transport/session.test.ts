// The real auth client against a stand-in auth server, because its refresh rules are what matters here.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { deviceStore } from '../../src/deviceStore'
import { createSession } from '../../src/transport/session'

const minute = 60_000
const guest = { id: '40000000-0000-4000-8000-000000000001', aud: 'authenticated', is_anonymous: true }
type Mode = 'online' | 'offline' | number

function authServer() {
  let issued = 0
  const server = {
    mode: 'online' as Mode,
    signups: 0,
    refreshes: 0,
    fetch: vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      init?.signal?.throwIfAborted()
      const url = new URL(String(input))
      if (url.pathname.endsWith('/signup')) server.signups++
      else server.refreshes++
      if (server.mode === 'offline') throw new TypeError('Failed to fetch')
      if (server.mode !== 'online') return Response.json({ message: 'no' }, { status: server.mode })
      issued++
      return Response.json({
        access_token: 'access-' + issued, refresh_token: 'refresh-' + issued, token_type: 'bearer',
        expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, user: guest,
      })
    }),
  }
  return server
}

function storage() {
  const values = new Map<string, string>()
  return {
    get length() { return values.size },
    key: (index: number) => [...values.keys()][index] ?? null,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) },
    removeItem: (key: string) => { values.delete(key) },
  }
}

const options = { url: 'http://127.0.0.1:54321', publishableKey: 'fixture' }
let server: ReturnType<typeof authServer>

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-12-15T10:00:00.000Z') })
  server = authServer()
  vi.stubGlobal('fetch', server.fetch)
  vi.stubGlobal('window', { localStorage: storage() })
})
afterEach(() => {
  while (deviceStore.length) deviceStore.removeItem(deviceStore.key(0)!)
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

async function signedIn() {
  const token = createSession(options)
  expect(await token(true)).toBe('access-1')
  return token
}

describe('losing signal while the guest token expires', () => {
  it('reports the network at once and recovers with the first request after reconnecting', async () => {
    const token = await signedIn()
    await vi.advanceTimersByTimeAsync(61 * minute)
    server.mode = 'offline'
    for (let i = 0; i < 5; i++) {
      // No time passes here: the caller is not kept waiting for a series of retries.
      await expect(token()).rejects.toMatchObject({ code: 'NETWORK' })
      await vi.advanceTimersByTimeAsync(3_000)
    }
    server.mode = 'online'
    expect(await token()).toBe('access-2')
    expect(server.signups).toBe(1)
  })

  it.each([429, 500, 503])('keeps the seat when the auth server answers %d', async status => {
    const token = await signedIn()
    await vi.advanceTimersByTimeAsync(61 * minute)
    server.mode = status
    await expect(token()).rejects.toMatchObject({ code: 'NETWORK' })
    server.mode = 'online'
    expect(await token()).toBe('access-2')
  })

  it('says the session is gone only when the server refuses to renew it', async () => {
    const token = await signedIn()
    await vi.advanceTimersByTimeAsync(61 * minute)
    server.mode = 400
    await expect(token()).rejects.toMatchObject({ code: 'SESSION' })
    server.mode = 'online'
    await expect(token()).rejects.toMatchObject({ code: 'SESSION' })
    expect(server.signups).toBe(1)
  })

  it('keeps the seat when the browser also blocks storage', async () => {
    vi.stubGlobal('window', { get localStorage() { throw new DOMException('blocked', 'SecurityError') } })
    const token = await signedIn()
    await vi.advanceTimersByTimeAsync(61 * minute)
    server.mode = 'offline'
    await expect(token()).rejects.toMatchObject({ code: 'NETWORK' })
    server.mode = 'online'
    expect(await token()).toBe('access-2')
  })
})

describe('early renewal', () => {
  it('renews in the background once half the token’s life is gone', async () => {
    const token = await signedIn()
    await vi.advanceTimersByTimeAsync(29 * minute)
    expect(await token()).toBe('access-1')
    expect(server.refreshes).toBe(0)
    await vi.advanceTimersByTimeAsync(2 * minute)
    expect(await token()).toBe('access-1')
    await vi.advanceTimersByTimeAsync(0)
    expect(await token()).toBe('access-2')
    expect(server.refreshes).toBe(1)
    // Signal lost across the time at which the first token would have expired.
    await vi.advanceTimersByTimeAsync(28 * minute)
    server.mode = 'offline'
    await vi.advanceTimersByTimeAsync(4 * minute)
    expect(await token()).toBe('access-2')
  })

  it.each(['offline', 400, 503] as const)('goes on with the current token when renewal fails (%s)', async mode => {
    const token = await signedIn()
    server.mode = mode
    await vi.advanceTimersByTimeAsync(31 * minute)
    for (let i = 0; i < 20; i++) {
      expect(await token()).toBe('access-1')
      await vi.advanceTimersByTimeAsync(3_000)
    }
    expect(server.refreshes).toBeGreaterThan(0)
    expect(server.refreshes).toBeLessThanOrEqual(3)
    // Also in the last seconds, where the auth client insists on renewing first.
    await vi.advanceTimersByTimeAsync(27 * minute + 30_000)
    expect(await token()).toBe('access-1')
    server.mode = 'online'
    await vi.advanceTimersByTimeAsync(60_000)
    expect(await token()).toBe('access-2')
  })
})
