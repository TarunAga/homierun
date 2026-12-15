import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createGuestTransport } from '../../src/transport'
import { snapshots } from '../fixtures/snapshots'

const auth = vi.hoisted(() => ({
  getSession: vi.fn(), signInAnonymously: vi.fn(), refreshSession: vi.fn(),
}))
vi.mock('@supabase/supabase-js', () => ({ createClient: () => ({ auth }) }))

const options = { url: 'https://project.example.test', publishableKey: 'fixture' }
const session = { data: { session: { access_token: 'guest' } }, error: null }
const { lobbyId } = snapshots.sealed
const member = { requestId: crypto.randomUUID(), lobbyId }
const sync = { input: { ...member, knownRevision: null, roundIndex: 1 } }
const resume = { input: member }
const snapshotReply = (snapshot = snapshots.sealed, time = '2026-12-15T10:01:00.000Z') =>
  Response.json({ ok: true, tracking: null, snapshot, revision: snapshot.revision,
    deadline: snapshot.deadline, serverNow: time })
const http = vi.fn<typeof fetch>()
const body = (index: number) => JSON.parse(String(http.mock.calls[index]?.[1]?.body))

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-12-15T10:00:00.000Z') })
  vi.stubGlobal('fetch', http)
  auth.getSession.mockResolvedValue(session)
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
  vi.resetAllMocks()
})

describe('guest identity', () => {
  it('coalesces signup and gets a fresh Turnstile proof only for a new guest', async () => {
    auth.getSession.mockResolvedValueOnce({ data: { session: null } })
    auth.signInAnonymously.mockResolvedValue(session)
    const captchaToken = vi.fn().mockResolvedValue('synthetic')
    const client = createGuestTransport({ ...options, captchaToken })
    await Promise.all([client.ensureSession(), client.ensureSession()])
    await createGuestTransport({ ...options, captchaToken }).ensureSession()
    expect(captchaToken).toHaveBeenCalledTimes(1)
    expect(auth.signInAnonymously).toHaveBeenCalledExactlyOnceWith({ options: { captchaToken: 'synthetic' } })
  })

  it('requires hosted CAPTCHA and never replaces a lost seat with another identity', async () => {
    auth.getSession.mockResolvedValue({ data: { session: null } })
    const client = createGuestTransport(options)
    await expect(client.ensureSession()).rejects.toMatchObject({ code: 'SESSION' })
    await expect(client.call('resume_v1', resume)).rejects.toMatchObject({ code: 'SESSION' })
    expect(auth.signInAnonymously).not.toHaveBeenCalled()
    expect(http).not.toHaveBeenCalled()
  })

  it('permits local development signup without Turnstile', async () => {
    auth.getSession.mockResolvedValue({ data: { session: null } })
    auth.signInAnonymously.mockResolvedValue(session)
    await createGuestTransport({ ...options, url: 'http://127.0.0.1:54321' }).ensureSession()
    expect(auth.signInAnonymously).toHaveBeenCalledExactlyOnceWith({})
  })

  it('uses the api schema and retries the same command after one JWT renewal', async () => {
    auth.refreshSession.mockResolvedValue({ data: { session: { access_token: 'new' } } })
    http.mockResolvedValueOnce(new Response(null, { status: 401 })).mockResolvedValueOnce(snapshotReply())
    const client = createGuestTransport(options)
    const start = { input: { ...member, settingsVersion: 1, expectedRevision: 10 } }
    await client.call('start_match_v1', start)
    expect(auth.refreshSession).toHaveBeenCalledTimes(1)
    expect(body(0)).toEqual(start)
    expect(body(1)).toEqual(start)
    expect(String(http.mock.calls[1]?.[0])).toBe(options.url + '/rest/v1/rpc/start_match_v1')
    expect(http.mock.calls[1]?.[1]).toMatchObject({ method: 'POST', cache: 'no-store',
      headers: { 'Content-Profile': 'api', Authorization: 'Bearer new', apikey: options.publishableKey } })
  })

  it('stops after a second unauthorized reply', async () => {
    auth.refreshSession.mockResolvedValue(session)
    http.mockImplementation(async () => new Response(null, { status: 401 }))
    await expect(createGuestTransport(options).call('resume_v1', resume)).rejects.toMatchObject({ code: 'SESSION' })
    expect(auth.refreshSession).toHaveBeenCalledTimes(1)
    expect(http).toHaveBeenCalledTimes(2)
  })
})

