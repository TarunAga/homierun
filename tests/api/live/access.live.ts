import { randomUUID } from 'node:crypto'
import { beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { requestSchemas, type RpcName } from '../../../src/contracts'
import { query } from '../../e2e/live/database'
import { fixAt, freshQuota, type Guest, guests, type Input, key, newInvite, newLobby, passDeadline, send, settings, startMatch } from './server'

/** Every v1 operation, with each of its actions, as somebody would send it to a lobby. */
function operations(lobbyId: string, targetSeatId: string, settingsVersion = 1, expectedRevision = 0): [RpcName, Input][] {
  const versioned = { lobbyId, settingsVersion }
  const manage = (action: string, extra: Input = {}): [RpcName, Input] => ['manage_lobby_v1', { ...versioned, action, ...extra }]
  return [
    ['sync_v1', { lobbyId, knownRevision: null, roundIndex: null }],
    ['sync_v1', { lobbyId, knownRevision: null, roundIndex: 1, fix: fixAt() }],
    ['resume_v1', { lobbyId }],
    ['stop_tracking_v1', { lobbyId }],
    ['play_move_v1', { lobbyId, move: 'snitch' }],
    ['play_move_v1', { lobbyId, move: 'taunt', sound: 'laugh' }],
    ['set_ready_v1', { ...versioned, ready: true, fix: fixAt() }],
    ['set_ready_v1', { ...versioned, ready: false }],
    ['start_match_v1', { ...versioned, expectedRevision }],
    manage('replace_settings', { settings }), manage('rotate_invite', newInvite()), manage('remove_member', { targetSeatId }),
    manage('transfer_leader', { targetSeatId }), manage('cancel'), manage('leave'),
  ]
}
const others: [RpcName, Input][] = [
  ['create_lobby_v1', { name: 'Nobody', settings, ...newInvite() }],
  ['join_lobby_v1', { name: 'Nobody', joinCode: newInvite().joinCode }],
  ['preview_zones_v1', { settings }],
]

/** Everything stored about one lobby, including heartbeats, readings and retry keys. */
const stored = (lobbyId: string) => query(`select md5(concat(
  (select l from game.lobbies l where id = '${lobbyId}'),
  (select jsonb_agg(m order by seat_id) from game.members m where lobby_id = '${lobbyId}'),
  (select jsonb_agg(g) from game.matches g where lobby_id = '${lobbyId}'),
  (select jsonb_agg(f order by f.seat_id) from game.latest_fixes f join game.matches g on g.id = f.match_id where g.lobby_id = '${lobbyId}'),
  (select jsonb_agg(c order by c.seat_id) from game.coverage c join game.matches g on g.id = c.match_id where g.lobby_id = '${lobbyId}'),
  (select jsonb_agg(k order by k.request_id) from game.request_keys k where lobby_id = '${lobbyId}')))`)[0]![0]

let leader: Guest, former: Guest, member: Guest, removed: Guest, outsider: Guest
let lobbyId: string, otherLobby: string, oldInvite: ReturnType<typeof newInvite>
const seats: Record<string, string> = {}

beforeAll(async () => {
  [former, leader, member, removed, outsider] = await guests('Former', 'Leader', 'Member', 'Removed', 'Outsider') as [Guest, Guest, Guest, Guest, Guest]
  ;({ lobbyId: otherLobby } = await newLobby([outsider]))
  ;({ lobbyId, invite: oldInvite } = await newLobby([former, leader, member, removed]))
  for (const { seatId, name } of (await former.snapshot()).roster) seats[name] = seatId
  seats.Outsider = (await outsider.snapshot()).selfSeatId
  const versioned = { lobbyId, settingsVersion: 1 }
  await former.ok('manage_lobby_v1', { ...versioned, action: 'remove_member', targetSeatId: seats.Removed })
  // The change of leader retires the invite too, so look before it.
  const { joinCode } = oldInvite
  expect(await removed.call('join_lobby_v1', { name: 'Removed', joinCode }), 'the invite after a removal').toMatchObject({ code: 'INVITE_UNAVAILABLE' })
  await former.ok('manage_lobby_v1', { ...versioned, action: 'transfer_leader', targetSeatId: seats.Leader })
})

beforeEach(freshQuota)

it('lists every operation of the contract', () => {
  const named = new Set([...operations(lobbyId, seats.Member!), ...others].map(([name]) => name))
  expect([...named].sort()).toEqual(Object.keys(requestSchemas).sort())
})

it('refuses every operation without a valid session', async () => {
  const before = stored(lobbyId)
  const [header, payload, signature] = leader.token.split('.') as [string, string, string]
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString())
  const forged = Buffer.from(JSON.stringify({ ...claims, role: 'service_role' })).toString('base64url')
  const none = Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')
  const tokens = { none: undefined, 'the public key': key, 'changed claims': `${header}.${forged}.${signature}`, unsigned: `${none}.${payload}.` }
  for (const [label, token] of Object.entries(tokens)) {
    for (const [name, input] of [...operations(lobbyId, seats.Member!), ...others]) {
      const { status, text } = await send('/rest/v1/rpc/' + name, { token, body: { input: { requestId: randomUUID(), ...input } } })
      expect(status, `${name} with ${label}`).toBe(401)
      expect(text).not.toMatch(/snapshot|serverNow|Former|Leader|Member/)
    }
  }
  expect(stored(lobbyId)).toBe(before)
})

