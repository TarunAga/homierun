import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Availability, Fix, RpcResponse, Snapshot } from '../../src/contracts'
import { createMatchController, type MatchStorage } from '../../src/match/controller'
import type { CueOutput } from '../../src/match/cues'
import type { WatchOptions } from '../../src/transport'
import { snapshots } from '../fixtures/snapshots'

const { lobbyId } = snapshots.sealed
const start = Date.parse('2026-12-15T10:00:00.000Z')

const reply = (snapshot: Snapshot, tracking: 'good' | null = 'good'): RpcResponse => ({
  ok: true, serverNow: new Date().toISOString(), revision: snapshot.revision, deadline: snapshot.deadline,
  tracking, snapshot,
})

// Metres north of the synthetic zone centre, as degrees of latitude.
const north = (meters: number) => meters / 111_195

function setup({ storage, permission = 'granted' }: {
  storage?: MatchStorage
  permission?: PermissionState
} = {}) {
  const page = Object.assign(new EventTarget(), { visibilityState: 'visible' as DocumentVisibilityState })
  const location = {
    starts: 0, stops: 0, running: 0,
    fix: undefined as ((fix: Fix) => void) | undefined,
    change: undefined as ((state: Availability) => void) | undefined,
  }
  const locks = { requests: 0, live: 0, gate: null as Promise<void> | null }
  const loop = { started: 0, stopped: 0, discarded: 0, offered: [] as Fix[], options: null as WatchOptions | null }
  const output = {
    vibrationSupported: true, soundSupported: true,
    enableSound: vi.fn(async () => true), disableSound: vi.fn(),
    beep: vi.fn(() => true), vibrate: vi.fn(() => true),
  } satisfies CueOutput
  const call = vi.fn(async (name: string, request?: unknown): Promise<RpcResponse> => {
    void name
    void request
    return { ok: true, serverNow: new Date().toISOString(), revision: null, deadline: null,
      tracking: null, snapshot: null }
  })
  const controller = createMatchController({
    lobbyId,
    ports: {
      transport: { ensureSession: async () => {}, call: (name, request) => call(name, request) },
      location: {
        permission: async () => permission,
        start(fix, change) {
          location.starts++
          location.running++
          location.fix = fix
          location.change = change
        },
        stop() {
          location.stops++
          location.running = 0
        },
      },
      wakeLock: {
        async request() {
          locks.requests++
          await locks.gate
          locks.live++
          return { async release() { locks.live-- } }
        },
      },
      mountMap: () => ({ render() {}, pause() {}, resume() {}, destroy() {} }),
      nowMs: () => Date.now(),
    },
    watchLobby(options) {
      loop.started++
      loop.options = options
      return {
        stop() { loop.stopped++ },
        refresh() {},
        offerFix(fix) { loop.offered.push(fix) },
        discardFixes() { loop.discarded++ },
      }
    },
    cueOutput: output,
    storage: storage ?? null,
    visibility: page,
  })
  return {
    controller, location, locks, loop, output, call, page,
    async receive(snapshot: Snapshot) {
      loop.options!.onReply(reply(snapshot))
      await vi.advanceTimersByTimeAsync(0)
    },
    sendFix(metersNorth = 100, accuracyM = 5) {
      location.fix!({ fixId: crypto.randomUUID(), lat: north(metersNorth), lng: 0, accuracyM,
        capturedAt: new Date().toISOString() })
    },
    async visibility(state: DocumentVisibilityState) {
      page.visibilityState = state
      page.dispatchEvent(new Event('visibilitychange'))
      await vi.advanceTimersByTimeAsync(0)
    },
  }
}

beforeEach(() => { vi.useFakeTimers({ now: start }) })
afterEach(() => { vi.useRealTimers() })

async function live(options?: Parameters<typeof setup>[0], snapshot: Snapshot = snapshots.sealed) {
  const app = setup(options)
  app.controller.start()
  await app.receive(snapshot)
  return app
}

describe('one watch and one loop', () => {
  it('starts nothing before the first verified reply and cleans up across a remount', async () => {
    const first = setup()
    first.controller.start()
    expect(first.location.starts).toBe(0)
    first.controller.destroy()
    expect(first.loop.stopped).toBe(1)

    const app = await live()
    await app.receive(snapshots.sealed)
    await app.receive(snapshots.sealed)
    expect(app.loop.started).toBe(1)
    expect(app.location.starts).toBe(1)
    app.sendFix()
    expect(app.loop.offered).toHaveLength(1)
    app.controller.destroy()
    app.controller.destroy()
    expect(app.location.running).toBe(0)
    expect(app.loop.stopped).toBe(1)
    expect(app.locks.live).toBe(0)
  })

  it('waits for a tap before sharing when permission is not granted yet', async () => {
    const app = await live({ permission: 'prompt' })
    expect(app.location.starts).toBe(0)
    expect(app.controller.getState().needsConsent).toBe(true)
    app.controller.shareLocation()
    expect(app.location.starts).toBe(1)
  })
})

