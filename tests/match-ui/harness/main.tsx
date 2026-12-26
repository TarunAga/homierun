import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '../../../src/app/style.css'
import { requestSchemas, responseSchema, type Boxes, type Moves, type RpcResponse, type Snapshot, type Transport } from '../../../src/contracts'
import { createBrowserLocationProvider } from '../../../src/location/browser'
import { createBrowserWakeLock } from '../../../src/location/wakeLock'
import { mountMap } from '../../../src/map/browser'
import { MatchScreen } from '../../../src/match'
import { createMonitor } from '../../../src/transport/monitor'
import { snapshots } from '../../fixtures/snapshots'
import { fixtureTransport } from '../../fixtures/transport'
import { commandReply } from '../replies'

const params = new URLSearchParams(location.search)
type Name = keyof typeof snapshots

// Fake clock: the server time starts a chosen number of seconds before the phase deadline.
let origin = 0
let advanced = 0
const nowMs = () => origin + advanced + performance.now()
function setClock(snapshot: Snapshot, remaining: number) {
  const end = snapshot.deadline ? Date.parse(snapshot.deadline) : Date.parse('2026-12-15T10:20:00.000Z')
  origin = end - remaining * 1000 - performance.now()
  advanced = 0
}

let revision = 100
let current: Snapshot
function set(name: Name, patch: object = {}, remaining = 200) {
  current = { ...snapshots[name], ...patch, revision: ++revision } as Snapshot
  setClock(current, remaining)
}
set((params.get('phase') ?? 'sealed') as Name, JSON.parse(params.get('patch') ?? '{}') as object,
  Number(params.get('remaining') ?? 200))

const counts = { syncs: 0, stops: 0, watches: 0, watchesStarted: 0, watchesCleared: 0, lockRequests: 0, locks: 0 }
const cues: string[] = []
let boxes = JSON.parse(params.get('boxes') ?? 'null') as Boxes | null
let moves = JSON.parse(params.get('moves') ?? 'null') as Moves | null
/** What the next move answers: a refusal, or the moves after it. */
let answer: 'PHASE_CHANGED' | 'NOT_READY' | Moves = {}
const plays: string[] = []
let boxTracking: 'good' | 'weak' = 'good'
let online = true
let errorCode: 'NOT_MEMBER' | null = null
let resultsOnline = true

// Secret fields the real transport would reject. The screens must not react to them even so.
function leak(reply: RpcResponse): RpcResponse {
  if (!params.has('leak') || !reply.ok || !reply.snapshot) return reply
  const roster = reply.snapshot.roster.map(member => ({ ...member, role: 'hider', outcome: 'caught' }))
  return { ...reply, snapshot: { ...reply.snapshot, roster, eligible: false, result: { winner: 'taggers' } } } as
    unknown as RpcResponse
}

const fixtures = fixtureTransport(() => current, () => nowMs())
const transport: Transport = {
  async ensureSession() {},
  async call(name, request, signal) {
    if (!online) throw new Error('offline')
    if (name === 'resume_v1' && !resultsOnline) throw new Error('offline')
    if (errorCode) return { ok: false, code: errorCode }
    if (name === 'stop_tracking_v1') {
      counts.stops++
      return responseSchema.parse(commandReply(current, new Date(nowMs()).toISOString(), 'off'))
    }
    if (name === 'play_move_v1') {
      const { input } = requestSchemas.play_move_v1.parse(request)
      plays.push('sound' in input ? `${input.move} ${input.sound}` : input.move)
      if (typeof answer === 'string') return { ok: false, code: answer }
      moves = answer
      return responseSchema.parse({ ...commandReply(current, new Date(nowMs()).toISOString(), 'good'), moves })
    }
    if (name === 'sync_v1') counts.syncs++
    const reply = leak(await fixtures.call(name, request, signal))
    return (boxes || moves) && reply.ok
      ? responseSchema.parse({ ...reply, ...(boxes && { boxes }), ...(moves && { moves }), tracking: boxTracking }) : reply
  },
}

