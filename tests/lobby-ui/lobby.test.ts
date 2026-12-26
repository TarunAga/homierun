import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Fix } from '../../src/contracts'
import { createInviteStore } from '../../src/lobby/invite'
import { createLobbyController } from '../../src/lobby/lobbyController'
import { preflight, rosterNews, startBlockers } from '../../src/lobby/lobbyModel'
import { createMonitor } from '../../src/transport/monitor'
import { createFakeServer, ids, waitingLobby, type FakeServer } from './fakeServer'

const [leader, self, third] = ids as [string, string, string]
const fix: Fix = {
  fixId: 'aa0f2d03-3c4b-4af5-8d5b-b8eff3a45bc2', lat: 0, lng: 0, accuracyM: 5, capturedAt: '2026-12-15T10:00:00.000Z',
}
const invite = { inviteToken: 'ab'.repeat(16), joinCode: 'ABCDEFGH' }

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('document', { hidden: false, addEventListener() {}, removeEventListener() {} })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

async function setup(server: FakeServer = createFakeServer(waitingLobby({ selfSeatId: leader })), tab?: Tab) {
  const data = new Map<string, string>()
  const invites = createInviteStore(() => ({
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, value) },
    removeItem: key => { data.delete(key) },
  }))
  invites.save(server.lobby.lobbyId, invite)
  const navigate = vi.fn()
  const rememberStop = vi.fn<(stopped: boolean) => void>(tab?.rememberStop)
  const controller = createLobbyController({
    lobbyId: server.lobby.lobbyId, transport: server.transport, invites, navigate, rememberStop,
    ...(tab ? { isStopped: tab.isStopped, storageEvents: tab.events } : {}),
    watchLobby: createMonitor(server.transport, Date.now),
  })
  controller.connect()
  await vi.advanceTimersByTimeAsync(0)
  return { server, controller, invites, navigate, rememberStop, state: () => controller.getState(), data }
}

type Tab = ReturnType<ReturnType<typeof stopRecord>['tab']>
/** The shared Stop record of one device. Every other tab hears about a change, as in a browser. */
function stopRecord() {
  const tabs: EventTarget[] = []
  const record = {
    stopped: false,
    tab(hears = true) {
      const events = new EventTarget()
      if (hears) tabs.push(events)
      return {
        events,
        isStopped: () => record.stopped,
        rememberStop(stopped: boolean) {
          if (record.stopped === stopped) return
          record.stopped = stopped
          tabs.forEach(other => { if (other !== events) other.dispatchEvent(new Event('storage')) })
        },
      }
    },
  }
  return record
}

describe('start conditions', () => {
  it('explains each reason Start is disabled', () => {
    const lobby = waitingLobby()
    expect(startBlockers(lobby)).toEqual([])
    expect(startBlockers({ ...lobby, roster: lobby.roster.slice(0, 2) })[0]).toContain('1 more player')
    expect(startBlockers({ ...lobby, settings: { ...lobby.settings, taggerCount: 3 } })[0]).toContain('2 or fewer')
    const roster = lobby.roster.map(m => ({ ...m, ready: m.seatId === leader }))
    expect(startBlockers({ ...lobby, roster })[0]).toBe('Waiting for 2 to be ready: you, Cedar.')
  })

  it('checks GPS quality and the whole uncertainty circle before readiness', () => {
    const { settings } = waitingLobby()
    expect(preflight(settings, fix, 'ready')).toBeNull()
    expect(preflight(settings, fix, 'weak')).toContain('accurate')
    expect(preflight(settings, null, 'denied')).toContain('accurate')
    // About 196 m north with 5 m accuracy overlaps a 200 m edge.
    expect(preflight(settings, { ...fix, lat: 0.001763 }, 'ready')).toContain('inside the play area')
    const parkOutline = { type: 'Polygon' as const, coordinates: [[
      [0.001, 0.001], [0.002, 0.001], [0.002, 0.002], [0.001, 0.001],
    ]] as [[number, number][]] }
    expect(preflight({ ...settings, parkOutline }, fix, 'ready')).toContain('inside the play area')
  })

  it('announces joins, departures and settings changes', () => {
    const before = waitingLobby()
    const after = waitingLobby({ settingsVersion: 2, roster: [before.roster[0]!, before.roster[1]!] })
    expect(rosterNews(before, after)).toBe('Cedar left. Game settings changed. Get ready again.')
    expect(rosterNews(null, after)).toBe('')
  })
})

