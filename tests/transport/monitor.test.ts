import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { RpcRequest, RpcResponse, Snapshot } from '../../src/contracts'
import { createMonitor } from '../../src/transport/monitor'
import { TransportError } from '../../src/transport/session'
import { createServerClock } from '../../src/transport/clock'
import { snapshots } from '../fixtures/snapshots'

const { lobbyId } = snapshots.sealed
const options = { lobbyId, onReply: vi.fn(), onError: vi.fn() }
const page = Object.assign(new EventTarget(), { hidden: false })

function visibility(hidden: boolean) {
  page.hidden = hidden
  page.dispatchEvent(new Event('visibilitychange'))
}

const call = vi.fn<(
  name: string, request: RpcRequest<'sync_v1'>, signal?: AbortSignal,
) => Promise<RpcResponse>>()
const watch = createMonitor({ call: (name, request, signal) =>
  call(name, request as RpcRequest<'sync_v1'>, signal), ensureSession: async () => {} }, () => Date.now())

function reply(snapshot: Snapshot): RpcResponse {
  return { ok: true, serverNow: new Date().toISOString(), revision: snapshot.revision,
    snapshot, deadline: snapshot.deadline, tracking: null }
}
function fix() {
  return { fixId: crypto.randomUUID(), capturedAt: new Date().toISOString(), lat: 0, lng: 0, accuracyM: 4 }
}

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse(snapshots.sealed.deadline) - 1000 })
  vi.stubGlobal('document', page)
  call.mockResolvedValue(reply(snapshots.sealed))
})
afterEach(() => {
  vi.resetAllMocks()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('has one poll across remount, simultaneous triggers and a reveal deadline', async () => {
  const first = watch(options)
  const second = watch(options)
  first.stop()
  expect(call.mock.calls[0]?.[2]?.aborted).toBe(true)
  await Promise.all([second.refresh(), second.refresh()])
  expect(call).toHaveBeenCalledTimes(2)
  expect(options.onReply).toHaveBeenCalledTimes(1)
  second.offerFix(fix())
  call.mockResolvedValue(reply(snapshots.intermission))
  await vi.advanceTimersByTimeAsync(999)
  expect(call).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(1)
  expect(call.mock.calls[2]?.[1].input).toMatchObject({ knownRevision: 12, roundIndex: 1 })
  expect(call.mock.calls[2]?.[1].input).not.toHaveProperty('fix')
  await vi.advanceTimersByTimeAsync(3000)
  expect(call.mock.calls[3]?.[1].input).toMatchObject({ knownRevision: 13, roundIndex: null })
  second.stop()
  await vi.advanceTimersByTimeAsync(9000)
  expect(call).toHaveBeenCalledTimes(4)
})

it('pauses while hidden, then fetches full state before accepting only fresh movement', async () => {
  const loop = watch(options)
  await vi.advanceTimersByTimeAsync(0)
  const before = fix()
  loop.offerFix(before)
  visibility(true)
  await vi.advanceTimersByTimeAsync(40_000)
  expect(call).toHaveBeenCalledTimes(1)
  call.mockResolvedValue(reply(snapshots.active))
  visibility(false)
  await vi.advanceTimersByTimeAsync(0)
  expect(call.mock.calls[1]?.[1].input).toMatchObject({ knownRevision: null, roundIndex: null })
  expect(call.mock.calls[1]?.[1].input).not.toHaveProperty('fix')
  const fresh = fix()
  loop.offerFix(fresh)
  loop.offerFix(before)
  await vi.advanceTimersByTimeAsync(3000)
  expect(call.mock.calls[2]?.[1].input.fix).toEqual(fresh)
  loop.offerFix(fresh)
  await vi.advanceTimersByTimeAsync(3000)
  expect(call.mock.calls[3]?.[1].input).not.toHaveProperty('fix')
  loop.stop()
})

it.each([snapshots.intermission, { ...snapshots.active, eligible: false }, snapshots.active])(
  'drops GPS queued while a phase transition or elimination is in flight ($phase)', async next => {
    const loop = watch(options)
    await vi.advanceTimersByTimeAsync(0)
    call.mockImplementationOnce(async () => {
      await new Promise(resolve => setTimeout(resolve, 50))
      return reply(next)
    })
    const pending = loop.refresh()
    loop.offerFix(fix())
    await vi.advanceTimersByTimeAsync(50)
    await pending
    await loop.refresh()
    expect(call.mock.calls[2]?.[1].input).not.toHaveProperty('fix')
    loop.stop()
  },
)

it('resyncs once without a rejected fix and stops polling at finish', async () => {
  const loop = watch(options)
  await vi.advanceTimersByTimeAsync(0)
  loop.offerFix(fix())
  call.mockResolvedValueOnce({ ok: false, code: 'PHASE_CHANGED' })
    .mockResolvedValueOnce(reply(snapshots.finished))
  await loop.refresh()
  await vi.advanceTimersByTimeAsync(10_000)
  expect(call).toHaveBeenCalledTimes(3)
  expect(call.mock.calls[1]?.[1].input).toHaveProperty('fix')
  expect(call.mock.calls[2]?.[1].input).toMatchObject({ knownRevision: null, roundIndex: null })
  expect(call.mock.calls[2]?.[1].input).not.toHaveProperty('fix')
  expect(options.onReply).toHaveBeenLastCalledWith(expect.objectContaining({ snapshot: snapshots.finished }))
})

it('honors a server retry delay despite foreground and manual refresh triggers', async () => {
  call.mockResolvedValueOnce({ ok: false, code: 'RATE_LIMITED', retryAfterMs: 8000 })
  const loop = watch(options)
  await vi.advanceTimersByTimeAsync(500)
  visibility(true)
  visibility(false)
  await loop.refresh()
  await vi.advanceTimersByTimeAsync(7499)
  expect(call).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(1)
  expect(call).toHaveBeenCalledTimes(2)
  loop.stop()
})

it('counts down with monotonic time and ignores a late response to an older request', async () => {
  const clock = createServerClock()
  const anchor = Date.now()
  const oldStart = performance.now()
  await vi.advanceTimersByTimeAsync(100)
  clock.observe(performance.now(), new Date(anchor + 300).toISOString())
  await vi.advanceTimersByTimeAsync(500)
  clock.observe(oldStart, new Date(anchor).toISOString())
  vi.setSystemTime(anchor + 100_000)
  expect(clock.nowMs()).toBe(anchor + 800)
})

it('syncs as soon as the phone is back online, once, and not after it stopped', async () => {
  const browser = new EventTarget()
  vi.stubGlobal('window', browser)
  call.mockResolvedValue(reply(snapshots.waiting))
  const online = () => browser.dispatchEvent(new Event('online'))
  const loop = watch(options)
  await vi.advanceTimersByTimeAsync(0)
  call.mockRejectedValueOnce(new TransportError('NETWORK'))
  await vi.advanceTimersByTimeAsync(3_000)
  expect(options.onError).toHaveBeenCalledTimes(1)
  expect(call).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(500)
  online()
  online()
  expect(call).toHaveBeenCalledTimes(3)
  await vi.advanceTimersByTimeAsync(0)
  expect(options.onReply).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(2_000)
  expect(call).toHaveBeenCalledTimes(3)

  loop.stop()
  online()
  expect(call).toHaveBeenCalledTimes(3)
})
