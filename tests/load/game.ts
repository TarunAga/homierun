// Plays games with simulated phones: join, get ready, start, walk, drop out, stop sharing, reload, finish.
import { computeSchedule, type RpcRequest, type Snapshot } from '../../src/contracts'
import { GameLedger, type Propagation } from './ledger'
import { pause, until, type Phone, type World } from './phone'

export type GameSettings = RpcRequest<'create_lobby_v1'>['input']['settings']

export function settings(startRadiusM: number, shrinkPct: number, catchM: number, taggerCount: number,
  dispersalSeconds: number, roundSeconds: number[]): GameSettings {
  return { center: { lat: 0, lng: 0 }, parkOutline: null, startRadiusM, shrinkPct, catchM, taggerCount,
    dispersalSeconds, roundSeconds }
}

const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
function invite() {
  const bytes = crypto.getRandomValues(new Uint8Array(24))
  return {
    inviteToken: Buffer.from(bytes.subarray(0, 16)).toString('hex'),
    joinCode: [...bytes.subarray(16)].map(byte => letters[byte % 32]).join(''),
  }
}

const phaseOf = (snapshot: Snapshot | undefined) =>
  snapshot?.phase === 'active' ? `active ${snapshot.roundIndex}` : snapshot?.phase ?? 'none'

/** Creates a lobby, lets everyone join and get ready. Returns its ID. */
async function gather(world: World, phones: Phone[], leader: Phone, options: GameSettings, ledger: GameLedger,
  onLobby: (lobbyId: string) => void) {
  for (const phone of phones) phone.begin(ledger)
  const secret = invite()
  const name = (phone: Phone) => `Load ${phone.index + 1}`
  const created = await leader.command('create_lobby_v1', () => ({ name: name(leader), settings: options, ...secret }))
  if (!created.ok || !created.snapshot) throw new Error(`Could not create a lobby: ${created.ok ? 'no snapshot' : created.code}`)
  const lobbyId = created.snapshot.lobbyId
  // Before anything else can fail, so that a lobby that is given up can be closed.
  onLobby(lobbyId)
  await Promise.all(phones.map(async phone => {
    if (phone !== leader) {
      await pause(world.random() * 2000)
      const joined = await phone.command('join_lobby_v1', () => phone.index % 2
        ? { name: name(phone), inviteToken: secret.inviteToken } : { name: name(phone), joinCode: secret.joinCode })
      if (!joined.ok) throw new Error(`Could not join: ${joined.code}`)
    }
    phone.watch(lobbyId)
    await pause(world.random() * 1000)
    const ready = await phone.command('set_ready_v1', () => ({ lobbyId, settingsVersion: 1, ready: true, fix: phone.fix() }))
    if (!ready.ok) throw new Error(`Could not get ready: ${ready.code}`)
  }))
  return lobbyId
}

const allReady = (snapshot: Snapshot | undefined, players: number) => snapshot?.phase === 'waiting' &&
  snapshot.roster.length === players && snapshot.roster.every(({ ready }) => ready)

export interface GameResult {
  lobbyId: string
  players: number
  startedAt: number
  finishedAt: number
  roundOneEndsAt: number
  propagation: Propagation[]
  ledger: GameLedger
  stopped: boolean
  reloaded: boolean
}

export interface GameOptions {
  world: World
  phones: Phone[]
  leader: Phone
  settings: GameSettings
  /** Resolves when every lobby of a simultaneous start is ready. */
  gate?: () => Promise<void>
  onLobby(lobbyId: string): void
  onStart?(ledger: GameLedger): void
  stopping(): boolean
}

/**
 * Who walks out of the zone in round one. Roles are secret, and leaving the zone eliminates hiders only.
 * One more than there are taggers always includes a hider.
 */
export function leavers<T>(phones: readonly T[], leader: T, taggers: number) {
  return phones.filter(phone => phone !== leader).slice(0, taggers + 1)
}