// Synthetic GPS around the fixture zone centre at 0, 0.
const gps = { meters: 100, accuracy: 5, silent: false, denied: false }
const watchers = new Map<number, { fix: PositionCallback, error: PositionErrorCallback }>()
let watchId = 0
const failure = (code: number) => ({ code, message: '' }) as GeolocationPositionError
function position() {
  return { timestamp: Date.now(), coords: {
    latitude: gps.meters / 111_195, longitude: 0, accuracy: gps.accuracy,
  } } as GeolocationPosition
}
function emit() {
  if (!gps.silent) watchers.forEach(watcher => watcher.fix(position()))
}
setInterval(emit, 1_000)
const geolocation = {
  watchPosition(fix: PositionCallback, error: PositionErrorCallback) {
    const id = ++watchId
    counts.watchesStarted++
    watchers.set(id, { fix, error })
    counts.watches = watchers.size
    setTimeout(() => { if (gps.denied) error(failure(1)); else emit() })
    return id
  },
  clearWatch(id: number) {
    if (watchers.delete(id)) counts.watchesCleared++
    counts.watches = watchers.size
  },
  getCurrentPosition(fix: PositionCallback, error: PositionErrorCallback) {
    setTimeout(() => { if (gps.silent) error(failure(3)); else fix(position()) })
  },
}

// Fake screen wake lock: grant, deny, hold the request open, or leave the API out.
let lockMode = params.get('lock') ?? 'grant'
let settleLock = () => {}
const sentinels = new Set<{ release(): Promise<void> }>()
const nativeLock = {
  async request() {
    counts.lockRequests++
    if (lockMode === 'deny') throw new DOMException('denied', 'NotAllowedError')
    if (lockMode === 'hold') await new Promise<void>(resolve => { settleLock = resolve })
    const sentinel = Object.assign(new EventTarget(), {
      released: false, type: 'screen' as const, onrelease: null,
      async release() {
        if (sentinel.released) return
        sentinel.released = true
        sentinels.delete(sentinel)
        counts.locks = sentinels.size
        sentinel.dispatchEvent(new Event('release'))
      },
    })
    sentinels.add(sentinel)
    counts.locks = sentinels.size
    return sentinel as WakeLockSentinel
  },
}

// Fake alert hardware that records what would have played.
Object.defineProperty(navigator, 'vibrate', {
  configurable: true,
  value: params.get('vibration') === '0' ? undefined : (pattern: number[]) => {
    cues.push('vibrate:' + pattern.join(','))
    return true
  },
})
Object.defineProperty(window, 'AudioContext', {
  configurable: true,
  value: class {
    state = 'running'
    currentTime = 0
    destination = {}
    async resume() {}
    async close() {}
    createGain() { return { gain: { value: 0 }, connect() {} } }
    createOscillator() {
      return { frequency: { value: 0, linearRampToValueAtTime() {} }, connect() {}, stop() {}, start() { cues.push('beep') } }
    }
  },
})

let unmount = () => {}
const harness = {
  unmount() { unmount() },
  counts, cues, set, gps, emit, plays,
  moves(next: Moves, reply: typeof answer = {}) { moves = next; answer = reply },
  boxes(next: Boxes, tracking: 'good' | 'weak' = 'good') { boxes = next; boxTracking = tracking },
  advance(ms: number) { advanced += ms },
  offline(value: boolean) { online = !value },
  error(code: typeof errorCode) { errorCode = code },
  resultsOffline(value: boolean) { resultsOnline = !value },
  lockMode(mode: string) { lockMode = mode },
  settleLock() { settleLock() },
  async revokeLock() { await Promise.all([...sentinels].map(sentinel => sentinel.release())) },
  visibility(state: 'visible' | 'hidden') {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => state === 'hidden' })
    document.dispatchEvent(new Event('visibilitychange'))
  },
}
declare global { interface Window { harness: typeof harness } }
window.harness = harness

const ports = {
  transport,
  location: createBrowserLocationProvider({
    geolocation: geolocation as Geolocation,
    permissions: { query: async () => ({ state: params.get('permission') ?? 'granted' }) as PermissionStatus },
  }),
  wakeLock: lockMode === 'unsupported' ? null : createBrowserWakeLock(nativeLock),
  mountMap: (element: HTMLElement) => mountMap(element, params.get('map') ? 'offline-map-fixture' : ''),
  nowMs,
}
const watchLobby = createMonitor(transport, nowMs)

const root = createRoot(document.getElementById('root')!)
unmount = () => root.unmount()
root.render(<StrictMode>
  <MatchScreen lobbyId={current!.lobbyId} ports={ports} watchLobby={watchLobby}
    onHome={() => { document.body.dataset.home = 'yes' }} />
</StrictMode>)
