import { randomUUID } from 'node:crypto'
import { beforeEach, expect, it } from 'vitest'
import { outcomes, query } from '../../e2e/live/database'
import { fixAt, freshQuota, type Guest, guests, newInvite, newLobby, passDeadline, pause, settings, startMatch } from './server'

beforeEach(freshQuota)
const conflict = { ok: false, code: 'REQUEST_CONFLICT' }
const seatOf = async (player: Guest) => (await player.snapshot()).selfSeatId
const count = (sql: string) => Number(query(`select count(*) from ${sql}`)[0]![0])

it('refuses a reused request ID with another payload, for every command that keeps one', async () => {
  const [ada, ben, cleo] = await guests('Ada', 'Ben', 'Cleo') as [Guest, Guest, Guest]
  const create = { requestId: randomUUID(), name: 'Ada', settings, ...newInvite() }
  const { snapshot } = await ada.ok('create_lobby_v1', create)
  const { lobbyId } = snapshot!
  ada.lobbyId = ben.lobbyId = cleo.lobbyId = lobbyId
  // A retry finds the same lobby. A changed command with the same ID does nothing.
  expect((await ada.ok('create_lobby_v1', create)).snapshot).toEqual(snapshot)
  expect(await ada.call('create_lobby_v1', { ...create, name: 'Eve' })).toEqual(conflict)
  expect(await ada.call('create_lobby_v1', { ...create, settings: { ...settings, center: { lat: 0.001, lng: 0 } } })).toEqual(conflict)

  const join = { requestId: randomUUID(), name: 'Ben', joinCode: create.joinCode }
  const joined = await ben.ok('join_lobby_v1', join)
  expect((await ben.ok('join_lobby_v1', join)).snapshot).toEqual(joined.snapshot)
  expect(await ben.call('join_lobby_v1', { ...join, name: 'Eve' })).toEqual(conflict)
  // Request IDs belong to one guest.
  await cleo.ok('join_lobby_v1', { ...join, name: 'Cleo' })

  const versioned = { lobbyId, settingsVersion: 1 }
  const save = { ...versioned, requestId: randomUUID(), action: 'replace_settings', settings: { ...settings, catchM: 20 } }
  const saved = await ada.ok('manage_lobby_v1', save)
  // The retry carries the old version and still changes nothing.
  expect((await ada.ok('manage_lobby_v1', save)).snapshot).toEqual(saved.snapshot)
  expect(await ada.call('manage_lobby_v1', { ...save, settings: { ...settings, catchM: 25 } })).toEqual(conflict)
  expect(await ada.call('manage_lobby_v1', { ...versioned, requestId: save.requestId, action: 'cancel' })).toEqual(conflict)

  const ready = { lobbyId, settingsVersion: 2, requestId: randomUUID(), ready: true, fix: fixAt() }
  const readied = await ben.ok('set_ready_v1', ready)
  expect((await ben.ok('set_ready_v1', ready)).snapshot).toEqual(readied.snapshot)
  expect(await ben.call('set_ready_v1', { ...ready, fix: { ...ready.fix, lat: 0.0001 } })).toEqual(conflict)

  const { command } = await startMatch([ada, ben, cleo], [ada])
  expect(await ada.call('start_match_v1', { ...command, expectedRevision: command.expectedRevision + 1 })).toEqual(conflict)
  const stop = randomUUID()
  await ben.ok('stop_tracking_v1', { requestId: stop, lobbyId })
  expect((await ben.call('stop_tracking_v1', { requestId: stop, lobbyId: randomUUID() })).ok).toBe(false)
  expect(count(`game.matches where lobby_id = '${lobbyId}'`)).toBe(1)
  expect(count(`game.members where lobby_id = '${lobbyId}'`)).toBe(3)
})