describe.each(['waiting', 'dispersal', 'active'])('while %s', phase => {
  beforeAll(async () => {
    if (phase === 'dispersal') {
      await startMatch([leader, former, member])
    } else if (phase === 'active') {
      passDeadline(lobbyId)
      expect(await member.snapshot()).toMatchObject({ phase: 'active', roundIndex: 1 })
      await member.sync(fixAt(), 1)
    }
  })

  it.each(['outsider', 'removed member'])('gives the %s nothing, and answers as if the lobby did not exist', async who => {
    const caller = who === 'outsider' ? outsider : removed
    const before = stored(lobbyId)
    const known = operations(lobbyId, seats.Member!), unknown = operations(randomUUID(), seats.Member!)
    for (const [i, [name, input]] of known.entries()) {
      const reply = await caller.call(name, input)
      expect(reply, `${name} ${input.action ?? ''}`).toEqual({ ok: false, code: 'NOT_MEMBER' })
      expect(await caller.call(...unknown[i]!)).toEqual(reply)
    }
    expect(stored(lobbyId)).toBe(before)
  })

  it('keeps every retired invite shut', async () => {
    const { joinCode, inviteToken } = oldInvite
    const refused = await outsider.call('join_lobby_v1', { name: 'Nobody', joinCode: newInvite().joinCode })
    expect(refused).toMatchObject({ ok: false })
    for (const invite of [{ joinCode }, { inviteToken }]) {
      expect(await outsider.call('join_lobby_v1', { name: 'Nobody', ...invite })).toEqual(refused)
      expect(await removed.call('join_lobby_v1', { name: 'Removed', ...invite })).toMatchObject({ code: 'INVITE_UNAVAILABLE' })
    }
  })

  it('keeps leader commands from the former leader and a plain member', async () => {
    const { revision } = await member.snapshot()
    const roster = () => query(`select m.nickname, l.leader_seat_id = m.seat_id, l.status, l.settings_version
      from game.members m join game.lobbies l on l.id = m.lobby_id where l.id = '${lobbyId}' order by 1`)
    const before = roster()
    const commands = operations(lobbyId, seats.Leader!, 1, revision)
      .filter(([name, { action }]) => name === 'start_match_v1' || (action && action !== 'leave'))
    expect(commands).toHaveLength(6)
    for (const caller of [former, member]) {
      for (const [name, input] of commands) {
        const reply = await caller.call(name, input)
        // Settings, invites and the roster are closed to everybody once the match runs.
        const codes = phase === 'waiting' || name === 'start_match_v1' ? ['FORBIDDEN'] : ['FORBIDDEN', 'PHASE_CHANGED']
        expect(codes, `${caller.name}: ${name} ${input.action ?? ''} gave ${JSON.stringify(reply)}`).toContain(reply.ok || reply.code)
      }
    }
    expect(roster()).toEqual(before)
    expect((await member.snapshot()).revision).toBe(revision)
  })
})

