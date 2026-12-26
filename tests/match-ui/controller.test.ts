import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Availability, Boxes, Fix, Moves, RpcResponse, Snapshot } from '../../src/contracts'
import { createMatchController, type MatchStorage } from '../../src/match/controller'
import type { CueOutput } from '../../src/match/cues'
import { TransportError, type WatchOptions } from '../../src/transport'
import { snapshots } from '../fixtures/snapshots'
import { commandReply } from './replies'

const { lobbyId } = snapshots.sealed
const start = Date.parse('2026-12-15T10:00:00.000Z')

const reply = (snapshot: Snapshot, tracking: 'good' | null = 'good') =>
  commandReply(snapshot, new Date().toISOString(), tracking)

// Metres north of the synthetic zone centre, as degrees of latitude.
const north = (meters: number) => meters / 111_195

// A device store shared by several tabs. Every other tab hears about a change, as in a browser.
function deviceStore() {
  const values = new Map<string, string>()
  const tabs: EventTarget[] = []
  return {
    values,
    tab() {
      const events = new EventTarget()
      tabs.push(events)
      const notify = () => tabs.forEach(tab => { if (tab !== events) tab.dispatchEvent(new Event('storage')) })
      const storage: MatchStorage = {
        get length() { return values.size },
        key: index => [...values.keys()][index] ?? null,
        getItem: key => values.get(key) ?? null,
        setItem(key, value) { values.set(key, value); notify() },
        removeItem(key) { if (values.delete(key)) notify() },
      }
      return { storage, storageEvents: events }
    },
  }
}

