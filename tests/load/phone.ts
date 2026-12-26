// One simulated phone. It runs the shipped transport and sync loop, so cadence, retry and backoff are the real ones.
import type { Fix, RpcName, RpcRequest, RpcResponse, Snapshot } from '../../src/contracts'
import { createGuestTransport, TransportError } from '../../src/transport'
import type { Guest } from './guests'
import type { GameLedger } from './ledger'
import type { Group, RequestRecord } from './metrics'
import type { LoadOptions } from './session'
import type { Target } from './target'

export const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, Math.max(0, ms)))

export async function until(ready: () => boolean, timeoutMs: number, what: string) {
  const end = performance.now() + timeoutMs
  while (!ready()) {
    if (performance.now() > end) throw new Error(`Timed out: ${what}`)
    await pause(50)
  }
}

/** Repeatable choices for movement and timing. */
export function seeded(seed: number) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6D2B79F5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Server time, taken from the quickest reply of the last 30 seconds across all phones. */
export class ServerClock {
  private best: { rtt: number; midpoint: number; server: number } | undefined
  observe(sent: number, received: number, serverNow: number) {
    const rtt = received - sent
    if (this.best && rtt > this.best.rtt && received - this.best.midpoint < 30_000) return
    this.best = { rtt, midpoint: (sent + received) / 2, server: serverNow }
  }

  at(moment = performance.now()) {
    return this.best ? this.best.server + moment - this.best.midpoint : Date.now()
  }
}

export interface World {
  target: Target
  clock: ServerClock
  random: () => number
  stage: string
  record(request: RequestRecord): void
  /** Time spent on checks, which is work of the runner and not of a phone. */
  checked(ms: number): void
  /** Reports something that a correct client or server never does. */
  violation(text: string): void
  renew(guest: Guest): Promise<void>
}

/** Rule answers that a correct phone meets at the edge of a phase. */
const expected = {
  game: ['PHASE_CHANGED', 'STALE_VERSION', 'NOT_READY'],
  pressure: ['PHASE_CHANGED', 'STALE_VERSION', 'NOT_READY', 'RATE_LIMITED', 'CAPACITY_REACHED'],
} satisfies Record<Group, string[]>

/** One-way delay added before each request. Reported apart from the measured latency. */
export const networkDelayMs = { min: 5, max: 80 }

const headerBytes = (headers: Iterable<[string, string]>) => {
  let bytes = 0
  for (const [name, value] of headers) bytes += name.length + value.length + 4
  return bytes
}