describe('delivery and ordering', () => {
  it('rejects malformed input before auth and fetch', async () => {
    const client = createGuestTransport(options)
    for (const input of [null, { ...sync.input, actor: 'spoofed' }]) {
      const result = await client.call('sync_v1', { input } as unknown as typeof sync)
      expect(result).toEqual({ ok: false, code: 'INVALID_INPUT' })
    }
    expect(auth.getSession).not.toHaveBeenCalled()
    expect(http).not.toHaveBeenCalled()
  })

  it('stops after three failed attempts without leaking a provider error', async () => {
    http.mockRejectedValue(new TypeError('private error details'))
    const request = createGuestTransport(options).call('resume_v1', resume)
    const failed = expect(request).rejects.toMatchObject({ code: 'NETWORK', message: 'NETWORK' })
    await vi.advanceTimersByTimeAsync(3000)
    await failed
    expect(http).toHaveBeenCalledTimes(3)
  })

  it('cancels backoff immediately on unmount', async () => {
    http.mockRejectedValue(new TypeError('offline'))
    const controller = new AbortController()
    const result = createGuestTransport(options).call('sync_v1', sync, controller.signal)
    await vi.advanceTimersByTimeAsync(1)
    controller.abort()
    await expect(result).rejects.toMatchObject({ name: 'AbortError' })
    await vi.advanceTimersByTimeAsync(3000)
    expect(http).toHaveBeenCalledTimes(1)
  })

  it('retries transient failures with bounded backoff and stable UUIDs', async () => {
    http.mockRejectedValueOnce(new TypeError('offline'))
      .mockResolvedValueOnce(new Response(null, { status: 503 })).mockResolvedValueOnce(snapshotReply())
    const result = createGuestTransport(options).call('resume_v1', resume)
    await vi.advanceTimersByTimeAsync(249)
    expect(http).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1300)
    expect((await result).ok).toBe(true)
    expect([body(0), body(1), body(2)]).toEqual([resume, resume, resume])
  })

  it('honors rate-limit responses without replaying the command', async () => {
    http.mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '9' } }))
    const result = await createGuestTransport(options).call('resume_v1', resume)
    expect(result).toEqual({ ok: false, code: 'RATE_LIMITED', retryAfterMs: 9000 })
    expect(http).toHaveBeenCalledTimes(1)
  })

  it('rejects private fields and unchanged replies to a full fetch', async () => {
    const client = createGuestTransport(options)
    http.mockResolvedValueOnce(Response.json({ ...await snapshotReply().json(), role: 'tagger' }))
      .mockResolvedValueOnce(Response.json({ ...await snapshotReply().json(), snapshot: null }))
    await expect(client.call('sync_v1', sync)).rejects.toMatchObject({ code: 'PROTOCOL' })
    await expect(client.call('sync_v1', sync)).rejects.toMatchObject({ code: 'PROTOCOL' })
  })

  it('drops delayed revisions from another command and blocks a second in-flight sync', async () => {
    let release!: (reply: Response) => void
    http.mockReturnValueOnce(new Promise(resolve => { release = resolve })).mockResolvedValueOnce(snapshotReply())
    const client = createGuestTransport(options)
    const first = client.call('sync_v1', sync)
    await vi.advanceTimersByTimeAsync(100)
    await expect(client.call('sync_v1', sync)).rejects.toMatchObject({ code: 'SUPERSEDED' })
    await client.call('resume_v1', resume)
    release(snapshotReply({ ...snapshots.sealed, revision: 11 }))
    await expect(first).rejects.toMatchObject({ code: 'SUPERSEDED' })
  })

  it('corrects timestamps at the midpoint, keeps them stable on retry and discards stale fixes', async () => {
    const client = createGuestTransport(options)
    http.mockImplementationOnce(async () => {
      await new Promise(resolve => setTimeout(resolve, 200))
      return snapshotReply()
    })
    const result = client.call('resume_v1', resume)
    await vi.advanceTimersByTimeAsync(200)
    await result
    const fix = { fixId: crypto.randomUUID(), lat: 0, lng: 0, capturedAt: new Date().toISOString(), accuracyM: 5 }
    const request = { input: { ...sync.input, fix } }
    http.mockRejectedValueOnce(new TypeError()).mockResolvedValueOnce(snapshotReply())
    const retry = client.call('sync_v1', request)
    await vi.advanceTimersByTimeAsync(500)
    await retry
    expect(body(1).input.fix.capturedAt).toBe('2026-12-15T10:01:00.100Z')
    expect(body(2)).toEqual(body(1))
    expect(fix.capturedAt).toBe('2026-12-15T10:00:00.200Z')
    await vi.advanceTimersByTimeAsync(10000)
    http.mockResolvedValueOnce(snapshotReply())
    await client.call('sync_v1', request)
    expect(body(3).input).not.toHaveProperty('fix')
  })
})