describe('location lifecycle', () => {
  it.each([
    ['cancellation', snapshots.cancelled],
    ['finish', snapshots.finished],
    ['visible elimination', { ...snapshots.active, eligible: false }],
  ] as const)('stops location, lock and Pocket Mode on %s', async (_name, next) => {
    const app = await live()
    app.controller.enterPocket()
    await vi.advanceTimersByTimeAsync(0)
    expect(app.locks.live).toBe(1)
    await app.receive(next)
    expect(app.location.running).toBe(0)
    expect(app.locks.live).toBe(0)
    expect(app.controller.getState()).toMatchObject({ pocket: false, sound: 'off', position: null })
    await vi.advanceTimersByTimeAsync(5_000)
    expect(app.location.starts).toBe(1)
  })

  it('withdraws in one action, retries the command and remembers across a reload', async () => {
    const values = new Map<string, string>()
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value) },
      removeItem: (key: string) => { values.delete(key) },
    }
    const app = await live({ storage })
    app.call.mockRejectedValueOnce(new Error('offline'))
    app.controller.stopSharing()
    expect(app.location.running).toBe(0)
    expect(app.loop.discarded).toBe(1)
    await vi.advanceTimersByTimeAsync(0)
    expect(app.controller.getState().stopped).toBe('unconfirmed')
    await app.receive(snapshots.sealed)
    expect(app.controller.getState().stopped).toBe('confirmed')
    expect(app.call.mock.calls.map(([name]) => name)).toEqual(['stop_tracking_v1', 'stop_tracking_v1'])
    expect(app.location.starts).toBe(1)

    const reloaded = await live({ storage })
    expect(reloaded.location.starts).toBe(0)
    reloaded.controller.shareLocation()
    expect(reloaded.location.starts).toBe(1)
    expect(values.size).toBe(0)
  })

  const stopIds = (calls: unknown[][]) =>
    calls.map(([, request]) => (request as { input: { requestId: string } }).input.requestId)

  it('gives every new withdrawal its own requestId after a lost reply, and reuses it only to retry', async () => {
    const app = await live()
    app.call.mockRejectedValueOnce(new Error('reply lost')).mockRejectedValueOnce(new Error('reply lost'))
    app.controller.stopSharing()
    await vi.advanceTimersByTimeAsync(0)
    await app.receive(snapshots.sealed)
    app.controller.shareLocation()
    app.controller.stopSharing()
    await vi.advanceTimersByTimeAsync(0)
    const [first, retry, second] = stopIds(app.call.mock.calls)
    expect(retry).toBe(first)
    expect(second).not.toBe(first)
  })

  it('sends a later withdrawal as soon as an earlier one still in flight settles', async () => {
    const app = await live()
    let lose = () => {}
    app.call.mockImplementationOnce(() => new Promise<RpcResponse>((_resolve, reject) => {
      lose = () => reject(new Error('reply lost'))
    }))
    app.controller.stopSharing()
    app.controller.shareLocation()
    app.controller.stopSharing()
    expect(app.call).toHaveBeenCalledTimes(1)
    lose()
    await vi.advanceTimersByTimeAsync(0)
    const [first, second] = stopIds(app.call.mock.calls)
    expect(second).not.toBe(first)
    expect(app.controller.getState().stopped).toBe('confirmed')
  })

  it('handles a permission revoked mid-match and recovers on a new tap', async () => {
    const app = await live()
    app.location.change!('denied')
    expect(app.controller.getState()).toMatchObject({ health: 'denied', needsConsent: true })
    await app.receive(snapshots.sealed)
    expect(app.location.starts).toBe(1)
    app.controller.shareLocation()
    expect(app.location.starts).toBe(2)
  })

  it('reports weak and then stale GPS without keeping an old position', async () => {
    const app = await live()
    app.sendFix(100, 40)
    expect(app.controller.getState().health).toBe('weak')
    app.sendFix(100, 5)
    expect(app.controller.getState().health).toBe('ready')
    await vi.advanceTimersByTimeAsync(11_000)
    expect(app.controller.getState()).toMatchObject({ health: 'stale', position: null })
  })
})

