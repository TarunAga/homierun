// Synthetic in-memory lobby for UI tests only. It is never part of the app bundle.
import { computeSchedule, requestSchemas, responseSchema, type RpcResponse, type Transport } from '../../src/contracts'
import { TransportError } from '../../src/transport/session'
import { snapshots } from '../fixtures/snapshots'
import type { Waiting } from '../../src/lobby/lobbyModel'
import type { ErrorCode } from '../../src/lobby/messages'

export const ids = snapshots.waiting.roster.map(member => member.seatId)
type Failure = ErrorCode | 'NETWORK'

export function waitingLobby(change: Partial<Waiting> = {}): Waiting {
  return structuredClone({ ...(snapshots.waiting as Waiting), ...change })
}

export function createFakeServer(initial: Waiting = waitingLobby()) {
  const server = {
    lobby: initial as Waiting,
    member: true,
    /** Whether resume_v1 finds this lobby. */
    current: false,
    offline: false,
    /** Queued failures per command or manage action. */
    failures: new Map<string, Failure[]>(),
    calls: [] as { name: string, input: Record<string, unknown> }[],
    holds: new Map<string, Promise<void>>(),
    /** Keeps replies to this command back until the returned function is called. */
    hold(name: string) {
      let release = () => {}
      server.holds.set(name, new Promise<void>(resolve => { release = resolve }))
      return () => { server.holds.delete(name); release() }
    },
    retryAfterMs: undefined as number | undefined,
    fail(name: string, ...codes: Failure[]) { server.failures.set(name, codes) },
    change(change: Partial<Waiting>) {
      server.lobby = { ...server.lobby, ...change, revision: server.lobby.revision + 1 }
    },
    sent(name: string) { return server.calls.filter(call => call.name === name).map(call => call.input) },
    transport: null as unknown as Transport,
  }

  const envelope = () => ({ ok: true, serverNow: new Date().toISOString(), deadline: null, tracking: null })
  const snapshot = (): RpcResponse => responseSchema.parse({
    ...envelope(), deadline: server.lobby.deadline, revision: server.lobby.revision, snapshot: server.lobby,
  })
  const receipt = (extra = {}) => responseSchema.parse({ ...envelope(), revision: null, snapshot: null, ...extra })

  function ready(seatId: string, value: boolean) {
    server.change({ roster: server.lobby.roster.map(m => m.seatId === seatId ? { ...m, ready: value } : m) })
  }

  server.transport = {
    async ensureSession() {},
    async call(name, request) {
      const parsed = requestSchemas[name].safeParse(request)
      if (!parsed.success) return { ok: false, code: 'INVALID_INPUT' }
      const input = parsed.data.input as Record<string, unknown> & { action?: string }
      server.calls.push({ name, input: structuredClone(request.input) as Record<string, unknown> })
      await server.holds.get(name)
      if (server.offline) throw new TransportError('NETWORK')
      const failure = server.failures.get(input.action ?? name)?.shift() ?? server.failures.get(name)?.shift()
      if (failure === 'NETWORK') throw new TransportError('NETWORK')
      if (failure) {
        return { ok: false, code: failure, ...(server.retryAfterMs ? { retryAfterMs: server.retryAfterMs } : {}) }
      }
      const { lobby } = server
      const self = lobby.selfSeatId
      switch (name) {
        case 'sync_v1':
          if (!server.member) return { ok: false, code: 'NOT_MEMBER' }
          return input.knownRevision === lobby.revision
            ? responseSchema.parse({ ...envelope(), revision: lobby.revision, snapshot: null })
            : snapshot()
        case 'resume_v1':
          // Like the server, results are found only by asking for that lobby.
          return server.current || input.lobbyId === lobby.lobbyId ? snapshot() : { ok: false, code: 'NOT_MEMBER' }
        case 'create_lobby_v1':
          server.change({
            selfSeatId: ids[0]!, leaderSeatId: ids[0]!, settings: input.settings as Waiting['settings'],
            roster: [{ seatId: ids[0]!, name: input.name as string, ready: false }],
          })
          return snapshot()
        case 'join_lobby_v1':
          return snapshot()
        case 'preview_zones_v1': {
          const settings = input.settings as Waiting['settings']
          const { rounds, totalSeconds } = computeSchedule(settings)
          return receipt({ preview: { totalSeconds, rounds: rounds.map(round => ({
            zone: { radiusM: round.radiusM, boundary: settings.parkOutline },
            minBreakSeconds: round.minBreakSeconds, breakSeconds: round.breakSeconds,
          })) } })
        }
        case 'set_ready_v1':
          ready(self, input.ready as boolean)
          return snapshot()
        case 'play_move_v1':
          return { ok: false, code: 'PHASE_CHANGED' }
        case 'stop_tracking_v1':
          ready(self, false)
          return snapshot()
        case 'start_match_v1':
          return responseSchema.parse({
            ...envelope(), revision: lobby.revision + 1, deadline: snapshots.dispersal.deadline,
            snapshot: { ...snapshots.dispersal, revision: lobby.revision + 1 },
          })
        case 'manage_lobby_v1': {
          if (input.settingsVersion !== lobby.settingsVersion) return { ok: false, code: 'STALE_VERSION' }
          if (input.action === 'leave' || input.action === 'cancel') return receipt()
          if (input.action === 'replace_settings') {
            server.change({
              settings: input.settings as Waiting['settings'], settingsVersion: lobby.settingsVersion + 1,
              roster: lobby.roster.map(m => ({ ...m, ready: false })),
            })
          }
          if (input.action === 'remove_member') {
            server.change({ roster: lobby.roster.filter(m => m.seatId !== input.targetSeatId) })
          }
          if (input.action === 'transfer_leader') server.change({ leaderSeatId: input.targetSeatId as string })
          return snapshot()
        }
      }
    },
  }
  return server
}
export type FakeServer = ReturnType<typeof createFakeServer>