/** Replaces the global fetch. Knows the phone by its token, measures, checks and can cut the connection. */
export function createWire(world: World, phones: () => Iterable<Phone>, send: typeof fetch): typeof fetch {
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input)
    const headers = new Headers(init?.headers)
    const bearer = headers.get('Authorization')?.slice(7)
    const auth = url.pathname.startsWith('/auth/')
    const name = auth ? `auth_${url.pathname.split('/').at(-1)}` : url.pathname.split('/').at(-1)!
    let phone: Phone | undefined
    if (!auth) for (const candidate of phones()) {
      if (candidate.guest.token === bearer || candidate.guest.previousToken === bearer) phone = candidate
    }
    if (!auth && !phone) throw new Error('A request came from no known phone.')

    const signal = init?.signal
    const body = String(init?.body ?? '')
    // Only the regular loop. A second request right after a refusal belongs to the same heartbeat.
    const beat = name === 'sync_v1' && phone ? phone.beat() : null
    const at = performance.now()
    const record = (result: RequestRecord['result'], code: string, ms: number, text = '', reply?: Response) =>
      world.record({
        stage: world.stage, group: phone?.group ?? 'game', name, ms, burst: phone?.nearDeadline(world.clock.at()) ?? false,
        at, beat, result, code, requestBytes: Buffer.byteLength(body), requestHeaderBytes: headerBytes(headers) + url.pathname.length + 40,
        responseBytes: Buffer.byteLength(text), responseHeaderBytes: reply ? headerBytes(reply.headers) + 15 : 0,
      })
    const cut = () => {
      record('cut', 'offline', 0)
      return new TypeError('The simulated connection is down.')
    }

    await pause(networkDelayMs.min + world.random() * (networkDelayMs.max - networkDelayMs.min))
    signal?.throwIfAborted()
    if (phone?.offline) throw cut()
    if (phone && name === 'sync_v1') phone.enter(signal)

    const started = performance.now()
    let response: Response
    let text: string
    try {
      response = await send(input, init)
      text = await response.text()
    } catch (error) {
      if (phone?.offline || (signal?.aborted && signal.reason?.name !== 'TimeoutError')) record('cut', 'closed', 0)
      else record('failed', signal?.aborted ? 'timeout' : 'network', performance.now() - started)
      throw error
    } finally {
      if (name === 'sync_v1') phone?.exit(signal)
    }
    const ended = performance.now()
    // The answer was lost on its way back.
    if (phone?.offline) throw cut()

    let result: RequestRecord['result'] = response.ok ? 'ok' : 'failed'
    let code = response.ok ? '' : String(response.status)
    if (response.ok && phone) {
      const reply = phone.ledger?.observe({
        phone: phone.index, text, sentAt: world.clock.at(started), receivedAt: world.clock.at(ended),
        withFix: name === 'sync_v1' && body.includes('"fix":{'),
      })
      if (reply?.ok) {
        world.clock.observe(started, ended, Date.parse(reply.serverNow))
        phone.saw(reply)
      } else if (reply) {
        code = reply.code
        result = (expected[phone.group] as string[]).includes(code) ? 'refused' : 'failed'
        if (code === 'RATE_LIMITED') phone.blockedUntil = ended + (reply.retryAfterMs ?? 0)
      }
      world.checked(performance.now() - ended)
    }
    record(result, code, ended - started, text, response)
    return new Response(text, { status: response.status, headers: response.headers })
  }
}

const metresPerDegree = { lat: 110_574, lng: 111_320 }

export class Phone {
  offline = false
  sharing = true
  ledger: GameLedger | undefined
  snapshot: Snapshot | undefined
  /** When a throttle allows the next heartbeat. */
  blockedUntil = 0
  position = { x: 0, y: 0 }
  goal = { x: 0, y: 0 }
  lobbyId = ''
  private transport!: ReturnType<typeof createGuestTransport>
  private monitor: ReturnType<ReturnType<typeof createGuestTransport>['watchLobby']> | undefined
  private readonly syncing = new Set<AbortSignal | null>()
  private deadline = Infinity
  private passed = -Infinity

  constructor(readonly index: number, readonly guest: Guest, private readonly world: World, readonly group: Group = 'game') {
    this.open()
  }

  /** A fresh page of the same browser. */
  private open() {
    const options: LoadOptions = {
      url: this.world.target.origin, publishableKey: this.world.target.key,
      guest: this.guest, renew: guest => this.world.renew(guest),
    }
    this.transport = createGuestTransport(options)
  }

  enter(signal: AbortSignal | null | undefined) {
    // The app may give up on a request and send another. Only requests that still count may not overlap.
    if ([...this.syncing].some(other => !other?.aborted)) this.world.violation('A phone had two heartbeats in flight')
    if (this.monitor && performance.now() < this.blockedUntil - 50 && this.waits) {
      this.world.violation('A phone ignored a retry delay')
    }
    this.syncing.add(signal ?? null)
  }

  exit(signal: AbortSignal | null | undefined) { this.syncing.delete(signal ?? null) }

  /** False while a test deliberately floods the server past the app's own loop. */
  waits = true

  /** Server time of the last good answer. */
  answeredAt = 0

  saw(reply: Extract<RpcResponse, { ok: true }>) {
    this.answeredAt = this.world.clock.at()
    const next = reply.deadline === null ? Infinity : Date.parse(reply.deadline)
    if (next !== this.deadline && Number.isFinite(this.deadline)) this.passed = this.deadline
    this.deadline = next
  }

