import { randomUUID } from 'node:crypto'
import { beforeEach, expect, it } from 'vitest'
import type { RpcResponse } from '../../../src/contracts'
import { hold, moveDeadline, outcomes, query, storedFixes } from '../../e2e/live/database'
import { random, shuffle } from '../../seed'
import { fixAt, freshQuota, type Guest, guests, newInvite, newLobby, passDeadline, pause, settings, startMatch } from './server'

beforeEach(freshQuota)
const codes = (replies: RpcResponse[]) => replies.map(reply => reply.ok ? 'OK' : reply.code).sort()

/** Queues the requests behind a held lobby, in this order, then lets them go. */
async function queued(lobbyId: string, requests: (() => Promise<RpcResponse>)[], before?: () => Promise<unknown>) {
  const held = await hold(lobbyId)
  const replies: Promise<RpcResponse>[] = []
  try {
    for (const request of requests) {
      const reply = request()
      reply.catch(() => {})
      replies.push(reply)
      await held.waiting(replies.length)
    }
    await before?.()
  } finally {
    await held.release()
  }
  return Promise.all(replies)
}

it('fills seat 20 once, then starts one match with 19 taggers from two starts at once', async () => {
  const everyone = await guests(...Array.from({ length: 25 }, (_, i) => `Guest ${i + 1}`))
  const seated = everyone.slice(0, 19)
  const { lobbyId, invite } = await newLobby(seated, { taggerCount: 19 })
  // Six guests want the last seat, three with the link and three with the code.
  const rivals = everyone.slice(19)
  const replies = await queued(lobbyId, rivals.map((guest, i) => () => guest.call('join_lobby_v1', {
    name: guest.name, ...(i % 2 ? { joinCode: invite.joinCode } : { inviteToken: invite.inviteToken }),
  })))
  expect(codes(replies)).toEqual([...Array(5).fill('CAPACITY_REACHED'), 'OK'])
  const winner = rivals[replies.findIndex(reply => reply.ok)]!
  winner.lobbyId = lobbyId
  const { roster } = await seated[0]!.snapshot()
  expect(new Set(roster.map(({ name }) => name))).toEqual(new Set([...seated, winner].map(({ name }) => name)))
  // The others are free to play elsewhere, so no half-made seat is left.
  await rivals.find(guest => guest !== winner)!.ok('create_lobby_v1', { name: 'Free', settings, ...newInvite() })

  const players = [...seated, winner]
  await Promise.all(players.map(player => player.ok('set_ready_v1', { lobbyId, settingsVersion: 1, ready: true, fix: fixAt() })))
  const { revision } = await seated[0]!.snapshot()
  const command = { lobbyId, settingsVersion: 1, expectedRevision: revision }
  const starts = await queued(lobbyId, [0, 1].map(() => () => seated[0]!.call('start_match_v1', { ...command, requestId: randomUUID() })))
  expect(codes(starts)).toEqual(['OK', 'PHASE_CHANGED'])
  expect(query(`select count(*), count(distinct a.seat_id), count(*) filter (where a.role = 'tagger'), count(distinct g.id)
    from game.matches g join game.assignments a on a.match_id = g.id where g.lobby_id = '${lobbyId}'`)).toEqual([['20', '20', '19', '1']])
})

it('gives one guest one seat from two joins at once', async () => {
  const [ada, ben] = await guests('Ada', 'Ben') as [Guest, Guest]
  const { lobbyId, invite } = await newLobby([ada])
  const replies = await queued(lobbyId, [{ joinCode: invite.joinCode }, { inviteToken: invite.inviteToken }]
    .map(proof => () => ben.call('join_lobby_v1', { name: 'Ben', ...proof })))
  expect(codes(replies)).toEqual(['OK', 'OK'])
  expect((await ada.snapshot()).roster.map(({ name }) => name).sort()).toEqual(['Ada', 'Ben'])
})