describe('deadlines, hidden tabs and resume', () => {
  it('shows Syncing at zero until the next verified reply', async () => {
    const app = await live(undefined, snapshots.dispersal)
    expect(app.controller.getState().secondsLeft).toBe(30)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(app.controller.getState().secondsLeft).toBeNull()
    await app.receive(snapshots.sealed)
    expect(app.controller.getState().secondsLeft).toBe(300)
  })

  it('stops the watch while hidden and waits for server state before a new fix and lock', async () => {
    const app = await live()
    app.controller.enterPocket()
    await vi.advanceTimersByTimeAsync(0)
    await app.visibility('hidden')
    expect(app.location.running).toBe(0)
    expect(app.locks.live).toBe(0)
    expect(app.controller.getState()).toMatchObject({ secondsLeft: null, wake: 'released', position: null })
    await app.visibility('visible')
    expect(app.location.starts).toBe(1)
    expect(app.locks.requests).toBe(1)
    await app.receive(snapshots.sealed)
    expect(app.location.starts).toBe(2)
    expect(app.location.running).toBe(1)
    expect(app.locks.requests).toBe(2)
    expect(app.controller.getState()).toMatchObject({ wake: 'held', pocket: true })
  })

  it('flags a lost-coverage gap only after more than 30 hidden seconds in a round', async () => {
    const app = await live()
    for (const [seconds, expected] of [[30, null], [31, 31]] as const) {
      await app.visibility('hidden')
      await vi.advanceTimersByTimeAsync(seconds * 1000)
      await app.visibility('visible')
      await app.receive(snapshots.sealed)
      expect(app.controller.getState().awaySeconds).toBe(expected)
    }
    await app.receive(snapshots.intermission)
    expect(app.controller.getState().awaySeconds).toBeNull()
  })

  it('releases a wake lock that resolves after Pocket Mode exits', async () => {
    const app = await live()
    let resolve = () => {}
    app.locks.gate = new Promise<void>(done => { resolve = done })
    app.controller.enterPocket()
    app.controller.exitPocket()
    resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(app.locks).toMatchObject({ requests: 1, live: 0 })
    expect(app.controller.getState().wake).toBe('off')
  })
})

describe('unavailable games', () => {
  it('stops sharing when membership is gone and shows readable finished results', async () => {
    const app = await live()
    app.call.mockResolvedValueOnce(reply(snapshots.finished, null))
    app.loop.options!.onReply({ ok: false, code: 'NOT_MEMBER' })
    await vi.advanceTimersByTimeAsync(0)
    expect(app.location.running).toBe(0)
    expect(app.call).toHaveBeenCalledWith('resume_v1', expect.anything())
    expect(app.controller.getState()).toMatchObject({ connection: 'ok', snapshot: { phase: 'finished' } })
  })
})

describe('sealed secrecy', () => {
  async function record(selfSeatId: string, extra: object) {
    vi.setSystemTime(start)
    const app = setup()
    const log: unknown[][] = []
    app.output.beep.mockImplementation((...args: unknown[]) => log.push(['beep', Date.now(), ...args]) > 0)
    app.output.vibrate.mockImplementation((...args: unknown[]) => log.push(['vibrate', Date.now(), ...args]) > 0)
    app.controller.start()
    app.controller.subscribe(() => {
      const { snapshot, ...state } = app.controller.getState()
      log.push([snapshot?.phase, state])
    })
    const view = (snapshot: Snapshot) => ({ ...snapshot, selfSeatId, ...extra }) as unknown as Snapshot
    await app.receive(view(snapshots.dispersal))
    await app.controller.setSound(true)
    app.controller.setVibration(true)
    await app.receive(view(snapshots.sealed))
    for (const meters of [100, 190, 230]) {
      app.sendFix(meters)
      await vi.advanceTimersByTimeAsync(16_000)
      await app.receive(view(snapshots.sealed))
    }
    app.controller.destroy()
    return log
  }

  it('gives identical state and cues for equivalent GPS, whatever the hidden truth is', async () => {
    const first = await record(snapshots.sealed.roster[1]!.seatId, {})
    const second = await record(snapshots.sealed.roster[2]!.seatId, { eligible: false })
    expect(first.filter(entry => entry[0] === 'vibrate').length).toBeGreaterThan(3)
    expect(second).toEqual(first)
  })
})