  /** Forgets the previous game. */
  begin(ledger: GameLedger) {
    this.close()
    this.ledger = ledger
    this.snapshot = undefined
    this.sharing = true
    this.position = { x: 0, y: 0 }
    this.goal = { x: 0, y: 0 }
    this.deadline = Infinity
    this.passed = -Infinity
    this.lastBeat = -Infinity
  }

  private lastBeat = -Infinity
  beat() {
    const now = performance.now()
    if (now - this.lastBeat < 1000 || !this.lobbyId) return null
    this.lastBeat = now
    return { game: this.lobbyId, phone: this.index, afterDeadline: Number.isFinite(this.passed) }
  }

  nearDeadline(now: number) {
    const last = this.deadline <= now ? this.deadline : this.passed
    return now >= last && now - last < 3000
  }

  private take(reply: RpcResponse) {
    if (reply.ok && reply.snapshot && (!this.snapshot || this.snapshot.lobbyId !== reply.snapshot.lobbyId ||
      reply.snapshot.revision >= this.snapshot.revision)) this.snapshot = reply.snapshot
  }

  /** Sends one command like the app does: the same request ID until it is answered. */
  async command<K extends RpcName>(name: K, build: () => Omit<RpcRequest<K>['input'], 'requestId'>, tries = 5) {
    const requestId = crypto.randomUUID()
    for (let attempt = 1; ; attempt++) {
      try {
        const reply = await this.transport.call(name, { input: { ...build(), requestId } } as RpcRequest<K>)
        this.take(reply)
        this.monitor?.refresh()
        return reply
      } catch (error) {
        const code = error instanceof TransportError ? error.code : 'UNKNOWN'
        if (code === 'SUPERSEDED') return { ok: false, code: 'STALE_VERSION' } satisfies RpcResponse
        if (attempt === tries) throw new Error(`${name} got no answer (${code})`, { cause: error })
        await pause(1000)
      }
    }
  }

  watch(lobbyId: string) {
    this.lobbyId = lobbyId
    this.monitor = this.transport.watchLobby({
      lobbyId,
      onReply: reply => this.take(reply),
      onError: error => {
        if (error.code !== 'NETWORK') this.world.violation(`The transport reported ${error.code}`)
      },
    })
  }

  close() {
    this.monitor?.stop()
    this.monitor = undefined
  }

  fix(): Fix {
    const noise = () => (this.world.random() - 0.5) * 2
    return {
      fixId: crypto.randomUUID(), accuracyM: 5, capturedAt: new Date().toISOString(),
      lat: (this.position.y + noise()) / metresPerDegree.lat, lng: (this.position.x + noise()) / metresPerDegree.lng,
    }
  }

  /** One second of walking, at up to 5 m/s, then a reading for the next heartbeat. */
  step() {
    const dx = this.goal.x - this.position.x
    const dy = this.goal.y - this.position.y
    const share = Math.min(1, 5 / Math.max(5, Math.hypot(dx, dy)))
    this.position = { x: this.position.x + dx * share, y: this.position.y + dy * share }
    if (this.sharing) this.monitor?.offerFix(this.fix())
  }

  async stopSharing() {
    this.sharing = false
    this.ledger?.pause(this.index)
    this.monitor?.discardFixes()
    return this.command('stop_tracking_v1', () => ({ lobbyId: this.lobbyId }))
  }

  shareAgain() {
    this.sharing = true
    this.ledger?.resume(this.index)
  }

  /** Closes the page, opens it again and asks for the current game. */
  async reload() {
    this.ledger?.leave(this.index, this.world.clock.at())
    this.close()
    await pause(1500)
    this.open()
    const reply = await this.command('resume_v1', () => ({}))
    this.watch(this.lobbyId)
    this.ledger?.back(this.index, this.world.clock.at())
    return reply
  }

  goOffline() {
    this.offline = true
    this.ledger?.leave(this.index, this.world.clock.at())
  }

  goOnline() {
    this.offline = false
    this.ledger?.back(this.index, this.world.clock.at())
    // The browser's online event runs exactly this.
    this.monitor?.refresh()
  }

  refresh() { return this.monitor?.refresh() }
}