function setup({ storage, storageEvents, permission = 'granted' }: {
  storage?: MatchStorage
  storageEvents?: EventTarget
  permission?: PermissionState
} = {}) {
  const page = Object.assign(new EventTarget(), { visibilityState: 'visible' as DocumentVisibilityState })
  const location = {
    starts: 0, stops: 0, running: 0,
    fix: undefined as ((fix: Fix) => void) | undefined,
    change: undefined as ((state: Availability) => void) | undefined,
  }
  const locks = { requests: 0, live: 0, gate: null as Promise<void> | null }
  const loop = { started: 0, stopped: 0, discarded: 0, refreshed: 0, offered: [] as Fix[], options: null as WatchOptions | null }
  const output = {
    vibrationSupported: true, soundSupported: true,
    enableSound: vi.fn(async () => true), disableSound: vi.fn(),
    beep: vi.fn(() => true), play: vi.fn(() => true), vibrate: vi.fn(() => true),
  } satisfies CueOutput
  const call = vi.fn(async (name: string, request?: unknown, signal?: AbortSignal): Promise<RpcResponse> => {
    void name
    void request
    void signal
    return reply(snapshots.sealed)
  })
  const controller = createMatchController({
    lobbyId,
    ports: {
      transport: { ensureSession: async () => {}, call: (name, request, signal) => signal ? call(name, request, signal) : call(name, request) },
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
        refresh() { loop.refreshed++ },
        offerFix(fix) { loop.offered.push(fix) },
        discardFixes() { loop.discarded++ },
      }
    },
    cueOutput: output,
    storage: storage ?? null,
    ...(storageEvents ? { storageEvents } : {}),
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

describe('mystery boxes', () => {
  const mysteryBoxes = [{ lat: 0.001, lng: 0 }]
  const active = { ...snapshots.active, settings: { ...snapshots.active.settings, mysteryBoxes } }
  const sonar = (pulse: number): Boxes => ({ own: { state: 'open', power: 'sonar', pulse, withinM: 50 } })
  const send = (app: ReturnType<typeof setup>, boxes: Boxes) =>
    app.loop.options!.onReply({ ...reply(active), boxes } as RpcResponse)

  it('announces every sonar answer, even when it is the same again', async () => {
    const app = await live({}, active)
    const said = new Set<string>()
    let texts = 0
    app.controller.subscribe(() => {
      const { announcement } = app.controller.getState()
      if (announcement.includes('Sonar:') && !said.has(announcement)) texts++
      said.clear()
      said.add(announcement)
    })
    for (const pulse of [40, 41, 42, 43]) send(app, sonar(pulse))
    expect(texts).toBe(3)
    // The same reply twice is no news.
    send(app, sonar(43))
    expect(texts).toBe(3)
  })

  it('counts each blocked hider down and stops at the end of the safe time', async () => {
    const app = await live({}, active)
    const [first, , third] = active.roster
    const at = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString()
    send(app, { own: { state: 'none' }, blockedBy: [
      { seatId: first!.seatId, safeUntil: at(20) }, { seatId: third!.seatId, safeUntil: at(5) }] })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(app.controller.getState().blocked.map(entry => entry.seconds)).toEqual([19, 4])
    await vi.advanceTimersByTimeAsync(5_000)
    expect(app.controller.getState().blocked).toEqual([{ seatId: first!.seatId, seconds: 14 }])
  })
})

describe('snitching and taunts', () => {
  const active = { ...snapshots.active, settings: { ...snapshots.active.settings, snitch: true, taunt: true } } as const
  const seatId = active.leaderSeatId
  const at = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString()
  const withMoves = (moves: Moves) => ({ ...reply(active), moves }) as RpcResponse
  const plays = (app: ReturnType<typeof setup>) => app.call.mock.calls.filter(([name]) => name === 'play_move_v1')
    .map(([, request]) => (request as { input: Record<string, string> }).input)
  async function offered() {
    const app = await live({}, active)
    app.controller.setVibration(true)
    app.loop.options!.onReply(withMoves({}))
    app.loop.options!.onReply(withMoves({ offer: { seatId, until: at(13) } }))
    await vi.advanceTimersByTimeAsync(0)
    return app
  }
  const pulses = (app: ReturnType<typeof setup>) =>
    (app.output.vibrate.mock.calls as unknown as [number[]][]).filter(([pattern]) => pattern.length === 9).length

  it('keeps calling while the offer is open, and stops at its end', async () => {
    const app = await offered()
    expect(app.controller.getState()).toMatchObject({ moves: { offer: { seatId, seconds: 13 } }, announcement: expect.stringContaining('caught you') })
    await vi.advanceTimersByTimeAsync(6_000)
    expect(pulses(app)).toBe(3)
    await vi.advanceTimersByTimeAsync(7_100)
    expect(app.controller.getState().moves?.offer).toBeNull()
    const before = pulses(app)
    await vi.advanceTimersByTimeAsync(6_000)
    expect(pulses(app)).toBe(before)
  })

  it('shows the answer at once, and sends one command for two taps', async () => {
    const app = await offered()
    app.call.mockResolvedValueOnce(withMoves({ safe: { seatId, until: at(20) } }))
    void app.controller.play('snitch')
    void app.controller.play('accept')
    expect(app.controller.getState().moving).toBe('snitch')
    await vi.advanceTimersByTimeAsync(0)
    expect(plays(app)).toMatchObject([{ move: 'snitch' }])
    expect(app.controller.getState()).toMatchObject({
      moving: null, moveProblem: null, moves: { offer: null, safe: { seconds: 20 } }, announcement: expect.stringContaining('You snitched') })
  })

  it('repeats the same command after a lost reply, and a new one after a refusal', async () => {
    const app = await offered()
    app.call.mockRejectedValueOnce(new TransportError('NETWORK'))
    await app.controller.play('snitch')
    expect(app.controller.getState()).toMatchObject({ moving: null, moveProblem: expect.stringContaining('Can’t reach') })
    app.call.mockResolvedValueOnce({ ok: false, code: 'PHASE_CHANGED' })
    await app.controller.play('snitch')
    expect(app.controller.getState()).toMatchObject({ connection: 'ok', moveProblem: 'Too late to choose.' })
    app.call.mockRejectedValueOnce(new TransportError('SUPERSEDED'))
    await app.controller.play('snitch')
    expect(app.controller.getState().moveProblem).toBeNull()
    const [first, second, third] = plays(app).map(input => input.requestId)
    expect(second).toBe(first)
    expect(third).not.toBe(first)
    expect(app.loop.refreshed).toBe(3)
  })

  it('sends a new command for the same taunt in the next round', async () => {
    const app = await live({}, active)
    app.call.mockRejectedValue(new TransportError('NETWORK'))
    await app.controller.play('taunt', 'laugh')
    await app.controller.play('taunt', 'laugh')
    await app.receive({ ...active, roundIndex: 3, revision: active.revision + 2 })
    await app.controller.play('taunt', 'laugh')
    const [first, again, next] = plays(app).map(input => input.requestId)
    expect(again).toBe(first)
    expect(next).not.toBe(first)
  })

  it('ignores the moves of a sync that the server handled before the answer', async () => {
    const app = await offered()
    const old = withMoves({ offer: { seatId, until: at(13) } })
    await vi.advanceTimersByTimeAsync(500)
    app.call.mockResolvedValueOnce(withMoves({ safe: { seatId, until: at(20) } }))
    await app.controller.play('snitch')
    app.loop.options!.onReply(old)
    expect(app.controller.getState()).toMatchObject({ moves: { offer: null, safe: { seconds: 20 } }, announcement: expect.stringContaining('You snitched') })
  })

  it('takes a problem away after a while', async () => {
    const app = await live({}, active)
    app.call.mockResolvedValueOnce({ ok: false, code: 'NOT_READY' })
    await app.controller.play('taunt', 'chicken')
    expect(plays(app)).toMatchObject([{ move: 'taunt', sound: 'chicken' }])
    expect(app.controller.getState().moveProblem).toContain('GPS')
    await vi.advanceTimersByTimeAsync(6_500)
    expect(app.controller.getState().moveProblem).toBeNull()
  })

  it('claims nothing after a hidden spell until a fresh reply', async () => {
    const app = await offered()
    await app.visibility('hidden')
    await app.visibility('visible')
    expect(app.controller.getState().moves?.offer).toBeNull()
    // A late answer to a command is not a verified state.
    app.call.mockResolvedValueOnce(withMoves({ safe: { seatId, until: at(20) } }))
    await app.controller.play('snitch')
    expect(app.controller.getState()).toMatchObject({ resuming: true, moves: { safe: null } })
  })

  it('lets a player answer after Stop sharing, but not a spectator', async () => {
    const app = await offered()
    app.controller.stopSharing()
    await app.controller.play('accept')
    expect(plays(app)).toHaveLength(1)
    const out = await live({}, { ...active, eligible: false })
    await out.controller.play('taunt')
    expect(plays(out)).toHaveLength(0)
  })
})

describe('one watch and one loop', () => {
  it('tells a missing guest session apart from a lost network', async () => {
    const app = await live()
    app.loop.options!.onError(new TransportError('SESSION'))
    expect(app.controller.getState()).toMatchObject({ connection: 'lost', sessionLost: true })
    app.loop.options!.onError(new TransportError('NETWORK'))
    expect(app.controller.getState()).toMatchObject({ connection: 'lost', sessionLost: false })
    app.loop.options!.onError(new TransportError('SESSION'))
    await app.receive(snapshots.sealed)
    expect(app.controller.getState()).toMatchObject({ connection: 'ok', sessionLost: false })
  })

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

  // A server that never answers, as the real transport behaves until its signal is aborted.
  const hang = (_name: string, _request?: unknown, signal?: AbortSignal) =>
    new Promise<RpcResponse>((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
  const signals = (calls: unknown[][]) => calls.map(call => (call[2] as AbortSignal).aborted)

  it('cancels a held withdrawal when the player shares again', async () => {
    const app = await live()
    app.call.mockImplementationOnce(hang)
    app.controller.stopSharing()
    app.controller.shareLocation()
    expect(signals(app.call.mock.calls)).toEqual([true])
    await app.receive(snapshots.sealed)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(app.call).toHaveBeenCalledTimes(1)
    expect(app.controller.getState().stopped).toBe('no')
    expect(app.location.running).toBe(1)
  })

  it('sends a newer withdrawal at once under its own requestId and cancels the held one', async () => {
    const app = await live()
    app.call.mockImplementationOnce(hang)
    app.controller.stopSharing()
    app.controller.shareLocation()
    app.controller.stopSharing()
    expect(app.call).toHaveBeenCalledTimes(2)
    expect(signals(app.call.mock.calls)).toEqual([true, false])
    await vi.advanceTimersByTimeAsync(0)
    const [first, second] = stopIds(app.call.mock.calls)
    expect(second).not.toBe(first)
    expect(app.controller.getState().stopped).toBe('confirmed')
  })

  it('tries once more on unmount, lets a held withdrawal finish, and cancels it on a later consent', async () => {
    const app = await live()
    app.call.mockRejectedValueOnce(new Error('offline')).mockImplementationOnce(hang)
    app.controller.stopSharing()
    await vi.advanceTimersByTimeAsync(0)
    app.controller.destroy()
    expect(app.call).toHaveBeenCalledTimes(2)
    const [first, retry] = stopIds(app.call.mock.calls)
    expect(retry).toBe(first)
    expect(signals(app.call.mock.calls)[1]).toBe(false)

    const next = await live()
    next.controller.shareLocation()
    expect(signals(app.call.mock.calls)[1]).toBe(true)
  })

  it('sends nothing on unmount once the server has confirmed', async () => {
    const app = await live()
    app.controller.stopSharing()
    await vi.advanceTimersByTimeAsync(0)
    app.controller.destroy()
    expect(app.call).toHaveBeenCalledTimes(1)
  })

  it('waits for retryAfterMs before retrying a withdrawal', async () => {
    const app = await live()
    app.call.mockResolvedValueOnce({ ok: false, code: 'RATE_LIMITED', retryAfterMs: 7_000 })
    app.controller.stopSharing()
    await vi.advanceTimersByTimeAsync(6_999)
    await app.receive(snapshots.sealed)
    expect(app.call).toHaveBeenCalledTimes(1)
    expect(app.controller.getState().stopped).toBe('unconfirmed')
    await vi.advanceTimersByTimeAsync(1)
    await app.receive(snapshots.sealed)
    const [first, retry] = stopIds(app.call.mock.calls)
    expect(retry).toBe(first)
    expect(app.controller.getState().stopped).toBe('confirmed')
  })

  it('counts a reply overtaken by a newer sync as confirmed', async () => {
    const app = await live()
    app.call.mockRejectedValueOnce(new TransportError('SUPERSEDED'))
    app.controller.stopSharing()
    await vi.advanceTimersByTimeAsync(0)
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

describe('the Stop sharing choice on this device', () => {
  it('holds in a new tab until an explicit tap to share again', async () => {
    const device = deviceStore()
    const first = await live(device.tab())
    first.controller.stopSharing()
    first.controller.destroy()

    const second = await live(device.tab())
    await second.receive(snapshots.sealed)
    expect(second.location.starts).toBe(0)
    expect(second.controller.getState().stopped).toBe('confirmed')
    second.controller.shareLocation()
    expect(second.location.starts).toBe(1)

    const third = await live(device.tab())
    expect(third.location.starts).toBe(1)
  })

  it('stops other open tabs, and never starts their GPS when one tab shares again', async () => {
    const device = deviceStore()
    const first = await live(device.tab())
    const second = await live(device.tab())
    expect(second.location.running).toBe(1)
    first.controller.stopSharing()
    expect(second.location.running).toBe(0)
    expect(second.controller.getState()).toMatchObject({ position: null, pocket: false })
    await second.receive(snapshots.sealed)
    expect(second.location.running).toBe(0)

    first.controller.shareLocation()
    await second.receive(snapshots.sealed)
    expect(first.location.running).toBe(1)
    expect(second.location.running).toBe(0)
    expect(second.controller.getState()).toMatchObject({ stopped: 'no', needsConsent: true })
  })

  it('obeys a choice made elsewhere even when the storage event was missed', async () => {
    const device = deviceStore()
    const { storage } = device.tab()
    const app = await live({ storage })
    await app.visibility('hidden')
    device.values.set(`homierun:stopped:${lobbyId}`, String(start))
    await app.visibility('visible')
    await app.receive(snapshots.sealed)
    expect(app.location.running).toBe(0)
    expect(app.location.starts).toBe(1)
  })

  it('stores only the lobby and a time, and removes them when the match ends', async () => {
    for (const end of [snapshots.finished, snapshots.cancelled]) {
      const device = deviceStore()
      const app = await live(device.tab())
      app.controller.stopSharing()
      expect([...device.values]).toEqual([[`homierun:stopped:${lobbyId}`, String(Date.now())]])
      await app.receive(end)
      expect(device.values.size).toBe(0)
    }
  })

  it('clears choices left by matches that ended while the game was closed', async () => {
    const device = deviceStore()
    const day = 24 * 3600 * 1000
    device.values.set('homierun:stopped:ended', String(start - day - 1))
    device.values.set('homierun:stopped:recent', String(start - day + 1))
    device.values.set('homierun:other', '1')
    device.values.set(`homierun:stopped:${lobbyId}`, String(start - 2 * day))
    const app = await live(device.tab())
    expect([...device.values.keys()]).toEqual(
      ['homierun:stopped:recent', 'homierun:other', `homierun:stopped:${lobbyId}`])
    expect(app.location.starts).toBe(0)
  })

  it('still stops when the browser refuses storage', async () => {
    const refuse = () => { throw new Error('blocked') }
    const app = await live({ storage: { getItem: refuse, setItem: refuse, removeItem: refuse } })
    app.controller.stopSharing()
    await app.receive(snapshots.sealed)
    expect(app.location.running).toBe(0)
    expect(app.controller.getState().stopped).toBe('confirmed')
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

  // Hidden from one time after Start to another, in seconds. Round 1 runs 30–330, round 2 360–600,
  // round 3 626–806.
  async function hide(app: Awaited<ReturnType<typeof live>>, from: number, to: number, back: Snapshot) {
    await vi.advanceTimersByTimeAsync(start + from * 1000 - Date.now())
    await app.visibility('hidden')
    await vi.advanceTimersByTimeAsync((to - from) * 1000)
    await app.visibility('visible')
    await app.receive(back)
  }
  const { sealed, intermission, active, dispersal } = snapshots
  const third = { ...active, roundIndex: 3, revision: 16, deadline: '2026-12-15T10:13:26.000Z',
    currentZone: { radiusM: 144.5, boundary: null }, nextZone: { radiusM: 122.825, boundary: null } }

  it.each([
    ['30 s inside a round', 60, 90, sealed, sealed, null],
    ['31 s inside a round', 60, 91, sealed, sealed, 31],
    ['a break with a little play on each side', 310, 380, sealed, active, null],
    ['the end of a round, returning in the break', 290, 340, sealed, intermission, 40],
    ['dispersal and the first seconds of play', 5, 55, dispersal, sealed, null],
    ['the break and the start of the next round', 335, 395, intermission, active, 35],
    ['a whole round', 20, 340, dispersal, intermission, 300],
    ['parts of several rounds', 230, 660, sealed, third, 100 + 240 + 34],
  ] as const)('estimates lost coverage for %s', async (_name, from, to, before, after, expected) => {
    const app = await live(undefined, before)
    await hide(app, from, to, after)
    expect(app.controller.getState().awaySeconds).toBe(expected)
  })

  it('counts a missed 30 s round, which has no reading at all', async () => {
    const settings = { ...sealed.settings, roundSeconds: [30, 240, 180, 120, 60] }
    const app = await live(undefined, { ...dispersal, settings })
    await hide(app, 25, 65, { ...intermission, settings, deadline: '2026-12-15T10:01:30.000Z' })
    expect(app.controller.getState().awaySeconds).toBe(30)
  })

  it('keeps the notice for the rest of the match and adds later losses', async () => {
    const app = await live()
    await hide(app, 60, 105, sealed)
    await app.receive(intermission)
    expect(app.controller.getState().awaySeconds).toBe(45)
    await hide(app, 400, 440, active)
    expect(app.controller.getState().awaySeconds).toBe(85)
    await app.receive(third)
    expect(app.controller.getState().awaySeconds).toBe(85)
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

describe('a missed first break', () => {
  const later = { ...snapshots.active, roundIndex: 3, revision: 16, deadline: '2026-12-15T10:13:26.000Z',
    currentZone: { radiusM: 144.5, boundary: null }, nextZone: { radiusM: 122.825, boundary: null } }

  it('shows the reveal once to a player who was away for it', async () => {
    const device = deviceStore()
    const app = await live(device.tab())
    expect(app.controller.getState().reveal).toBe(false)
    await app.visibility('hidden')
    await app.visibility('visible')
    await app.receive(snapshots.active)
    expect(app.controller.getState().reveal).toBe(true)
    expect(app.controller.getState().announcement).toBe('Taggers are revealed. You are a hider. Round 2 of 5 started.')
    await app.receive({ ...snapshots.active, revision: 15 })
    expect(app.controller.getState().reveal).toBe(true)
    await app.receive(later)
    expect(app.controller.getState().reveal).toBe(false)

    const reopened = await live(device.tab(), later)
    expect(reopened.controller.getState().reveal).toBe(false)
    await reopened.receive(snapshots.finished)
    expect(device.values.size).toBe(0)
  })

  it('does not repeat the reveal for a player who saw it in the break', async () => {
    const app = await live(undefined, snapshots.intermission)
    expect(app.controller.getState().reveal).toBe(true)
    await app.receive(snapshots.active)
    expect(app.controller.getState().reveal).toBe(false)
  })

  it('keeps the reveal for a player who spent the break in Pocket Mode', async () => {
    const app = await live()
    app.controller.enterPocket()
    await app.receive(snapshots.intermission)
    await app.receive(snapshots.active)
    app.controller.exitPocket()
    expect(app.controller.getState().reveal).toBe(true)
    await app.receive(later)
    expect(app.controller.getState().reveal).toBe(false)
  })
})

describe('elimination after the reveal', () => {
  const out = (snapshot: typeof snapshots.active | typeof snapshots.intermission) => ({
    ...snapshot, eligible: false, revision: snapshot.revision + 1,
    roster: snapshot.roster.map(member => member.seatId === snapshot.selfSeatId
      ? { ...member, outcome: 'disqualified' as const } : member),
  }) as Snapshot

  async function alerted(snapshot: Snapshot) {
    const app = await live(undefined, snapshot)
    await app.controller.setSound(true)
    app.controller.setVibration(true)
    app.controller.enterPocket()
    app.output.beep.mockClear()
    app.output.vibrate.mockClear()
    return app
  }

  it('announces it and gives one final cue in the middle of a round', async () => {
    const app = await alerted(snapshots.active)
    await app.receive(out(snapshots.active))
    expect(app.controller.getState()).toMatchObject({ pocket: false, sound: 'off', vibration: false })
    expect(app.controller.getState().announcement).toMatch(/^You are out: left the zone\. Location sharing has stopped/)
    expect(app.output.beep).toHaveBeenCalledTimes(1)
    expect(app.output.vibrate.mock.calls).toEqual([[[600, 200, 600]]])
    await app.receive({ ...out(snapshots.active), revision: 30 })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(app.output.vibrate).toHaveBeenCalledTimes(1)
  })

  it('says so at the reveal instead of sending the player inside the new boundary', async () => {
    const app = await alerted(snapshots.sealed)
    await app.receive(out(snapshots.intermission))
    const { announcement } = app.controller.getState()
    expect(announcement).toMatch(/You are out: left the zone.*Taggers are revealed/)
    expect(announcement).not.toMatch(/Move inside/)
    expect(app.output.vibrate.mock.calls).toEqual([[[600, 200, 600]]])
  })

  it('keeps later phase announcements for a spectator free of instructions and cues', async () => {
    const app = await live(undefined, out(snapshots.active))
    await app.receive({ ...out(snapshots.intermission), revision: 40, deadline: '2026-12-15T10:10:26.000Z',
      currentZone: { radiusM: 144.5, boundary: null }, nextZone: { radiusM: 122.825, boundary: null } } as Snapshot)
    expect(app.controller.getState().announcement).toBe('Break between rounds.')
    expect(app.output.vibrate).not.toHaveBeenCalled()
  })
})

describe('a slow sound request', () => {
  async function pending(change: (app: Awaited<ReturnType<typeof live>>) => unknown) {
    const app = await live(undefined, snapshots.active)
    let allow = () => {}
    app.output.enableSound.mockImplementationOnce(() => new Promise<boolean>(resolve => {
      allow = () => resolve(true)
    }))
    const request = app.controller.setSound(true)
    await change(app)
    // Elimination has its own final cue. Only the late confirmation beep is wrong.
    app.output.beep.mockClear()
    allow()
    await request
    return app
  }

  it.each([
    ['Stop sharing', app => app.controller.stopSharing()],
    ['elimination', app => app.receive({ ...snapshots.active, eligible: false })],
    ['turning sound off', app => app.controller.setSound(false)],
    ['leaving the screen', app => app.controller.destroy()],
  ] as [string, (app: Awaited<ReturnType<typeof live>>) => unknown][])(
    'is discarded after %s', async (_name, change) => {
      const app = await pending(change)
      expect(app.controller.getState().sound).toBe('off')
      expect(app.output.beep).not.toHaveBeenCalled()
    })

  it('lets only the newest request report a result', async () => {
    const app = await pending(async ({ controller }) => {
      await controller.setSound(false)
      await controller.setSound(true)
    })
    expect(app.controller.getState().sound).toBe('on')
    expect(app.output.beep).not.toHaveBeenCalled()
  })
})

describe('unavailable games', () => {
  it('lets the player check for results again after the lookup fails, and respects a retry delay', async () => {
    const app = await live()
    app.call.mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ ok: false, code: 'RATE_LIMITED', retryAfterMs: 5_000 })
      .mockResolvedValueOnce(reply(snapshots.finished, null))
    app.loop.options!.onReply({ ok: false, code: 'NOT_MEMBER' })
    await vi.advanceTimersByTimeAsync(0)
    expect(app.controller.getState()).toMatchObject({ connection: 'gone', results: 'failed' })
    app.controller.retryResults()
    app.controller.retryResults()
    await vi.advanceTimersByTimeAsync(0)
    expect(app.call).toHaveBeenCalledTimes(2)
    expect(app.controller.getState().results).toBe('failed')
    app.controller.retryResults()
    expect(app.controller.getState().results).toBe('checking')
    await vi.advanceTimersByTimeAsync(4_999)
    expect(app.call).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(app.controller.getState()).toMatchObject({ connection: 'ok', snapshot: { phase: 'finished' } })
  })

  it('offers no retry once the server says there is nothing to show', async () => {
    const app = await live()
    app.call.mockResolvedValueOnce({ ok: false, code: 'NOT_MEMBER' })
    app.loop.options!.onReply({ ok: false, code: 'NOT_MEMBER' })
    await vi.advanceTimersByTimeAsync(0)
    expect(app.controller.getState()).toMatchObject({ connection: 'gone', results: 'none' })
  })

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
  // Fields a sealed snapshot must never carry. The screen must not react even if they appear.
  const leaked = { eligible: false, result: { winner: 'taggers' }, roster: snapshots.sealed.roster.map(
    member => ({ ...member, role: 'hider', outcome: 'caught' })) }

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
    app.controller.enterPocket()
    await app.visibility('hidden')
    await vi.advanceTimersByTimeAsync(45_000)
    await app.visibility('visible')
    await app.receive(view(snapshots.sealed))
    expect(app.controller.getState()).toMatchObject({ pocket: true, awaySeconds: 45, reveal: false })
    log.push([app.location.starts, app.location.running, app.locks.requests, app.locks.live])
    app.controller.destroy()
    return log
  }

  it('gives identical state and cues for equivalent GPS, whatever the hidden truth is', async () => {
    const first = await record(snapshots.sealed.roster[1]!.seatId, {})
    const second = await record(snapshots.sealed.roster[2]!.seatId, { eligible: false })
    expect(first.filter(entry => entry[0] === 'vibrate').length).toBeGreaterThan(3)
    expect(second).toEqual(first)
  })

  it('gives identical state and cues when role, outcome and eligibility fields leak in', async () => {
    const { seatId } = snapshots.sealed.roster[1]!
    expect(await record(seatId, leaked)).toEqual(await record(seatId, {}))
  })
})