describe('lobby controller', () => {
  it('refetches and explains a stale settings save', async () => {
    const { server, controller, state } = await setup()
    server.change({ settingsVersion: 2 })
    expect(await controller.replaceSettings(server.lobby.settings, 1)).toBe(false)
    await vi.advanceTimersByTimeAsync(0)
    expect(state().notice).toContain('changed before that was saved')
    expect(state().snapshot?.settingsVersion).toBe(2)
    expect(server.sent('sync_v1').at(-1)?.knownRevision).toBeNull()
  })

  it('reuses one requestId after network loss and waits out retryAfterMs', async () => {
    const { server, controller, state } = await setup()
    server.fail('start_match_v1', 'NETWORK', 'RATE_LIMITED')
    server.retryAfterMs = 5000
    await controller.start()
    expect(state().notice).toContain('Can’t reach the server')
    await controller.start()
    expect(state().notice).toContain('5 seconds')
    await controller.start()
    expect(server.sent('start_match_v1')).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(5000)
    await controller.start()
    const sent = server.sent('start_match_v1')
    expect(new Set(sent.map(input => input.requestId)).size).toBe(1)
    expect(sent).toHaveLength(3)
  })

  it('waits out a full server without losing anyone’s readiness, then retries the same start', async () => {
    const { server, controller, state, navigate } = await setup()
    server.fail('start_match_v1', 'CAPACITY_REACHED')
    server.retryAfterMs = 20_000
    expect(await controller.start()).toBe(false)
    expect(state().notice).toBe('Too many games are running right now. Try again in 20 seconds.')
    expect(state().ended).toBeNull()
    await vi.advanceTimersByTimeAsync(19_000)
    expect(startBlockers(state().snapshot!)).toEqual([])
    expect(await controller.start()).toBe(false)
    expect(server.sent('start_match_v1')).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(await controller.start()).toBe(true)
    const [first, second] = server.sent('start_match_v1')
    expect(second).toEqual(first)
    expect(navigate).toHaveBeenCalledWith('/match/' + server.lobby.lobbyId, { replace: true })
  })

  // W05's commands close an expired lobby and answer PHASE_CHANGED. W06's start answers NOT_MEMBER.
  it.each([
    ['set_ready_v1', 'PHASE_CHANGED'], ['start_match_v1', 'NOT_MEMBER'],
  ] as const)('shows an expired lobby as closed after %s answers %s', async (name, code) => {
    const { server, controller, state } = await setup()
    server.fail(name, code)
    const cancelled = { ...server.lobby, phase: 'cancelled', revision: server.lobby.revision + 1 } as object
    for (const key of ['settings', 'settingsVersion']) delete (cancelled as Record<string, unknown>)[key]
    server.lobby = { ...cancelled, roster: server.lobby.roster.map(({ seatId, name }) => ({ seatId, name })) } as never
    if (name === 'start_match_v1') await controller.start()
    else await controller.ready({ ...fix, capturedAt: new Date().toISOString() })
    await vi.advanceTimersByTimeAsync(0)
    expect(state().ended).toBe('cancelled')
  })

  it('clears the invite and moves to the match on start', async () => {
    const { controller, invites, navigate, server } = await setup()
    await controller.start()
    expect(navigate).toHaveBeenCalledWith('/match/' + server.lobby.lobbyId, { replace: true })
    expect(invites.load(server.lobby.lobbyId)).toBeNull()
  })

  it.each(['transferLeader', 'removeMember'] as const)('drops the revoked invite after %s', async action => {
    const { controller, invites, state, server } = await setup()
    expect(state().invite).toEqual(invite)
    await controller[action](third)
    expect(state().invite).toBeNull()
    expect(invites.load(server.lobby.lobbyId)).toBeNull()
  })

  it('never shows a stored invite to a member who is not the leader', async () => {
    const { state, data } = await setup(createFakeServer(waitingLobby()))
    expect(state().invite).toBeNull()
    expect(data.size).toBe(0)
  })

  it('saves rotated material only once the server accepts it', async () => {
    const { server, controller, state, invites } = await setup()
    server.fail('rotate_invite', 'INVITE_UNAVAILABLE')
    await controller.rotateInvite()
    const [first, second] = server.sent('manage_lobby_v1')
    expect(second!.inviteToken).not.toBe(first!.inviteToken)
    expect(state().invite?.joinCode).toBe(second!.joinCode)
    expect(invites.load(server.lobby.lobbyId)).toEqual(state().invite)
    server.fail('rotate_invite', 'NETWORK')
    await controller.rotateInvite()
    expect(state().invite).toBeNull()
    await controller.rotateInvite()
    const sent = server.sent('manage_lobby_v1')
    expect(sent.at(-1)).toEqual(sent.at(-2))
    expect(state().invite?.joinCode).toBe(sent.at(-1)!.joinCode)
  })

  it('cancels with a receipt and clears the invite', async () => {
    const { controller, state, data } = await setup()
    await controller.cancel()
    expect(state().ended).toBe('cancelled')
    expect(data.size).toBe(0)
  })

  it('leaves as a member without reporting a removal', async () => {
    const { controller, state } = await setup(createFakeServer(waitingLobby()))
    await controller.leave()
    expect(state().ended).toBe('left')
  })

  it('reports removal and lost connections from the watch', async () => {
    const { server, state } = await setup()
    server.offline = true
    await vi.advanceTimersByTimeAsync(3000)
    expect(state().connection).toBe('offline')
    server.offline = false
    await vi.advanceTimersByTimeAsync(3000)
    expect(state().connection).toBe('online')
    server.member = false
    await vi.advanceTimersByTimeAsync(3000)
    expect(state().ended).toBe('not-member')
  })

  it('sends heartbeat fixes only while ready, and Stop sharing clears readiness', async () => {
    vi.setSystemTime(new Date(fix.capturedAt))
    const lobby = waitingLobby()
    lobby.roster = lobby.roster.map(m => ({ ...m, ready: m.seatId !== self }))
    const { server, controller, state } = await setup(createFakeServer(lobby))
    const later = (n: number) => ({ ...fix, capturedAt: new Date(Date.now() + n).toISOString() })
    controller.offerFix(later(1))
    await vi.advanceTimersByTimeAsync(3000)
    expect(server.sent('sync_v1').some(input => input.fix)).toBe(false)
    await controller.ready(later(0))
    await vi.advanceTimersByTimeAsync(0)
    controller.offerFix(later(1))
    await vi.advanceTimersByTimeAsync(3000)
    expect(server.sent('sync_v1').some(input => input.fix)).toBe(true)
    await controller.stopSharing()
    expect(server.sent('stop_tracking_v1')).toHaveLength(1)
    expect(state().snapshot?.roster.find(m => m.seatId === self)?.ready).toBe(false)
  })

  it('keeps Stop sharing retryable when the server is unreachable', async () => {
    const { server, controller, state } = await setup()
    server.fail('stop_tracking_v1', 'NETWORK')
    await controller.stopSharing()
    expect(state().stopUnsent).toBe(true)
    await controller.stopSharing()
    expect(state().stopUnsent).toBe(false)
    const [first, second] = server.sent('stop_tracking_v1')
    expect(second!.requestId).toBe(first!.requestId)
  })
})

