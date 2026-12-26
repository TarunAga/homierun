import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { outcomes, storedFixes } from '../../e2e/live/database'
import { random, shuffle } from '../../seed'
import { type Fix, fixAt, freshQuota, type Guest, guests, newLobby, passDeadline, pause, startMatch } from './server'

const names = ['Leader', 'Two', 'Three', 'Four', 'Five']
type Move = 'tag' | 'caught' | 'out' | 'safe'
/** Metres from the centre of a 100 m zone, at the first and second reading. */
const places: Record<Move, [number, number]> = { tag: [0, 1], caught: [6, 5], out: [120, 121], safe: [60, 61] }

/**
 * Plays round one from every seat with the same requests, the same GPS quality and different hidden truths.
 * Returns what each seat saw, with IDs replaced by positions so that matches can be compared.
 */
async function play(moves: Move[], rules: { mysteryBoxes?: { lat: number, lng: number }[], snitch?: true, taunt?: true }) {
  freshQuota()
  const players = await guests(...names)
  const { lobbyId } = await newLobby(players, { taggerCount: 2, ...rules })
  const { command, roles } = await startMatch(players, players.filter((_, i) => moves[i] === 'tag'))
  expect(names.map(name => roles.get(name))).toEqual(moves.map(move => move === 'tag' ? 'tagger' : 'hider'))
  const { matchId, settingsVersion, revision, roster } = await players[0]!.snapshot() as { matchId: string, revision: number, settingsVersion: number, roster: { seatId: string, name: string }[] }
  const open = revision + 1
  const seats = new Map(roster.map(({ seatId, name }) => [seatId, names.indexOf(name)]))

  const seen: string[][] = names.map(() => [])
  const clocks: number[][] = names.map(() => [])
  /** Lets every seat make the same request, and writes down the reply without IDs and clock readings. */
  async function everyone(label: string, act: (player: Guest, seat: number) => ReturnType<Guest['call']>) {
    const replies = await Promise.all(players.map(act))
    expect(new Set(replies.flatMap(reply => reply.ok ? [reply.deadline] : [])).size, `${label}: deadlines`).toBeLessThanOrEqual(1)
    const self = names.map(name => roster.find(entry => entry.name === name)!.seatId)
    const times = replies.flatMap(reply => 'serverNow' in reply ? [Date.parse(reply.serverNow)] : [])
    if (times.length) expect(Math.max(...times) - Math.min(...times), `${label}: clocks`).toBeLessThan(5000)
    replies.forEach((reply, seat) => {
      if ('serverNow' in reply) {
        expect(reply.serverNow).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/)
        clocks[seat]!.push(Date.parse(reply.serverNow))
      }
      const text = JSON.stringify(reply, (field, value) => {
        if (field === 'serverNow' || field === 'deadline') return value && 'time'
        // Rosters are sorted by a random seat ID.
        return field === 'roster' ? value.map((entry: { name: string }) => ({ ...entry })).sort((a: { name: string }, b: { name: string }) => a.name < b.name ? -1 : 1) : value
      })
      expect(text.match(/"(role|outcome|eligible|result|reason|winner)"/)?.[0], `${label}: ${names[seat]}`).toBeUndefined()
      seen[seat]!.push(label + ' ' + text.replace(`"selfSeatId":"${self[seat]}"`, '"selfSeatId":"self"')
        .replaceAll(lobbyId, 'lobby').replaceAll(matchId, 'match').replace(/[0-9a-f-]{36}/g, id => 'seat ' + seats.get(id)))
    })
  }
  const step = (label: string, reading: 0 | 1, fixes: Fix[] = []) => everyone(label, (player, seat) => {
    fixes[seat] ??= fixAt(places[moves[seat]!][reading])
    return player.sync(fixes[seat], 1, open)
  })

  await everyone('dispersal', player => player.sync())
  passDeadline(lobbyId)
  await everyone('round one opens', player => player.sync(undefined, null, revision))
  const [first, second]: [Fix[], Fix[]] = [[], []]
  await step('first reading', 0, first)
  await pause(2.1)
  await step('second reading', 1, second)
  // The hidden truth is settled now. Everything from here on must hide it.
  await pause(0.3)
  const hidden = names.map(name => outcomes(lobbyId).get(name) ?? 'playing')
  for (const times of clocks) times.length = 0
  // One reading at the box each. Whoever is out by now has to collect like the others.
  if (rules.mysteryBoxes) await everyone('walking to a box', player => player.sync(fixAt(40), 1, open))
  if (rules.snitch) {
    for (const move of ['snitch', 'accept'] as const) await everyone(move, player => player.call('play_move_v1', { lobbyId, move }))
    await everyone('taunt', player => player.call('play_move_v1', { lobbyId, move: 'taunt', sound: 'laugh' }))
  }
  await step('the same reading again', 1, second)
  await step('an older reading', 0, first)
  await everyone('full snapshot', player => player.sync(undefined, 1, null))
  await everyone('resume', player => player.call('resume_v1', { lobbyId }))
  await everyone('resume without an ID', player => player.call('resume_v1', {}))
  await everyone('poor GPS', player => player.sync(fixAt(0, { accuracyM: 40 }), 1, open))
  await everyone('a stale round', player => player.sync(fixAt(), 2, open))
  await everyone('impossible position', player => player.sync({ ...fixAt(), lat: 91 }, 1, open))
  await everyone('leaving', player => player.call('manage_lobby_v1', { lobbyId, settingsVersion, action: 'leave' }))
  await everyone('starting again', player => player.call('start_match_v1', { ...command, requestId: randomUUID() }))
  await everyone('a second lobby', player => player.call('join_lobby_v1', { name: 'Again', joinCode: 'ABCDEFGH' }))
  // Newer than every reading so far, so that only the stop can refuse them.
  const late = players.map(() => fixAt())
  const stop = randomUUID()
  await everyone('stop', player => player.call('stop_tracking_v1', { requestId: stop, lobbyId }))
  await everyone('stop retried', player => player.call('stop_tracking_v1', { requestId: stop, lobbyId }))
  await everyone('stop reused', player => player.call('stop_tracking_v1', { requestId: stop, lobbyId: randomUUID() }))
  await everyone('a reading from before the stop', (player, seat) => player.sync(late[seat], 1, open))
  expect(storedFixes(lobbyId)).toBe(0)
  // A coarser clock for some seats would tell them apart.
  for (const [seat, times] of clocks.entries()) expect(times.some(time => time % 100), `${names[seat]}: milliseconds`).toBe(true)

  passDeadline(lobbyId)
  const reveal = await Promise.all(players.map(player => player.snapshot()))
  return { seen, hidden, reveal, players }
}

