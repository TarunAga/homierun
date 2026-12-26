import type { Availability, Boxes, Fix, GamePorts, Moves, RpcResponse, Snapshot, TauntSound } from '../contracts'
import { TransportError, type WatchOptions } from '../transport'
import { stopPrefix } from '../location/consent'
import { trackingHealth, type TrackingHealth } from '../location/status'
import { createWakeLockController, type WakeLockStatus } from '../location/wakeLock'
import { boxNews } from './boxes'
import { createCues, type CueKind, type CueOutput } from './cues'
import { moveNews, moveProblem, movesNow, type Move, type MovesNow } from './moves'
import {
  announcement, edgeInfo, eliminationText, isEligible, isFirstBreak, isLive, isSealed, missedPlayMs, phaseKey,
  revealText, secondsLeft,
} from './view'

export type MatchPorts = GamePorts
export type WatchLobby = (options: WatchOptions) => {
  stop(): void
  refresh(): unknown
  offerFix(fix: Fix): void
  discardFixes(): void
}
export type MatchStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> & Partial<Pick<Storage, 'key' | 'length'>>
type Visibility = Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>
type Permission = Awaited<ReturnType<MatchPorts['location']['permission']>>

export interface MatchState {
  snapshot: Snapshot | null
  connection: 'connecting' | 'ok' | 'lost' | 'gone'
  /** The connection is lost because this browser has no usable guest session, not because of the network. */
  sessionLost: boolean
  /** After 'gone': the lookup for finished results. 'failed' means it can be tried again. */
  results: 'none' | 'checking' | 'failed'
  /** Null means the countdown needs a fresh server reply: show "Syncing". */
  secondsLeft: number | null
  health: TrackingHealth
  position: Pick<Fix, 'lat' | 'lng' | 'accuracyM'> | null
  serverTracking: 'good' | 'weak' | 'stale' | 'off' | null
  permission: Permission | null
  /** Location consent is missing, so the player has to tap to share. */
  needsConsent: boolean
  /** The player used Stop sharing. 'unconfirmed' means the server has not acknowledged it. */
  stopped: 'no' | 'sending' | 'confirmed' | 'unconfirmed'
  pocket: boolean
  wake: WakeLockStatus
  /** Waiting for a verified reply after mount or a hidden spell. The wake lock cannot be requested yet. */
  resuming: boolean
  sound: 'off' | 'on' | 'blocked'
  vibration: boolean
  announcement: string
  /** Seconds of play missed while the page was hidden, in rounds where that probably cost coverage. */
  awaySeconds: number | null
  /** The player's own mystery box. Null in a game without them. */
  boxes: Boxes | null
  /** Seconds left in which this player's own shield protects them. */
  safeSeconds: number | null
  /** Hiders whose shields stopped this player, and for how many more seconds. */
  blocked: { seatId: string, seconds: number }[]
  /** Snitching and taunts from this player's side. Null before the reveal and in a game without them. */
  moves: MovesNow | null
  /** The move on its way to the server. */
  moving: Move | null
  moveProblem: string | null
  /** Roles are out and this player has not had a chance to see them on the map view yet. */
  reveal: boolean
}

interface Options {
  lobbyId: string
  ports: MatchPorts
  watchLobby: WatchLobby
  cueOutput: CueOutput
  /** Shared by every tab on the device, so a Stop sharing choice holds in all of them. */
  storage?: MatchStorage | null
  /** Reports changes made to the storage by other tabs. */
  storageEvents?: Pick<EventTarget, 'addEventListener' | 'removeEventListener'> | undefined
  visibility?: Visibility
  createId?: () => string
}

interface StopCommand {
  requestId: string
  abort: AbortController
  inFlight: boolean
  /** From performance.now(). The server may ask for a delay before a retry. */
  notBefore: number
}
// The latest withdrawal of each lobby. It may outlive its screen, and a later consent must still cancel it.
const withdrawals = new Map<string, AbortController>()