describe('stopping and readying again', () => {
  const now = () => {
    vi.setSystemTime(new Date(fix.capturedAt))
    return (offset = 0) => ({ ...fix, fixId: crypto.randomUUID(), capturedAt: new Date(Date.now() + offset).toISOString() })
  }
  const member = () => setup(createFakeServer(waitingLobby()))
  const selfReady = (state: () => ReturnType<typeof createLobbyController>['getState'] extends () => infer S ? S : never) =>
    state().snapshot?.roster.find(m => m.seatId === self)?.ready

  it('keeps a stop for the match screen until the player shares again', async () => {
    const { server, controller, rememberStop } = await setup()
    server.fail('stop_tracking_v1', 'NETWORK')
    await controller.stopSharing()
    // The leader may start the match before the server hears about this stop.
    await controller.start()
    expect(rememberStop.mock.calls).toEqual([[true]])

    const other = await setup()
    await other.controller.stopSharing()
    await other.controller.ready({ ...fix, fixId: crypto.randomUUID(), capturedAt: new Date().toISOString() })
    expect(other.rememberStop.mock.calls).toEqual([[true], [false]])
  })

  it('sends a new stop after the player readied again', async () => {
    const at = now()
    const { server, controller, state } = await member()
    server.fail('stop_tracking_v1', 'NETWORK')
    await controller.stopSharing()
    await controller.ready(at())
    expect(state().stopUnsent).toBe(false)
    await controller.stopSharing()
    const [lost, later] = server.sent('stop_tracking_v1')
    expect(later!.requestId).not.toBe(lost!.requestId)
  })

  it('sends a new stop after location was enabled again without a new ready', async () => {
    const at = now()
    const { server, controller, state, rememberStop } = await member()
    server.fail('stop_tracking_v1', 'NETWORK')
    await controller.stopSharing()
    await vi.advanceTimersByTimeAsync(3000)
    // A reading is not consent. It neither leaves the phone nor lifts the stop.
    controller.offerFix(at(1))
    await vi.advanceTimersByTimeAsync(3000)
    expect(state().stopUnsent).toBe(true)
    expect(rememberStop.mock.calls).toEqual([[true]])
    expect(server.sent('sync_v1').some(input => input.fix)).toBe(false)

    controller.shareAgain()
    expect(rememberStop.mock.calls).toEqual([[true], [false]])
    controller.offerFix(at(1))
    await vi.advanceTimersByTimeAsync(3000)
    expect(server.sent('sync_v1').some(input => input.fix)).toBe(true)
    expect(state().stopUnsent).toBe(false)
    await controller.stopSharing()
    const [lost, later] = server.sent('stop_tracking_v1')
    expect(later!.requestId).not.toBe(lost!.requestId)
  })

  it('ignores a ready reply that arrives after Stop sharing', async () => {
    const at = now()
    const lobby = waitingLobby()
    lobby.roster = lobby.roster.map(m => ({ ...m, ready: false }))
    const { server, controller, state } = await setup(createFakeServer(lobby))
    const release = server.hold('set_ready_v1')
    const readying = controller.ready(at())
    await controller.stopSharing()
    release()
    expect(await readying).toBe(false)
    expect(selfReady(state)).toBe(false)
    expect(state().notice).toBe('')
    expect(state().busy).toBeNull()
  })

  it('withdraws a stop still in flight once the player readies again', async () => {
    const at = now()
    const { server, controller, state } = await member()
    const call = vi.spyOn(server.transport, 'call')
    const release = server.hold('stop_tracking_v1')
    const stopping = controller.stopSharing()
    const readied = controller.ready(at())
    const signal = call.mock.calls.find(([name]) => name === 'stop_tracking_v1')?.[2]
    expect(signal?.aborted).toBe(true)
    expect(await readied).toBe(true)
    release()
    expect(await stopping).toBe(false)
    expect(state().stopUnsent).toBe(false)
    expect(state().notice).toBe('')
    // The next stop is a separate request, even though the first one settled late.
    server.fail('stop_tracking_v1', 'NETWORK')
    await controller.stopSharing()
    await controller.stopSharing()
    const [first, second, third] = server.sent('stop_tracking_v1')
    expect(second!.requestId).not.toBe(first!.requestId)
    expect(third!.requestId).toBe(second!.requestId)
  })

  it('needs a reading captured after Not ready before readying again', async () => {
    const at = now()
    const { server, controller, state } = await member()
    const before = at()
    await controller.ready(before)
    server.fail('set_ready_v1', 'NETWORK')
    await vi.advanceTimersByTimeAsync(1_000)
    // The server may have applied it even though the reply was lost.
    await controller.unready()
    expect(state().readyAfter).toBe(Date.now())
    const sent = server.sent('set_ready_v1').length
    expect(await controller.ready(before)).toBe(false)
    expect(server.sent('set_ready_v1')).toHaveLength(sent)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(await controller.ready(at())).toBe(true)
  })

  it('always readies with the fix just offered, under a new requestId', async () => {
    const at = now()
    const { server, controller } = await member()
    server.fail('set_ready_v1', 'NETWORK')
    await controller.ready(at())
    await vi.advanceTimersByTimeAsync(11_000)
    const fresh = at()
    expect(await controller.ready(fresh)).toBe(true)
    const [first, second] = server.sent('set_ready_v1')
    expect(second!.requestId).not.toBe(first!.requestId)
    expect(second!.fix).toMatchObject({ fixId: fresh.fixId })
  })
})