it('does not start over a settings change or a withdrawal that came first, nor change settings after a start', async () => {
  const change = { action: 'replace_settings', settings: { ...settings, catchM: 20 } }
  for (const first of ['settings', 'stop', 'start'] as const) {
    freshQuota()
    const players = await guests('Ada', 'Ben', 'Cleo') as [Guest, Guest, Guest]
    const { lobbyId } = await newLobby(players)
    const versioned = { lobbyId, settingsVersion: 1 }
    await Promise.all(players.map(player => player.ok('set_ready_v1', { ...versioned, ready: true, fix: fixAt() })))
    const { revision } = await players[0].snapshot()
    const start = () => players[0].call('start_match_v1', { ...versioned, expectedRevision: revision })
    const save = () => players[0].call('manage_lobby_v1', { ...versioned, ...change })
    const stop = () => players[1].call('stop_tracking_v1', { lobbyId })
    const replies = await queued(lobbyId, { settings: [save, start], stop: [stop, start], start: [start, save] }[first])
    expect(replies.map(reply => reply.ok || reply.code), first).toEqual(
      [true, first === 'start' ? 'PHASE_CHANGED' : 'STALE_VERSION'])
    const after = await players[2].snapshot()
    expect(after.phase).toBe(first === 'start' ? 'dispersal' : 'waiting')
    // With the new revision the start still has to wait for whoever is no longer ready.
    if (first === 'stop') {
      expect(await players[0].call('start_match_v1', { ...versioned, expectedRevision: after.revision })).toMatchObject({ code: 'NOT_READY' })
    }
  }
})

it('reveals once when every phone meets the deadline together, and takes no reading from the round that ended', async () => {
  const players = await guests('Ada', 'Ben', 'Cleo', 'Dan', 'Eve')
  const { lobbyId } = await newLobby(players)
  const order = shuffle(players, random('deadline'))
  await startMatch(players, [order[0]!])
  passDeadline(lobbyId)
  const { revision } = await players[0]!.snapshot()
  // A first pair of readings makes the next one complete a catch.
  await Promise.all(players.map(player => player.ok('sync_v1', { lobbyId, knownRevision: revision, roundIndex: 1, fix: fixAt() })))
  await pause(2.1)
  const deadline = moveDeadline(lobbyId, 6)
  const requests = order.map((player, i) => () =>
    i === 4 ? player.call('stop_tracking_v1', { lobbyId }) : i === 3 ? player.call('resume_v1', { lobbyId }) : player.sync(fixAt(), 1, revision))
  const replies = await queued(lobbyId, requests, async () => {
    expect(query(`select clock_timestamp() < '${deadline}'`), 'requests must arrive before the deadline').toEqual([['t']])
    while (query(`select clock_timestamp() < '${deadline}'::timestamptz + interval '200 ms'`)[0]![0] === 't') await pause(0.1)
  })
  expect(codes(replies)).toEqual(['OK', 'OK', ...Array(3).fill('PHASE_CHANGED')])
  const views = await Promise.all(players.map(player => player.snapshot()))
  for (const view of views) expect(view).toMatchObject({ phase: 'intermission', revision: revision + 1, roster: views[0]!.roster })
  // The readings that would have completed the catch came too late.
  expect(outcomes(lobbyId).size).toBe(0)
  expect(storedFixes(lobbyId)).toBe(0)
})

it('records one catch when two taggers and the hider report at the same moment', async () => {
  const players = await guests('Ada', 'Ben', 'Cleo', 'Dan')
  const [first, second, hider, other] = shuffle(players, random('catch')) as [Guest, Guest, Guest, Guest]
  const { lobbyId } = await newLobby(players, { taggerCount: 2 })
  await startMatch(players, [first, second])
  passDeadline(lobbyId)
  const { revision } = await players[0]!.snapshot()
  const close = [first, second, hider]
  await other.sync(fixAt(60), 1, revision)
  await Promise.all(close.map(player => player.sync(fixAt(), 1, revision)))
  await pause(2.1)
  const replies = await queued(lobbyId, shuffle(close, random('order')).map(player => () => player.sync(fixAt(), 1, revision)))
  expect(new Set(replies.map(reply => JSON.stringify({ ...reply, serverNow: '' }))).size, 'one reply for all').toBe(1)
  expect([...outcomes(lobbyId)]).toEqual([[hider.name, 'caught']])
  expect((await other.snapshot()).revision).toBe(revision)
})