it('does not let a leader reach into another lobby', async () => {
  const before = stored(lobbyId)
  for (const action of ['remove_member', 'transfer_leader']) {
    const reply = await outsider.call('manage_lobby_v1', { lobbyId: otherLobby, settingsVersion: 1, action, targetSeatId: seats.Member })
    expect(reply.ok, action).toBe(false)
  }
  expect((await outsider.snapshot()).roster).toHaveLength(1)
  expect(stored(lobbyId)).toBe(before)
})

it('rejects claims about the caller, the role, the outcome and the time in every operation', async () => {
  const before = stored(lobbyId)
  const claims = { actor: randomUUID(), guestId: randomUUID(), seatId: seats.Member, role: 'tagger', outcome: 'survived', serverNow: new Date().toISOString() }
  for (const [name, input] of [...operations(lobbyId, seats.Member!), ...others]) {
    freshQuota()
    const wanted = { input: { requestId: randomUUID(), ...input } }
    for (const [field, value] of Object.entries(claims)) {
      expect(await member.call(name, { ...wanted.input, [field]: value }), `${name} with ${field}`).toEqual({ ok: false, code: 'INVALID_INPUT' })
    }
    const beside = await send('/rest/v1/rpc/' + name, { token: member.token, body: { ...wanted, actor: randomUUID() } })
    expect(beside.status, `${name} with a second argument`).toBe(404)
  }
  expect(stored(lobbyId)).toBe(before)
})

it('exposes the nine operations and nothing else', async () => {
  const wanted = Object.keys(requestSchemas).sort()
  for (const token of [member.token, undefined]) {
    const { status, json } = await send('/rest/v1/', { token })
    // The generated description lists whatever this caller may reach.
    if (status === 200) expect(Object.keys(json.paths).filter(path => path !== '/').sort()).toEqual(token ? wanted.map(name => '/rpc/' + name) : [])
    else expect([401, 403, 404]).toContain(status)
  }

  const relations = query(`select c.relname from pg_class c where relnamespace = 'game'::regnamespace and relkind in ('r','v','m','p')`).flat()
  expect(relations).toEqual(expect.arrayContaining(['assignments', 'outcomes', 'latest_fixes', 'members', 'pair_evidence']))
  for (const relation of relations) {
    for (const method of ['GET', 'POST', 'PATCH', 'DELETE']) {
      const body = method === 'GET' ? undefined : {}
      const open = await send('/rest/v1/' + relation, { token: member.token, method, body })
      expect(open.status, `${method} ${relation}`).toBe(404)
      const closed = await send('/rest/v1/' + relation, { token: member.token, method, body, profile: 'game' })
      expect(closed.status, `${method} game.${relation}`).toBe(406)
    }
  }
  const helpers = query(`select distinct proname from pg_proc where pronamespace = 'game'::regnamespace`).flat()
  expect(helpers).toEqual(expect.arrayContaining(['snapshot', 'advance', 'cancel', 'settle', 'set_admission', 'live_action']))
  for (const helper of helpers) {
    if (!wanted.includes(helper)) expect((await send('/rest/v1/rpc/' + helper, { token: member.token, body: {} })).status, helper).toBe(404)
    expect((await send('/rest/v1/rpc/' + helper, { token: member.token, body: {}, profile: 'game' })).status, 'game.' + helper).toBe(406)
  }
  const graph = await send('/graphql/v1', { token: member.token, body: { query: '{ __schema { types { name } } }' } })
  expect(graph.text).not.toMatch(/assignment|outcome|lobb|member|latest/i)
})