describe('two lobby tabs of one player', () => {
  async function tabs(secondHears = true) {
    vi.setSystemTime(new Date(fix.capturedAt))
    const record = stopRecord()
    const server = createFakeServer(waitingLobby())
    const first = await setup(server, record.tab(secondHears))
    const second = await setup(server, record.tab())
    const at = (offset = 1) => ({ ...fix, fixId: crypto.randomUUID(), capturedAt: new Date(Date.now() + offset).toISOString() })
    return { record, server, first, second, at }
  }
  const sentFixes = (server: FakeServer) => server.sent('sync_v1').filter(input => input.fix).length

  it('stops every tab, and readings in the other tab do not undo it', async () => {
    const { record, server, first, second, at } = await tabs()
    server.fail('stop_tracking_v1', 'NETWORK')
    await second.controller.stopSharing()
    expect(first.state().stopped).toBe(true)
    expect(second.state().stopped).toBe(true)
    const before = sentFixes(server)
    for (let i = 0; i < 3; i++) {
      first.controller.offerFix(at())
      await vi.advanceTimersByTimeAsync(3000)
    }
    expect(record.stopped).toBe(true)
    expect(second.state().stopUnsent).toBe(true)
    expect(sentFixes(server)).toBe(before)
  })

  it('notices a stop at the next reading when the storage event was missed', async () => {
    const { record, server, first, second, at } = await tabs(false)
    await second.controller.stopSharing()
    expect(first.state().stopped).toBe(false)
    first.controller.offerFix(at())
    expect(first.state().stopped).toBe(true)
    await vi.advanceTimersByTimeAsync(3000)
    expect(sentFixes(server)).toBe(0)
    expect(record.stopped).toBe(true)
  })

  it('withdraws a ready still in flight when another tab stops', async () => {
    const { server, first, second, at } = await tabs()
    const release = server.hold('set_ready_v1')
    const readying = first.controller.ready(at())
    await second.controller.stopSharing()
    release()
    expect(await readying).toBe(false)
  })

  it('a stop still in flight cannot un-ready a player who readied again in the other tab', async () => {
    const { record, server, first, second, at } = await tabs()
    const call = vi.spyOn(server.transport, 'call')
    const release = server.hold('stop_tracking_v1')
    const stopping = second.controller.stopSharing()
    expect(await first.controller.ready(at())).toBe(true)
    expect(record.stopped).toBe(false)
    const signal = call.mock.calls.find(([name]) => name === 'stop_tracking_v1')?.[2]
    expect(signal?.aborted).toBe(true)
    release()
    expect(await stopping).toBe(false)
    expect(second.state()).toMatchObject({ stopped: false, stopUnsent: false })
    // The next stop there is a new choice, so it is a new request.
    await second.controller.stopSharing()
    const [old, next] = server.sent('stop_tracking_v1')
    expect(next!.requestId).not.toBe(old!.requestId)
  })
})

