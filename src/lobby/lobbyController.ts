import type { Fix, RpcResponse, Settings, Snapshot, Transport } from '../contracts'
import type { WatchOptions } from '../transport'
import { createCommandRunner, type Outcome } from './commands'
import { screenPath, type Navigate } from './entry'
import { createInvite, type Invite, type InviteStore } from './invite'
import { rosterNews, type Waiting } from './lobbyModel'
import { errorText, failureText, type Situation } from './messages'

export interface LobbyWatch {
  stop(): void
  refresh(): unknown
  offerFix(fix: Fix): void
  discardFixes(): void
}
export type WatchLobby = (options: WatchOptions) => LobbyWatch

export interface LobbyState {
  snapshot: Waiting | null
  /** Set once the lobby can no longer be used from this screen. */
  ended: 'not-member' | 'cancelled' | 'left' | null
  connection: 'connecting' | 'online' | 'offline' | 'session'
  notice: string
  news: string
  busy: string | null
  cooldownUntil: number
  invite: Invite | null
  /** The player stopped sharing, here or in another tab. No reading leaves the phone until a tap shares again. */
  stopped: boolean
  /** Sharing stopped on this phone but the server has not confirmed it. */
  stopUnsent: boolean
  /** Readying again needs a reading captured after this time, because Not ready ends the use of earlier ones. */
  readyAfter: number
}

interface Options {
  lobbyId: string
  transport: Transport
  watchLobby: WatchLobby
  invites: InviteStore
  navigate: Navigate
  /** Keeps a Stop sharing choice for other tabs and the match screen, or clears it on new consent. */
  rememberStop?: (stopped: boolean) => void
  /** Reads that choice back. */
  isStopped?: () => boolean
  /** Reports changes that other tabs make to it. */
  storageEvents?: Pick<EventTarget, 'addEventListener' | 'removeEventListener'> | undefined
  nowMs?: () => number
  makeInvite?: () => Invite
}