it('gives nothing back when a command is replayed after its sender lost the seat or the lead', async () => {
  const [ada, ben, cleo] = await guests('Ada', 'Ben', 'Cleo') as [Guest, Guest, Guest]
  const { lobbyId, invite } = await newLobby([ada, ben])
  cleo.lobbyId = lobbyId
  const versioned = { lobbyId, settingsVersion: 1 }
  const join = { requestId: randomUUID(), name: 'Cleo', joinCode: invite.joinCode }
  await cleo.ok('join_lobby_v1', join)
  const ready = { ...versioned, requestId: randomUUID(), ready: true, fix: fixAt() }
  await cleo.ok('set_ready_v1', ready)
  const rotate = { ...versioned, requestId: randomUUID(), action: 'rotate_invite', ...newInvite() }
  await ada.ok('manage_lobby_v1', rotate)
  const remove = { ...versioned, requestId: randomUUID(), action: 'remove_member', targetSeatId: await seatOf(cleo) }
  await ada.ok('manage_lobby_v1', remove)

  for (const [name, input] of [['join_lobby_v1', join], ['set_ready_v1', ready]] as const) {
    const reply = await cleo.call(name, input)
    expect(reply.ok, name).toBe(false)
  }
  expect((await ada.snapshot()).roster).toHaveLength(2)

  const transfer = { ...versioned, requestId: randomUUID(), action: 'transfer_leader', targetSeatId: await seatOf(ben) }
  await ada.ok('manage_lobby_v1', transfer)
  const { revision } = await ben.snapshot()
  // Late copies of what the former leader once did change nothing now.
  for (const command of [rotate, remove, transfer]) {
    const reply = await ada.call('manage_lobby_v1', command)
    if (reply.ok) expect(reply.snapshot).toEqual(await ada.snapshot())
  }
  expect(await cleo.call('join_lobby_v1', { name: 'Cleo', joinCode: rotate.joinCode })).toMatchObject({ code: 'INVITE_UNAVAILABLE' })
  const now = await ben.snapshot()
  expect(now).toMatchObject({ revision, leaderSeatId: now.selfSeatId })

  const leave = { ...versioned, requestId: randomUUID(), action: 'leave' }
  expect(await ada.ok('manage_lobby_v1', leave)).toMatchObject({ snapshot: null, revision: null })
  expect(await ada.ok('manage_lobby_v1', leave)).toMatchObject({ snapshot: null, revision: null })
  expect(await ada.call('manage_lobby_v1', { ...leave, action: 'cancel' })).toMatchObject({ ok: false })
  expect((await ben.snapshot()).roster).toHaveLength(1)
})

it('answers replays from an earlier phase with the present state and without a second effect', async () => {
  const players = await guests('Ada', 'Ben', 'Cleo') as [Guest, Guest, Guest]
  const [ada, ben, cleo] = players
  const { lobbyId, invite } = await newLobby(players)
  const ready = { lobbyId, settingsVersion: 1, requestId: randomUUID(), ready: true, fix: fixAt() }
  await ben.ok('set_ready_v1', ready)
  const { command, roles } = await startMatch(players, [ada])
  const early = await ada.ok('start_match_v1', command)
  expect(early.snapshot).toMatchObject({ phase: 'dispersal' })

  /** Sends every old command again and expects one fixed state. */
  async function replay(expected: object) {
    const { revision } = await ada.snapshot()
    const start = await ada.ok('start_match_v1', command)
    expect(start.snapshot).toMatchObject({ revision, ...expected })
    const old = await ben.call('set_ready_v1', ready)
    if (old.ok) expect(old.snapshot).toMatchObject({ revision, ...expected })
    else expect(old.code).toBe('PHASE_CHANGED')
    expect(await cleo.call('join_lobby_v1', { name: 'Cleo', joinCode: invite.joinCode })).toMatchObject({ code: 'INVITE_UNAVAILABLE' })
    expect((await ada.snapshot()).revision).toBe(revision)
    expect(count(`game.matches where lobby_id = '${lobbyId}'`)).toBe(1)
    expect(new Map(query(`select m.nickname, a.role from game.assignments a join game.members m using (lobby_id, seat_id)
      where a.lobby_id = '${lobbyId}'`) as [string, string][])).toEqual(roles)
  }
  await replay({ phase: 'dispersal' })

  passDeadline(lobbyId)
  await replay({ phase: 'active', roundIndex: 1 })
  // A reading sent before a stop arrives after it, then arrives again.
  const reading = fixAt()
  expect(await ben.sync(reading, 1)).toMatchObject({ tracking: 'good' })
  const stop = { requestId: randomUUID(), lobbyId }
  // Newer than the last accepted reading, so that only the stop can refuse it.
  const late = fixAt()
  await ben.ok('stop_tracking_v1', stop)
  for (const fix of [reading, late, late]) expect(await ben.sync(fix, 1)).toMatchObject({ ok: true, tracking: 'off' })
  await pause(2.1)
  expect(await ben.sync(fixAt(), 1)).toMatchObject({ tracking: 'good' })
  // The old stop comes in once more. The player shares again by now.
  expect(await ben.ok('stop_tracking_v1', stop)).toMatchObject({ tracking: 'good' })

  passDeadline(lobbyId)
  await replay({ phase: 'intermission' })
  expect(await ben.sync(fixAt(0, { age: 1 }), 1)).toEqual({ ok: false, code: 'PHASE_CHANGED' })
  passDeadline(lobbyId)
  await replay({ phase: 'active', roundIndex: 2 })
  passDeadline(lobbyId)
  await replay({ phase: 'finished' })
  const result = [...outcomes(lobbyId)].sort()
  expect((await ben.ok('stop_tracking_v1', { requestId: randomUUID(), lobbyId })).snapshot).toMatchObject({ phase: 'finished' })
  expect([...outcomes(lobbyId)].sort()).toEqual(result)
})