// Each entry holds only a time, so that old ones can be removed.
const revealPrefix = 'homierun:reveal-seen:'
// Longer than any match can last, including two hours in the lobby.
const entryLifetimeMs = 24 * 3600 * 1000

/** Removes entries for matches that ended while this device was not looking. */
function dropOldEntries(storage: MatchStorage, lobbyId: string) {
  const keys = Array.from({ length: storage.length ?? 0 }, (_, index) => storage.key?.(index))
  for (const key of keys) {
    if (!key?.startsWith(stopPrefix) && !key?.startsWith(revealPrefix)) continue
    if (key.endsWith(lobbyId)) continue
    if (!(Date.now() - Number(storage.getItem(key)) <= entryLifetimeMs)) storage.removeItem(key)
  }
}

/** Owns the sync loop, the location watch, the wake lock and cues for one mounted match screen. */
export function createMatchController({
  lobbyId, ports, watchLobby, cueOutput, storage = null,
  storageEvents = globalThis.window, visibility = globalThis.document, createId = () => crypto.randomUUID(),
}: Options) {
  const stopKey = stopPrefix + lobbyId
  const revealKey = revealPrefix + lobbyId
  function read(key = stopKey) {
    try { return Boolean(storage?.getItem(key)) } catch { return false }
  }
  function write(key: string, on: boolean) {
    try {
      if (on) storage?.setItem(key, String(Date.now()))
      else storage?.removeItem(key)
    } catch { /* private mode: the choice still holds for this screen */ }
  }
  try { if (storage) dropOldEntries(storage, lobbyId) } catch { /* storage is blocked */ }
  // What the device storage held when this tab last looked. A difference means another tab changed it.
  let saved = read()
  function remember(stopped: boolean) {
    write(stopKey, stopped)
    saved = read()
  }

  let state: MatchState = {
    snapshot: null, connection: 'connecting', sessionLost: false, results: 'none', secondsLeft: null, health: 'off', position: null,
    serverTracking: null, permission: null, needsConsent: false, stopped: saved ? 'unconfirmed' : 'no',
    pocket: false, wake: 'off', resuming: true, sound: 'off', vibration: false, announcement: '', awaySeconds: null,
    reveal: false, boxes: null, safeSeconds: null, blocked: [],
    moves: null, moving: null, moveProblem: null,
  }
  const listeners = new Set<() => void>()
  let watch: ReturnType<WatchLobby> | undefined
  let wake: ReturnType<typeof createWakeLockController> | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  let destroyed = false
  let visible = visibility.visibilityState === 'visible'
  // True from mount or hiding until a verified reply arrives.
  let stale = true
  let consented = false
  let asking = false
  let watching = false
  let fix: Fix | null = null
  let availability: Availability | null = null
  let stop: StopCommand | null = null
  if (state.stopped !== 'no') renewStop()
  let resumed = false
  let hiddenAt: number | null = null
  // Changes whenever sound is switched, so a slow answer to an older tap can be ignored.
  let soundRequest = 0
  let resultsNotBefore = 0
  let revealShown = false
  let revealSeen = read(revealKey)
  let lastKey: string | null = null
  // The last reply's moves. The state holds what is still true of them.
  let moves: Moves | null = null
  let movesAt = ''
  // Kept after an unclear failure, so that a second press repeats the command instead of adding one.
  let moveCommand: { key: string, requestId: string } | null = null
  let problemUntil = 0
  const cues = createCues(cueOutput, ports.nowMs)

  function update(patch: Partial<MatchState>) {
    if (destroyed) return
    const changed = (Object.keys(patch) as (keyof MatchState)[]).some(key => {
      const next = patch[key]
      return key === 'position' || key === 'boxes' || key === 'blocked' || key === 'moves'
        ? JSON.stringify(next) !== JSON.stringify(state[key])
        : next !== state[key]
    })
    if (!changed) return
    state = { ...state, ...patch }
    listeners.forEach(listener => listener())
  }

  function cancelStop() {
    withdrawals.get(lobbyId)?.abort()
    withdrawals.delete(lobbyId)
    stop = null
  }

  /** Replaces any earlier command, so an old retry can never act on a newer choice. */
  function renewStop() {
    cancelStop()
    stop = { requestId: createId(), abort: new AbortController(), inFlight: false, notBefore: 0 }
    withdrawals.set(lobbyId, stop.abort)
  }

  function participating() {
    const { snapshot } = state
    return isLive(snapshot) && isEligible(snapshot) && state.stopped === 'no' && state.connection !== 'gone'
  }

  function cue(kind: CueKind) {
    const played = cues.emit(kind)
    if (played === 'blocked') update({ sound: 'blocked' })
    else if (played && state.sound === 'blocked') update({ sound: 'on' })
  }

  /** No further cues. One that is already playing may finish. */
  function mute() {
    soundRequest++
    cues.set({ sound: false, vibration: false })
    update({ sound: 'off', vibration: false })
  }

  /** Cuts off cues at once. */
  function silence() {
    soundRequest++
    cues.stop()
    update({ sound: 'off', vibration: false })
  }

  function stopWatching() {
    if (!watching) return
    watching = false
    ports.location.stop()
    fix = null
    availability = null
  }

  function startWatching() {
    if (watching) return
    watching = true
    availability = null
    ports.location.start(reading => {
      if (!watching || destroyed) return
      fix = reading
      availability = 'available'
      watch?.offerFix(reading)
      tick()
    }, next => {
      if (!watching || destroyed) return
      availability = next
      if (next === 'denied') {
        // The provider has already stopped itself.
        watching = false
        consented = false
        fix = null
        update({ permission: 'denied', needsConsent: true })
      }
      tick()
    })
  }

  function askPermission() {
    if (asking || consented) return
    asking = true
    void ports.location.permission().catch((): Permission => 'prompt').then(permission => {
      asking = false
      if (destroyed || consented) return
      if (permission === 'granted') consented = true
      update({ permission, needsConsent: !consented })
      reconcile()
    })
  }

  /** Brings the location watch and wake lock in line with the current state. */
  function reconcile() {
    if (destroyed) return
    const allowed = participating()
    if (allowed && !consented && !state.needsConsent) askPermission()
    if (allowed && consented && visible && !stale) startWatching()
    else if (!allowed || !visible) stopWatching()
    if (state.pocket && !allowed && state.snapshot) update({ pocket: false })
    wake?.setWanted(state.pocket)
    showReveal()
    tick()
  }

  function tick() {
    const { snapshot } = state
    const live = isLive(snapshot)
    const catchM = live ? snapshot.settings.catchM : 25
    const health = trackingHealth({
      active: live && isEligible(snapshot) && state.stopped === 'no' && (consented || availability === 'denied'),
      paused: !visible || stale,
      availability, fix, nowMs: Date.now(), catchM,
    })
    const position = fix && (health === 'ready' || health === 'weak')
      ? { lat: fix.lat, lng: fix.lng, accuracyM: fix.accuracyM } : null
    const { boxes } = state
    const left = (until: string | null) => stale || !live ? null : secondsLeft(until, ports.nowMs())
    update({
      health, position, resuming: stale,
      safeSeconds: left(boxes && 'safeUntil' in boxes.own ? boxes.own.safeUntil : null),
      blocked: (boxes && 'blockedBy' in boxes && boxes.blockedBy || [])
        .flatMap(({ seatId, safeUntil }) => { const seconds = left(safeUntil); return seconds ? [{ seatId, seconds }] : [] }),
      secondsLeft: stale || !live ? null : secondsLeft(snapshot.deadline, ports.nowMs()),
      moves: live ? movesNow(moves, left) : null,
      ...(state.moveProblem && performance.now() > problemUntil ? { moveProblem: null } : {}),
    })
    if (!participating() || !visible || stale || !isLive(state.snapshot)) return
    if (state.moves?.offer && !state.moving) cue('offer')
    if (health === 'weak' || health === 'stale' || health === 'timeout' || health === 'unavailable') cue('weak')
    const edge = edgeInfo({
      center: state.snapshot.settings.center, current: state.snapshot.currentZone,
      next: state.snapshot.nextZone, position: state.position,
    }).state
    if (edge === 'near' || edge === 'uncertain' || edge === 'outside') cue('boundary')
  }

  /** Pocket Mode does not show roles, so the reveal waits until the player is back on the map. */
  function showReveal() {
    if (!state.reveal || state.pocket || revealShown) return
    revealShown = true
    write(revealKey, true)
  }

  function accept(snapshot: Snapshot) {
    const previous = state.snapshot
    const key = phaseKey(snapshot)
    const changed = key !== lastKey
    lastKey = key
    const wasOut = isLive(previous) && !isEligible(previous)
    const eliminated = isLive(snapshot) && !wasOut ? eliminationText(snapshot) : ''
    // It stays up for the rest of the phase it was first shown in.
    if (changed && revealShown) revealSeen = true
    const reveal = isLive(snapshot) && !isSealed(snapshot) && !revealSeen
    const missed = reveal && !state.reveal && !isFirstBreak(snapshot) && revealText(snapshot)
    update({ snapshot, reveal, ...(changed || eliminated ? {
      announcement: [eliminated, missed, changed && announcement(snapshot)].filter(Boolean).join(' '),
    } : {}) })
    // The last cue this player gets: mute() follows below.
    if (eliminated && previous) cue('out')
    else if (changed && previous) {
      // Cue choice depends on phases only, which every player shares.
      if (!isLive(snapshot)) {
        if (snapshot.phase !== 'waiting') cue('end')
      } else cue(isSealed(previous) && !isSealed(snapshot) ? 'reveal' : 'transition')
    }
    if (!isLive(snapshot) || !isEligible(snapshot)) {
      if (snapshot.phase !== 'waiting') mute()
    }
    if (snapshot.phase === 'finished' || snapshot.phase === 'cancelled') {
      remember(false)
      write(revealKey, false)
      cancelStop()
    }
  }

  function onReply(reply: RpcResponse) {
    if (destroyed) return
    if (!reply.ok) {
      if (reply.code === 'NOT_MEMBER' || reply.code === 'FORBIDDEN') void recover()
      else if (reply.code !== 'PHASE_CHANGED' && reply.code !== 'STALE_VERSION') {
        update({ connection: 'lost' })
      }
      return
    }
    adoptChoice()
    update({ connection: 'ok', sessionLost: false, serverTracking: reply.tracking })
    const { announcement: said, boxes: before } = state
    if (reply.snapshot) accept(reply.snapshot)
    else if (!state.snapshot) return
    const boxes = 'boxes' in reply ? reply.boxes ?? null : null
    const box = boxNews(before, boxes, state.snapshot)
    // A sync that the server handled before a move can still arrive after it, with the same revision.
    const late = reply.serverNow < movesAt
    const nextMoves = late ? moves : 'moves' in reply ? reply.moves ?? null : null
    if (!late) movesAt = reply.serverNow
    const move = moveNews(moves, nextMoves, state.snapshot)
    moves = nextMoves
    const news = { text: [box?.text, move?.text].filter(Boolean).join(' '), cues: [box?.cue, ...move?.cues ?? []] }
    if (news.text) {
      const text = [state.announcement !== said && state.announcement, news.text].filter(Boolean).join(' ')
      // Screen readers only speak a text that changed, and two sonar answers can be the same.
      update({ announcement: text === said ? text + '\u00a0' : text })
    }
    update({ boxes })
    if (visible && participating()) news.cues.forEach(kind => { if (kind) cue(kind) })
    if (stale && visible) {
      stale = false
      if (hiddenAt !== null && isLive(state.snapshot) && isEligible(state.snapshot)) {
        // This depends on the player's own absence, never on roles. Lost coverage lasts all match.
        const missed = Math.round(missedPlayMs(state.snapshot, hiddenAt, ports.nowMs()) / 1000)
        if (missed) update({ awaySeconds: (state.awaySeconds ?? 0) + missed })
      }
      hiddenAt = null
      if (resumed) wake?.confirmResume()
      resumed = false
    }
    reconcile()
    if (state.stopped === 'unconfirmed') void sendStop()
  }

  // The sync loop retries on its own.
  function onError(error?: TransportError) {
    update({ connection: 'lost', sessionLost: error?.code === 'SESSION' })
    tick()
  }

  // The sync loop ends when membership is gone. Finished results may still be readable.
  async function recover() {
    if (state.results === 'checking') return
    stale = true
    update({ connection: 'gone', results: 'checking' })
    silence()
    reconcile()
    const wait = resultsNotBefore - performance.now()
    if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait))
    if (destroyed) return
    try {
      const reply = await ports.transport.call('resume_v1', { input: { lobbyId, requestId: createId() } })
      if (destroyed) return
      if (reply.ok && reply.snapshot && !isLive(reply.snapshot)) {
        update({ connection: 'ok', results: 'none' })
        accept(reply.snapshot)
        reconcile()
        return
      }
      const limited = !reply.ok && reply.code === 'RATE_LIMITED'
      if (limited) resultsNotBefore = performance.now() + (reply.retryAfterMs ?? 0)
      update({ results: limited ? 'failed' : 'none' })
    } catch {
      update({ results: 'failed' })
    }
  }

  /** Ends sharing on this screen at once. */
  function withdraw() {
    renewStop()
    consented = false
    stopWatching()
    watch?.discardFixes()
    update({ stopped: 'unconfirmed', pocket: false, needsConsent: false, position: null })
    silence()
    reconcile()
  }

  /** Follows a choice made in another tab. Sharing there never starts GPS here without a tap. */
  function adoptChoice() {
    const next = read()
    if (destroyed || next === saved) return
    saved = next
    if (next) {
      if (state.stopped !== 'no') return
      withdraw()
      if (visible) void sendStop()
    } else if (state.stopped !== 'no') {
      cancelStop()
      update({ stopped: 'no', needsConsent: true })
      reconcile()
    }
  }

  async function sendStop() {
    const command = stop
    if (!command || command.inFlight || performance.now() < command.notBefore) return
    command.inFlight = true
    update({ stopped: 'sending' })
    let confirmed: boolean
    try {
      const reply = await ports.transport.call('stop_tracking_v1',
        { input: { lobbyId, requestId: command.requestId } }, command.abort.signal)
      confirmed = reply.ok || reply.code === 'NOT_MEMBER'
      if (!reply.ok) command.notBefore = performance.now() + (reply.retryAfterMs ?? 0)
    } catch (error) {
      // The server did accept it: a newer sync only made the attached snapshot old.
      confirmed = error instanceof TransportError && error.code === 'SUPERSEDED'
      // Anything else is retried after the next successful sync.
    }
    command.inFlight = false
    // The player may have shared or stopped again meanwhile.
    if (stop === command) update({ stopped: confirmed ? 'confirmed' : 'unconfirmed' })
  }

  function problem(text: string) {
    problemUntil = performance.now() + 6_000
    update({ moveProblem: text })
  }

  async function play(move: Move, sound: TauntSound = 'laugh') {
    // A player who stopped sharing may still answer an offer.
    if (state.moving || !isLive(state.snapshot) || !isEligible(state.snapshot) || state.connection === 'gone') return
    // A later round is a new occasion, even for the same taunt.
    const key = [phaseKey(state.snapshot), move, move === 'taunt' && sound].join()
    if (moveCommand?.key !== key) moveCommand = { key, requestId: createId() }
    const input = { lobbyId, requestId: moveCommand.requestId }
    update({ moving: move, moveProblem: null })
    try {
      const reply = await ports.transport.call('play_move_v1',
        { input: move === 'taunt' ? { ...input, move, sound } : { ...input, move } })
      moveCommand = null
      if (destroyed) return
      if (!reply.ok) problem(moveProblem(move, reply.code))
      // After a hidden spell only the sync loop may say that the state is current.
      else if (!stale) onReply(reply)
    } catch (error) {
      // The server did accept it: a newer sync only made the attached snapshot old.
      if (error instanceof TransportError && error.code === 'SUPERSEDED') moveCommand = null
      else problem(moveProblem(move, 'NETWORK'))
    }
    update({ moving: null })
    if (!destroyed) void watch?.refresh()
  }

  function onVisibility() {
    const next = visibility.visibilityState === 'visible'
    if (next === visible) return
    visible = next
    stale = true
    if (next) resumed = true
    else {
      hiddenAt ??= ports.nowMs()
      if (state.vibration) cueOutput.vibrate([0])
      stopWatching()
    }
    tick()
  }

  return {
    getState: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    start() {
      wake = createWakeLockController(ports.wakeLock, { visibility, waitForResume: true })
      wake.subscribe(value => update({ wake: value }))
      visibility.addEventListener('visibilitychange', onVisibility)
      storageEvents?.addEventListener('storage', adoptChoice)
      watch = watchLobby({ lobbyId, onReply, onError })
      timer = setInterval(tick, 250)
    },
    destroy() {
      if (destroyed) return
      stopWatching()
      destroyed = true
      // Best effort: one last try, and a command already on its way is left to finish.
      if (state.snapshot && state.stopped === 'unconfirmed') void sendStop()
      clearInterval(timer)
      visibility.removeEventListener('visibilitychange', onVisibility)
      storageEvents?.removeEventListener('storage', adoptChoice)
      watch?.stop()
      wake?.destroy()
      cues.stop()
      listeners.clear()
    },
    /** Explicit consent, including sharing again after Stop sharing. Call from a tap. */
    shareLocation() {
      consented = true
      cancelStop()
      remember(false)
      update({ stopped: 'no', needsConsent: false, permission: null })
      // A denied watch has to be started again from scratch.
      stopWatching()
      reconcile()
    },
    stopSharing() {
      remember(true)
      withdraw()
      void sendStop()
    },
    /** Call from a tap so the browser accepts the wake-lock request. */
    enterPocket() {
      if (!participating()) return
      update({ pocket: true })
      wake?.setWanted(true)
    },
    exitPocket() {
      update({ pocket: false })
      wake?.setWanted(false)
      showReveal()
    },
    /** Snitch, accept the catch, or taunt. */
    play,
    retryWakeLock() { wake?.retry() },
    retryConnection() { void watch?.refresh() },
    retryResults() { void recover() },
    async setSound(on: boolean) {
      const request = ++soundRequest
      if (!on) {
        cues.set({ sound: false })
        cueOutput.disableSound()
        update({ sound: 'off' })
        return
      }
      cues.set({ sound: true })
      const playing = await cueOutput.enableSound()
      if (destroyed || request !== soundRequest) return
      if (playing) cueOutput.beep(1)
      update({ sound: playing ? 'on' : 'blocked' })
    },
    setVibration(on: boolean) {
      const enabled = on && cueOutput.vibrationSupported
      cues.set({ vibration: enabled })
      // The confirming pulse runs inside the tap, which the browser requires.
      cueOutput.vibrate(enabled ? [100] : [0])
      update({ vibration: enabled })
    },
  }
}

export type MatchController = ReturnType<typeof createMatchController>