export function createLobbyController({
  lobbyId, transport, watchLobby, invites, navigate, rememberStop = () => {}, isStopped = () => false,
  storageEvents = globalThis.window, nowMs = Date.now, makeInvite = createInvite,
}: Options) {
  const runner = createCommandRunner(transport)
  const listeners = new Set<() => void>()
  let watch: LobbyWatch | undefined
  let leaving = false
  /** Membership ended while a leave or cancel was still in flight. */
  let lost = false
  let moved = false
  /** A notice raised by the watch, which the next good sync makes obsolete. */
  let syncNotice = ''
  let readying: AbortController | undefined
  let stopping: AbortController | undefined
  // What the shared record held when this tab last looked. A difference means another tab changed it.
  let saved = isStopped()
  let state: LobbyState = {
    snapshot: null, ended: null, connection: 'connecting', notice: '', news: '',
    busy: null, cooldownUntil: 0, invite: invites.load(lobbyId), stopped: saved, stopUnsent: false, readyAfter: 0,
  }

  function set(change: Partial<LobbyState>) {
    state = { ...state, ...change }
    listeners.forEach(listener => listener())
  }

  function dropInvite() {
    invites.clear(lobbyId)
    if (state.invite) set({ invite: null })
  }

  function remember(stopped: boolean) {
    rememberStop(stopped)
    saved = isStopped()
  }

  function end(ended: NonNullable<LobbyState['ended']>) {
    dropInvite()
    remember(false)
    watch?.stop()
    set({ ended, notice: '', busy: null })
  }

  function apply(snapshot: Snapshot) {
    if (state.ended || moved || (state.snapshot && snapshot.revision < state.snapshot.revision)) return
    if (snapshot.phase === 'cancelled') return end('cancelled')
    if (snapshot.phase !== 'waiting') {
      moved = true
      dropInvite()
      watch?.stop()
      navigate(screenPath(snapshot), { replace: true })
      return
    }
    // Only the current leader may redisplay the invite.
    if (snapshot.leaderSeatId !== snapshot.selfSeatId) dropInvite()
    const news = rosterNews(state.snapshot, snapshot)
    set({ snapshot, connection: 'online', ...(news ? { news } : {}) })
  }

  function onReply(reply: RpcResponse) {
    if (state.ended) return
    if (reply.ok) {
      if (state.connection !== 'online') set({ connection: 'online', notice: '' })
      else if (syncNotice && state.notice === syncNotice) set({ notice: '' })
      syncNotice = ''
      if (reply.snapshot) apply(reply.snapshot)
    } else if (reply.code === 'NOT_MEMBER' || reply.code === 'FORBIDDEN') {
      if (leaving) lost = true
      else end('not-member')
    } else if (reply.code !== 'STALE_VERSION' && reply.code !== 'PHASE_CHANGED') {
      // The watch refetches stale state by itself and honors retryAfterMs.
      syncNotice = errorText(reply.code, 'lobby', reply.retryAfterMs)
      set({ notice: syncNotice })
    }
  }

  function connect() {
    watch = watchLobby({
      lobbyId, onReply,
      onError(error) {
        set({ connection: error.code === 'SESSION' ? 'session' : 'offline' })
      },
    })
  }

  /** Returns true when the server accepted the command. */
  function settle(outcome: Outcome<'manage_lobby_v1' | 'set_ready_v1' | 'start_match_v1' | 'stop_tracking_v1'>,
    situation: Situation) {
    const { reply, failure } = outcome
    if (failure) {
      set({ notice: failureText(failure) })
      if (failure === 'SUPERSEDED') watch?.discardFixes()
      return false
    }
    if (!reply.ok) {
      set({
        notice: errorText(reply.code, situation, reply.retryAfterMs),
        cooldownUntil: reply.retryAfterMs === undefined ? state.cooldownUntil : nowMs() + reply.retryAfterMs,
      })
      // Fetch the whole lobby again rather than trusting what is on screen.
      if (['STALE_VERSION', 'PHASE_CHANGED', 'NOT_MEMBER', 'FORBIDDEN', 'NOT_READY'].includes(reply.code)) {
        watch?.discardFixes()
      }
      return false
    }
    set({ notice: '' })
    if (reply.snapshot) apply(reply.snapshot)
    if (!moved && !state.ended) void watch?.refresh()
    return true
  }

  async function command(label: string, work: () => Promise<boolean>) {
    if (state.busy || state.ended || !state.snapshot) return false
    if (nowMs() < state.cooldownUntil) return false
    set({ busy: label, notice: '' })
    try {
      return await work()
    } finally {
      if (state.busy === label) set({ busy: null })
    }
  }

  /** The player shares again, so a later Stop must be a new request. */
  function cancelStop() {
    // A retry landing after this point would withdraw a player who has consented again.
    stopping?.abort()
    stopping = undefined
    runner.forget('stop_tracking_v1')
    if (state.stopped || state.stopUnsent) set({ stopped: false, stopUnsent: false })
  }

  /** Call only from a tap. A reading that arrives by itself is not consent. */
  function sharingAgain() {
    cancelStop()
    remember(false)
  }

  /** Ends every use of this phone's readings. */
  function withdraw() {
    readying?.abort()
    runner.forget('set_ready_v1')
    watch?.discardFixes()
    set({ stopped: true })
  }

  /** Follows a choice made in another tab, which also tells the server. Sharing there never starts GPS here. */
  function followChoice() {
    const next = isStopped()
    if (next === saved || state.ended) return
    saved = next
    if (!next) cancelStop()
    else if (!state.stopped) withdraw()
  }

  /** A removal or transfer revokes the invite, so a held rotation must not bring it back. */
  function revoked(accepted: boolean) {
    // Also after a lost reply: the server may have applied it.
    runner.forget('manage_lobby_v1', 'rotate:')
    if (accepted) dropInvite()
    return accepted
  }

  const base = () => ({ lobbyId, settingsVersion: state.snapshot!.settingsVersion })

  return {
    getState: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    connect() {
      storageEvents?.addEventListener('storage', followChoice)
      followChoice()
      connect()
    },
    disconnect() {
      storageEvents?.removeEventListener('storage', followChoice)
      watch?.stop()
      watch = undefined
    },
    /** New consent. Call from a tap that turns location on. */
    shareAgain: sharingAgain,
    offerFix(fix: Fix) {
      // A tab in the background can miss the storage event.
      followChoice()
      if (state.stopped) return
      // Preflight fixes leave the phone only while this player is ready.
      const { snapshot } = state
      if (snapshot?.roster.some(member => member.seatId === snapshot.selfSeatId && member.ready)) {
        watch?.offerFix(fix)
      }
    },
    ready: (fix: Fix) => command('ready', async () => {
      if (Date.parse(fix.capturedAt) <= state.readyAfter) return false
      sharingAgain()
      // The transport restamps the fix on each call, so a retry is a new request with the newest fix.
      runner.forget('set_ready_v1')
      const input = base()
      const attempt = readying = new AbortController()
      const outcome = await runner.run(String(input.settingsVersion), 'set_ready_v1',
        () => ({ ...input, ready: true as const, fix }), attempt.signal)
      return !attempt.signal.aborted && settle(outcome, 'ready')
    }),
    unready: () => command('unready', async () => {
      runner.forget('set_ready_v1')
      const input = base()
      const outcome = await runner.run('off:' + input.settingsVersion, 'set_ready_v1',
        () => ({ ...input, ready: false as const }))
      // Also after a lost reply: the server may have applied it.
      set({ readyAfter: nowMs() })
      return settle(outcome, 'ready')
    }),
    /** Never blocked by another command or a cooldown. */
    async stopSharing() {
      remember(true)
      withdraw()
      set({ stopUnsent: false, notice: '' })
      const attempt = stopping ??= new AbortController()
      const outcome = await runner.run('', 'stop_tracking_v1', () => ({ lobbyId }), attempt.signal)
      if (attempt.signal.aborted) return false
      const sent = settle(outcome, 'lobby')
      set({ stopUnsent: !sent })
      return sent
    },
    replaceSettings: (settings: Settings, settingsVersion: number) => command('settings', async () =>
      settle(await runner.run(JSON.stringify([settingsVersion, settings]), 'manage_lobby_v1',
        () => ({ lobbyId, settingsVersion, action: 'replace_settings' as const, settings })), 'lobby')),
    rotateInvite: () => command('rotate', async () => {
      const input = base()
      for (let attempt = 1; ; attempt++) {
        const outcome = await runner.run('rotate:' + input.settingsVersion, 'manage_lobby_v1',
          () => ({ ...input, action: 'rotate_invite' as const, ...makeInvite() }))
        const code = outcome.reply && !outcome.reply.ok ? outcome.reply.code : undefined
        // The server answers a token or code collision this way.
        if (code === 'INVITE_UNAVAILABLE' && attempt < 3) continue
        const accepted = settle(outcome, 'lobby')
        const sent = outcome.request.input
        if (accepted && sent.action === 'rotate_invite') {
          invites.save(lobbyId, sent)
          set({ invite: invites.load(lobbyId) ?? { inviteToken: sent.inviteToken, joinCode: sent.joinCode } })
        } else if (outcome.failure) {
          // The old invite may already be revoked.
          dropInvite()
        }
        return accepted
      }
    }),
    removeMember: (targetSeatId: string) => command('remove', async () => {
      const input = base()
      const accepted = settle(await runner.run(`remove:${targetSeatId}:${input.settingsVersion}`, 'manage_lobby_v1',
        () => ({ ...input, action: 'remove_member' as const, targetSeatId })), 'lobby')
      return revoked(accepted)
    }),
    transferLeader: (targetSeatId: string) => command('transfer', async () => {
      const input = base()
      const accepted = settle(await runner.run(`transfer:${targetSeatId}:${input.settingsVersion}`, 'manage_lobby_v1',
        () => ({ ...input, action: 'transfer_leader' as const, targetSeatId })), 'lobby')
      return revoked(accepted)
    }),
    cancel: () => command('cancel', async () => {
      const input = base()
      leaving = true
      const outcome = await runner.run('cancel:' + input.settingsVersion, 'manage_lobby_v1',
        () => ({ ...input, action: 'cancel' as const }))
      leaving = false
      const accepted = settle(outcome, 'lobby')
      if (accepted && !state.ended) end('cancelled')
      else if (lost && !state.ended) end('not-member')
      return accepted
    }),
    leave: () => command('leave', async () => {
      const input = base()
      leaving = true
      const outcome = await runner.run('leave:' + input.settingsVersion, 'manage_lobby_v1',
        () => ({ ...input, action: 'leave' as const }))
      leaving = false
      const accepted = settle(outcome, 'lobby')
      if (accepted) end('left')
      else if (lost) end('not-member')
      return accepted
    }),
    start: () => command('start', async () => {
      const input = { ...base(), expectedRevision: state.snapshot!.revision }
      return settle(await runner.run(JSON.stringify(input), 'start_match_v1', () => input), 'start')
    }),
  }
}
export type LobbyController = ReturnType<typeof createLobbyController>
