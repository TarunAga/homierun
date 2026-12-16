import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { deferred } from './deferred'
import type { Availability, Fix } from '../../src/contracts'
import { createBrowserLocationProvider, firstFixTimeoutMs } from '../../src/location/browser'
import { maxAccuracyM, trackingHealth } from '../../src/location/status'

class Visibility extends EventTarget {
  visibilityState: DocumentVisibilityState = 'visible'
  set(value: DocumentVisibilityState) {
    this.visibilityState = value
    this.dispatchEvent(new Event('visibilitychange'))
  }
}

const startAt = Date.parse('2026-12-15T12:00:00.000Z')
function position(timestamp = Date.now(), latitude = 1, accuracy = 5): GeolocationPosition {
  const coords = { latitude, longitude: 2, accuracy, altitude: null, altitudeAccuracy: null,
    heading: null, speed: null, toJSON: () => ({}) }
  return { timestamp, coords, toJSON: () => ({}) }
}

function location(fallbackToApproximate = false) {
  const visibility = new Visibility()
  const watches: PositionCallback[] = []
  const requests: PositionCallback[] = []
  let error: PositionErrorCallback | null | undefined
  const geolocation: Geolocation = {
    watchPosition: vi.fn((callback, failure) => {
      watches.push(callback)
      error = failure
      return watches.length
    }),
    getCurrentPosition: vi.fn(callback => { requests.push(callback) }),
    clearWatch: vi.fn(),
  }
  let sequence = 0
  const onEvent = vi.fn()
  const beforeResume = vi.fn(async () => {})
  const provider = createBrowserLocationProvider({
    geolocation, permissions: null, visibility, beforeResume, onEvent, fallbackToApproximate,
    createFixId: () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, '0')}`,
  })
  const fixes: Fix[] = []
  const state = vi.fn<(value: Availability) => void>()
  function start() { provider.start(fix => fixes.push(fix), state) }
  return {
    provider, geolocation, state, onEvent, beforeResume, visibility, watches, requests,
    start, fixes, fail: (code: number) => error?.({ code, message: '', PERMISSION_DENIED: 1, POSITION_UNAVAILABLE: 2, TIMEOUT: 3 }),
  }
}

describe('foreground browser fixes', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(startAt) })
  afterEach(() => { vi.useRealTimers() })

  it('keeps one zero-cache watch and raw capture timestamps, rejecting invalid and repeated fixes', () => {
    const run = location()
    run.start()
    run.start()
    expect(run.geolocation.watchPosition).toHaveBeenCalledTimes(1)
    expect(run.geolocation.watchPosition).toHaveBeenCalledWith(expect.any(Function), expect.any(Function), {
      enableHighAccuracy: true, maximumAge: 0, timeout: 8_000,
    })
    run.watches[0]!(position(startAt - 550))
    run.watches[0]!(position(startAt - 550, 1.01))
    run.watches[0]!(position(startAt - 600))
    run.watches[0]!(position(startAt - 11_000))
    run.watches[0]!(position(startAt + 2_001))
    run.watches[0]!(position(startAt, 91))
    run.watches[0]!(position(startAt, 1.02, 13))
    expect(run.fixes.map(fix => [fix.capturedAt, fix.lat, fix.accuracyM])).toEqual([
      ['2026-12-15T11:59:59.450Z', 1, 5],
      ['2026-12-15T12:00:00.000Z', 1.02, 13],
    ])
    expect(new Set(run.fixes.map(fix => fix.fixId)).size).toBe(2)
    expect(run.onEvent.mock.calls.map(([event]) => event.reason ?? event.kind)).toEqual([
      'watching', 'duplicate', 'duplicate', 'stale', 'invalid', 'invalid',
    ])
    run.provider.stop()
    run.watches[0]!(position(startAt + 1))
    expect(run.fixes).toHaveLength(2)
    expect(run.geolocation.clearWatch).toHaveBeenCalledWith(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('requests one uncached refresh after six seconds and backs off after duplicate fixes', () => {
    const run = location()
    run.start()
    run.watches[0]!(position())
    vi.advanceTimersByTime(6_000)
    expect(run.requests).toHaveLength(0)
    vi.advanceTimersByTime(4_000)
    expect(run.requests).toHaveLength(1)
    run.requests[0]!(position(startAt))
    vi.advanceTimersByTime(1_000)
    expect(run.requests).toHaveLength(1)
    vi.advanceTimersByTime(1_000)
    expect(run.requests).toHaveLength(2)
    run.watches[0]!(position())
    run.requests[1]!(position())
    expect(run.fixes).toHaveLength(2)
    expect(run.onEvent).toHaveBeenCalledWith({ kind: 'rejected', reason: 'duplicate' })
    run.provider.stop()
  })

  it('times out when the browser never calls back', async () => {
    const run = location()
    run.start()
    await vi.advanceTimersByTimeAsync(firstFixTimeoutMs - 1)
    expect(run.state).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(run.state).toHaveBeenCalledExactlyOnceWith('timeout')
    expect(run.watches).toHaveLength(1)
    run.provider.stop()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('replaces a silent watch with one standard-accuracy watch when enabled', async () => {
    const run = location(true)
    run.start()
    await vi.advanceTimersByTimeAsync(firstFixTimeoutMs)
    expect(run.requests).toHaveLength(0)
    expect(run.state).toHaveBeenCalledExactlyOnceWith('timeout')
    expect(run.geolocation.clearWatch).toHaveBeenCalledExactlyOnceWith(1)
    expect(run.geolocation.watchPosition).toHaveBeenLastCalledWith(expect.any(Function), expect.any(Function), {
      enableHighAccuracy: false, maximumAge: 0, timeout: firstFixTimeoutMs,
    })
    run.watches[0]!(position())
    expect(run.fixes).toHaveLength(0)
    run.watches[1]!(position(Date.now(), 1, 55))
    expect(run.fixes).toMatchObject([{ accuracyM: 55 }])
    run.provider.stop()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('waits for foreground sync and drops callbacks and captures buffered during the pause', async () => {
    const run = location()
    const sync = deferred<void>()
    run.beforeResume.mockReturnValue(sync.promise)
    run.start()
    run.visibility.set('hidden')
    vi.advanceTimersByTime(1_000)
    run.watches[0]!(position())
    expect(run.fixes).toHaveLength(0)
    run.visibility.set('visible')
    await Promise.resolve()
    expect(run.beforeResume).toHaveBeenCalledOnce()
    expect(run.watches).toHaveLength(1)
    sync.resolve(undefined)
    await vi.advanceTimersByTimeAsync(0)
    expect(run.watches).toHaveLength(2)
    run.watches[1]!(position(startAt))
    run.watches[1]!(position())
    expect(run.fixes).toHaveLength(1)
    run.provider.stop()
    run.visibility.set('hidden')
    run.visibility.set('visible')
    expect(run.watches).toHaveLength(2)
  })

  it('serializes refresh attempts across sessions and reports denial distinctly', () => {
    const run = location()
    run.start()
    run.fail(3)
    run.fail(2)
    vi.advanceTimersByTime(7_000)
    run.provider.stop()
    run.start()
    vi.advanceTimersByTime(7_000)
    expect(run.requests).toHaveLength(1)
    run.requests[0]!(position())
    vi.advanceTimersByTime(1_000)
    expect(run.requests).toHaveLength(2)
    run.fail(1)
    run.requests[1]!(position())
    expect(run.fixes).toHaveLength(0)
    // The restarted watch remains silent through its independent first-fix deadline.
    expect(run.state.mock.calls.flat()).toEqual(['timeout', 'unavailable', 'timeout', 'denied'])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('reports permission state where available and handles unsupported permission queries', async () => {
    const run = location()
    await expect(run.provider.permission()).resolves.toBe('prompt')
    await expect(createBrowserLocationProvider({ geolocation: null }).permission()).resolves.toBe('unsupported')
    const provider = createBrowserLocationProvider({
      geolocation: run.geolocation,
      permissions: { query: vi.fn().mockRejectedValue(new TypeError('Unsupported descriptor')) },
    })
    await expect(provider.permission()).resolves.toBe('prompt')
    expect(await createBrowserLocationProvider({
      geolocation: run.geolocation,
      permissions: { query: vi.fn().mockResolvedValue({ state: 'denied' }) },
    }).permission()).toBe('denied')
  })
})

it('marks accuracy and age independently of browser transport errors', () => {
  const fix = { fixId: '00000000-0000-4000-8000-000000000001', lat: 1, lng: 2, accuracyM: 12.5,
    capturedAt: new Date(startAt).toISOString() }
  const input = { active: true, paused: false, availability: 'available' as const, fix, nowMs: startAt, catchM: 25 }
  expect(maxAccuracyM(50)).toBe(15)
  expect(trackingHealth(input)).toBe('ready')
  expect(trackingHealth({ ...input, fix: { ...fix, accuracyM: 13 } })).toBe('weak')
  expect(trackingHealth({ ...input, nowMs: startAt + 10_001 })).toBe('stale')
  expect(trackingHealth({ ...input, availability: 'timeout' })).toBe('timeout')
  expect(trackingHealth({ ...input, paused: true })).toBe('paused')
  expect(trackingHealth({ ...input, active: false })).toBe('off')
})
