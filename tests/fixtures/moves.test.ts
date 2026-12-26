import { expect, it } from 'vitest'
import { requestSchemas, responseSchema, settingsSchema } from '../../src/contracts'
import { snapshots, unchangedSync } from './snapshots'

const { settings, lobbyId, leaderSeatId: seatId } = snapshots.active
const until = snapshots.active.deadline
const parses = (change: object) => settingsSchema.safeParse({ ...settings, ...change }).success
const withRule = <T extends { settings: object }>(snapshot: T, rule: object) => ({ ...snapshot, settings: { ...settings, ...rule } })
const reply = (snapshot: { revision: number, deadline: string | null }, moves: object) => responseSchema.safeParse({
  ...unchangedSync, revision: snapshot.revision, deadline: snapshot.deadline, snapshot, moves,
}).success

it.each(['snitch', 'taunt'])('turns %s on with true, or leaves it out', rule => {
  expect(parses({ [rule]: true })).toBe(true)
  expect(parses({ [rule]: false })).toBe(false)
  expect(parses({ [rule]: true, roundSeconds: [300], breakSeconds: [] })).toBe(false)
  expect(rule in settingsSchema.parse(settings)).toBe(false)
})

it('takes a sound with a taunt and with nothing else', () => {
  const parse = (fields: object) => requestSchemas.play_move_v1.safeParse({ input: { requestId: lobbyId, lobbyId, ...fields } }).success
  expect(parse({ move: 'snitch' })).toBe(true)
  expect(parse({ move: 'accept' })).toBe(true)
  expect(parse({ move: 'snitch', sound: 'laugh' })).toBe(false)
  expect(parse({ move: 'taunt' })).toBe(false)
  expect(parse({ move: 'taunt', sound: 'boo' })).toBe(false)
})

it('refuses moves before the reveal, after the game and without the rules', () => {
  for (const rule of [{ snitch: true }, { taunt: true }]) {
    expect(reply(withRule(snapshots.dispersal, rule), {})).toBe(false)
    expect(reply(withRule(snapshots.sealed, rule), {})).toBe(false)
    expect(reply(withRule(snapshots.waiting, rule), {})).toBe(false)
    expect(reply(withRule(snapshots.intermission, rule), {})).toBe(true)
    expect(reply(withRule(snapshots.active, rule), { offer: { seatId, until } })).toBe(true)
  }
  expect(reply(snapshots.active, {})).toBe(false)
  expect(reply(snapshots.finished, {})).toBe(false)
})

it('never mixes both sides, names a snitch or carries coordinates', () => {
  const active = withRule(snapshots.active, { snitch: true, taunt: true })
  const clue = { kind: 'snitch', seatId, sound: null, direction: 'north', aboutM: 80, until }
  expect(reply(active, { clues: [clue] })).toBe(true)
  expect(reply(active, { clues: [{ ...clue, direction: null, aboutM: null }] })).toBe(true)
  expect(reply(active, { clues: [clue], offer: { seatId, until } })).toBe(false)
  expect(reply(active, { clues: [{ ...clue, aboutM: 83 }] })).toBe(false)
  expect(reply(active, { clues: [{ ...clue, lat: 0 }] })).toBe(false)
  expect(reply(active, { clues: [{ ...clue, kind: 'taunt' }] })).toBe(false)
  expect(reply(active, { snitchedOn: { until, seatId } })).toBe(false)
})