describe('held invite rotation', () => {
  it.each(['removeMember', 'transferLeader'] as const)('is not replayed after %s revoked it', async action => {
    const { server, controller } = await setup()
    server.fail('rotate_invite', 'NETWORK')
    await controller.rotateInvite()
    await controller[action](third)
    server.change({ leaderSeatId: leader })
    await vi.advanceTimersByTimeAsync(3000)
    await controller.rotateInvite()
    const rotations = server.sent('manage_lobby_v1').filter(input => input.action === 'rotate_invite')
    expect(rotations[1]!.requestId).not.toBe(rotations[0]!.requestId)
    expect(rotations[1]!.inviteToken).not.toBe(rotations[0]!.inviteToken)
  })
})

describe('failed leave or cancel after losing membership', () => {
  it.each(['leave', 'cancel'] as const)('ends the lobby when %s fails after NOT_MEMBER', async action => {
    const { server, controller, state } = await setup(createFakeServer(waitingLobby(
      action === 'cancel' ? { selfSeatId: leader } : {})))
    const release = server.hold('manage_lobby_v1')
    server.fail('manage_lobby_v1', 'NETWORK')
    const done = controller[action]()
    server.member = false
    await vi.advanceTimersByTimeAsync(3000)
    expect(state().ended).toBeNull()
    release()
    expect(await done).toBe(false)
    expect(state().ended).toBe('not-member')
  })
})

describe('notices', () => {
  it('clears a heartbeat error after the next good sync but keeps a command explanation', async () => {
    const { server, controller, state } = await setup()
    server.fail('sync_v1', 'RATE_LIMITED')
    await vi.advanceTimersByTimeAsync(3000)
    expect(state().notice).toContain('Too many attempts')
    await vi.advanceTimersByTimeAsync(3000)
    expect(state().notice).toBe('')
    server.fail('start_match_v1', 'NOT_READY')
    await controller.start()
    await vi.advanceTimersByTimeAsync(6000)
    expect(state().notice).toContain('Everyone needs to be ready')
  })
})
