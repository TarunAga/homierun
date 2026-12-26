import { expect, it } from 'vitest'
import { responseSchema, settingsSchema } from '../../src/contracts'
import { snapshots, unchangedSync } from './snapshots'

const { settings } = snapshots.sealed
const mysteryBoxes = [{ lat: 0, lng: 0.0005 }]
const parses = (change: object) => settingsSchema.safeParse({ ...settings, ...change }).success
const boxed = <T extends { settings: object }>(snapshot: T) => ({ ...snapshot, settings: { ...settings, mysteryBoxes } })
const reply = (snapshot: { revision: number, deadline: string | null }, boxes: object) => responseSchema.safeParse({
  ...unchangedSync, revision: snapshot.revision, deadline: snapshot.deadline, snapshot, boxes,
}).success

const held = { own: { state: 'held' } }
const shield = { own: { state: 'open', power: 'shield', usedOn: null, safeUntil: null } }

it('takes 1 to 10 boxes in a game of two rounds or more', () => {
  expect(parses({ mysteryBoxes })).toBe(true)
  expect(parses({ mysteryBoxes: Array(10).fill(mysteryBoxes[0]) })).toBe(true)
  expect(parses({ mysteryBoxes: Array(11).fill(mysteryBoxes[0]) })).toBe(false)
  expect(parses({ mysteryBoxes: [] })).toBe(false)
  expect(parses({ mysteryBoxes: [{ ...mysteryBoxes[0], power: 'sonar' }] })).toBe(false)
  expect(parses({ mysteryBoxes, roundSeconds: [300], breakSeconds: [] })).toBe(false)
  expect('mysteryBoxes' in settingsSchema.parse(settings)).toBe(false)
})

it('refuses an open box or a blocked catch before the reveal', () => {
  const sealed = boxed(snapshots.sealed)
  const blockedBy = [{ seatId: sealed.selfSeatId, safeUntil: sealed.deadline }]
  expect(reply(sealed, held)).toBe(true)
  expect(reply(sealed, shield)).toBe(false)
  expect(reply(sealed, { ...held, blockedBy: undefined, power: 'shield' })).toBe(false)
  expect(reply(sealed, { own: { state: 'none' }, blockedBy })).toBe(false)
  expect(reply(boxed(snapshots.active), shield)).toBe(true)
  expect(reply(boxed(snapshots.active), { own: { state: 'none' }, blockedBy })).toBe(true)
  expect(reply(boxed(snapshots.active), { own: { state: 'none' }, blockedBy: [] })).toBe(false)
  expect(reply(boxed(snapshots.active), held)).toBe(false)
})

it('allows boxes only while playing a game that has them', () => {
  expect(reply(snapshots.sealed, held)).toBe(false)
  expect(reply(boxed(snapshots.waiting), held)).toBe(false)
  expect(reply(snapshots.finished, held)).toBe(false)
  expect(responseSchema.safeParse({ ...unchangedSync, boxes: held }).success).toBe(true)
})