it.each([
  ['without optional rules', {}], ['with a mystery box', { mysteryBoxes: [{ lat: 40 / 110_574, lng: 0 }] }],
  ['with snitching and taunts', { snitch: true as const, taunt: true as const }],
])('answers every seat alike in round one, whatever its role and whatever happened, %s', async (_, rules) => {
  const boxes = 'mysteryBoxes' in rules
  const mindGames = 'snitch' in rules
  const next = random('secrecy')
  // Two taggers each time, since the settings are public.
  const games: Move[][] = [
    ['safe', 'tag', 'tag', 'safe', 'safe'],
    ['tag', ...shuffle<Move>(['tag', 'caught', 'out', 'safe'], next)],
    ['caught', ...shuffle<Move>(['tag', 'tag', 'out', 'safe'], next)],
    ['out', ...shuffle<Move>(['tag', 'tag', 'caught', 'caught'], next)],
  ]
  const played = []
  for (const moves of games) {
    const game = await play(moves, rules)
    // The games really differ under the surface.
    expect(game.hidden).toEqual(moves.map(move => ({ tag: 'playing', caught: 'caught', out: 'disqualified', safe: 'playing' })[move]))
    played.push(game)
  }
  const [quiet, ...others] = played as [typeof played[0], ...typeof played]
  expect(quiet.seen[0]).toHaveLength(boxes ? 20 : mindGames ? 22 : 19)
  // The script reaches every state that a phone can be told about.
  const all = quiet.seen[0]!.join('\n')
  expect(['"good"', '"weak"', '"off"', 'PHASE_CHANGED', 'INVALID_INPUT', 'NOT_MEMBER', '"snapshot":null'].filter(word => !all.includes(word))).toEqual([])
  expect(all).not.toContain('"moves"')
  const box = [...all.matchAll(/"state":"(\w+)"/g)].map(match => match[1])
  expect([...new Set(box)]).toEqual(boxes ? ['none', 'held'] : [])
  for (const [i, game] of others.entries()) {
    for (const [seat, name] of names.entries()) {
      expect(game.seen[seat], `game ${i + 2}, ${name} (${games[i + 1]![seat]})`).toEqual(quiet.seen[seat])
    }
  }
  // Only commands of the leader separate one seat from another.
  for (const game of played) {
    const plain = (seat: number) => game.seen[seat]!.filter(line => !/^(leaving|starting again) /.test(line))
    for (const [seat, name] of names.entries()) expect(plain(seat), name).toEqual(plain(0))
    for (const seat of [2, 3, 4]) expect(game.seen[seat]).toEqual(game.seen[1])
  }

  // The same comparison must notice the reveal, which tells every seat everything at once.
  for (const [i, game] of played.entries()) {
    const told = game.reveal.map(({ roster }) => names.map(name => {
      const { role, outcome } = roster.find(entry => entry.name === name) as unknown as { role: string, outcome: string | null }
      return `${role} ${outcome ?? 'playing'}`
    }))
    const truth = games[i]!.map(move => ({ tag: 'tagger playing', caught: 'hider caught', out: 'hider disqualified', safe: 'hider playing' })[move])
    // The last game ends at the reveal, because nobody is left.
    expect(game.reveal.map(({ phase }) => phase)).toEqual(names.map(() => i === 3 ? 'finished' : 'intermission'))
    for (const view of told) expect(view).toEqual(truth)
  }
})