export async function playGame({ world, phones, leader, settings: options, gate, onLobby, onStart, stopping }: GameOptions):
Promise<GameResult> {
  const ledger = new GameLedger()
  const home = (phone: Phone, radiusM: number) => {
    const place = phones.indexOf(phone)
    const angle = 2 * Math.PI * place / phones.length
    // Two rings keep neighbours further apart than the catch distance for most of the game.
    const reach = radiusM * (place % 2 ? 0.35 : 0.75)
    return { x: reach * Math.cos(angle), y: reach * Math.sin(angle) }
  }
  const result: GameResult = {
    lobbyId: '', players: phones.length, startedAt: 0, finishedAt: 0, roundOneEndsAt: 0,
    propagation: [], ledger, stopped: false, reloaded: false,
  }
  const background: Promise<unknown>[] = []
  let ticker: ReturnType<typeof setInterval> | undefined
  try {
    result.lobbyId = await gather(world, phones, leader, options, ledger, onLobby)
    ticker = setInterval(() => { for (const phone of phones) phone.step() }, 1000)
    await until(() => allReady(leader.snapshot, phones.length), 20_000, 'everyone is ready')
    await gate?.()
    for (let attempt = 1; ; attempt++) {
      const started = await leader.command('start_match_v1', () => ({
        lobbyId: result.lobbyId, settingsVersion: 1, expectedRevision: leader.snapshot!.revision,
      }))
      if (started.ok) break
      if (attempt === 5) throw new Error(`Could not start: ${started.code}`)
      await pause(started.retryAfterMs ?? 1000)
    }
    result.startedAt = world.clock.at()
    result.roundOneEndsAt = ledger.roundOneEndsAt ?? 0
    onStart?.(ledger)

    const { rounds, totalSeconds } = computeSchedule({ ...options, dispersalSeconds: options.dispersalSeconds ?? 30 })
    const firstRoundMs = rounds[0]!.endSeconds * 1000 - rounds[0]!.startSeconds * 1000
    const end = performance.now() + (totalSeconds + 30) * 1000
    let hunted = ''
    let stopStarted = false
    let reloadStarted = false
    const over = (phone: Phone) => phone.snapshot?.phase === 'finished' || phone.snapshot?.phase === 'cancelled'
    while (!phones.every(over)) {
      if (stopping()) throw new Error('The run was stopped')
      if (performance.now() > end) throw new Error('A phone never saw the end of the game')
      const snapshot = leader.snapshot
      const phase = phaseOf(snapshot)
      const intoRound = world.clock.at() - (ledger.dispersalEndsAt ?? Infinity)
      if (snapshot && 'currentZone' in snapshot) {
        const radius = snapshot.currentZone.radiusM
        const leaving = phase === 'active 1' ? leavers(phones, leader, options.taggerCount) : []
        for (const phone of phones) {
          const base = home(phone, radius)
          phone.goal = leaving.includes(phone)
            ? { x: base.x * (radius + 30) / Math.hypot(base.x, base.y), y: base.y * (radius + 30) / Math.hypot(base.x, base.y) }
            : base
        }
        const seat = (phone: Phone) => {
          const found = snapshot.roster.find(({ seatId }) => seatId === phone.snapshot?.selfSeatId)
          return found && 'role' in found && 'outcome' in found ? found : undefined
        }
        if (snapshot.phase === 'active' && snapshot.roundIndex > 1) {
          // Once roles are public a tagger walks up to one hider per round.
          const tagger = phones.find(phone => seat(phone)?.role === 'tagger')
          const hiders = phones.filter(phone => seat(phone)?.role === 'hider' && seat(phone)?.outcome === null)
          const key = `${snapshot.roundIndex} ${ledger.eliminations}`
          if (!hunted.startsWith(`${snapshot.roundIndex} `)) hunted = key
          if (tagger && hunted === key && hiders.length > 2) {
            const distance = (phone: Phone) =>
              Math.hypot(phone.position.x - tagger.position.x, phone.position.y - tagger.position.y)
            const nearest = hiders.reduce((a, b) => distance(b) < distance(a) ? b : a)
            tagger.goal = { ...nearest.position }
          }
        }
      }
      if (!stopStarted && phase === 'active 1' && intoRound > firstRoundMs * 0.25) {
        stopStarted = true
        const phone = phones.filter(other => other !== leader)[2] ?? leader
        background.push(phone.stopSharing().then(async reply => {
          result.stopped = reply.ok
          await pause(6000)
          phone.shareAgain()
        }))
      }
      if (!reloadStarted && phase === 'active 1' && intoRound > firstRoundMs * 0.6) {
        reloadStarted = true
        const phone = phones.filter(other => other !== leader)[3] ?? leader
        background.push(phone.reload().then(reply => { result.reloaded = reply.ok }))
      }
      await pause(200)
    }
    result.finishedAt = world.clock.at()
  } finally {
    clearInterval(ticker)
    await Promise.allSettled(background)
    for (const phone of phones) phone.close()
    result.propagation = ledger.finish()
    // Also when the game itself failed.
    ledger.violations.forEach(world.violation)
  }
  return result
}

/** The first moment from now on with no deadline from `before` ms earlier to `after` ms later. */
export function quietMoment(now: number, deadlines: readonly number[], before: number, after: number) {
  let moment = now
  for (const deadline of [...deadlines].sort((a, b) => a - b)) {
    if (deadline > moment - before && deadline < moment + after) moment = deadline + before
  }
  return moment
}

export interface PressureResult { refused: boolean; throttled: boolean; held: boolean; problems: string[] }

/**
 * A small extra lobby while every match slot is taken. Its start must be refused, one of its phones floods
 * the server until the throttle answers, and its row is locked for a while. The other games carry on beside it.
 */
export async function applyPressure(world: World, phones: Phone[], options: GameSettings,
  hold: { lock(lobbyId: string, seconds: number): Promise<boolean>; deadlines(): number[] } | null, onLobby: (lobbyId: string) => void): Promise<PressureResult> {
  const ledger = new GameLedger()
  const result: PressureResult = { refused: false, throttled: false, held: false, problems: [] }
  const [leader, , noisy] = phones as [Phone, Phone, Phone]
  const lobbyId = await gather(world, phones, leader, options, ledger, onLobby)
  const ticker = setInterval(() => { for (const phone of phones) phone.step() }, 1000)
  try {
    await until(() => allReady(leader.snapshot, phones.length), 20_000, 'the extra lobby is ready')
    const start = () => leader.command('start_match_v1',
      () => ({ lobbyId, settingsVersion: 1, expectedRevision: leader.snapshot!.revision }))
    const first = await start()
    if (first.ok || first.code !== 'CAPACITY_REACHED' || !first.retryAfterMs) {
      result.problems.push('A start above the match limit was not refused with a delay')
    } else {
      await pause(first.retryAfterMs)
      const second = await start()
      result.refused = !second.ok && second.code === 'CAPACITY_REACHED'
      if (!result.refused) result.problems.push('A repeated start above the match limit was not refused')
    }
    if (leader.snapshot?.phase !== 'waiting') result.problems.push('A refused start changed the lobby')

    if (hold) {
      // Away from every deadline of the real games, whose own waits must stay in the budget.
      const seconds = 2.5
      const now = world.clock.at()
      await pause(quietMoment(now, hold.deadlines(), 5000, seconds * 1000 + 3000) - now)
      result.held = await hold.lock(lobbyId, seconds)
      // Everyone who queued must be answered as usual afterwards.
      const reply = await leader.command('sync_v1', () => ({ lobbyId, knownRevision: null, roundIndex: null }))
      if (!reply.ok && reply.code !== 'STALE_VERSION') result.problems.push('The lobby did not recover after a held lock')
    }

    noisy.close()
    noisy.waits = false
    for (let sent = 0; sent < 65 && !result.throttled; sent++) {
      const reply = await noisy.command('sync_v1', () => ({ lobbyId, knownRevision: null, roundIndex: null }))
      if (reply.ok) continue
      result.throttled = reply.code === 'RATE_LIMITED' && (reply.retryAfterMs ?? 0) > 0
      break
    }
    if (!result.throttled) result.problems.push('A flood of heartbeats was not throttled')
    // Back in the app's own loop, which must meet the throttle once and then wait it out.
    noisy.blockedUntil = 0
    noisy.waits = true
    noisy.watch(lobbyId)
    await pause(8000)
  } finally {
    clearInterval(ticker)
    await leader.command('manage_lobby_v1', () => ({ lobbyId, settingsVersion: 1, action: 'cancel' as const })).catch(() => {})
    for (const phone of phones) phone.close()
    ledger.finish()
    ledger.violations.forEach(world.violation)
  }
  return result
}
