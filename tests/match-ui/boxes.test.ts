import { describe, expect, it } from 'vitest'
import type { Boxes, Snapshot } from '../../src/contracts'
import { boxesLeft, boxNews, boxStatus, nearestBoxM } from '../../src/match/boxes'
import type { LiveSnapshot } from '../../src/match/view'
import { snapshots } from '../fixtures/snapshots'

const mysteryBoxes = [{ lat: 0.001, lng: 0 }, { lat: 0, lng: -0.0005 }]
const withBoxes = (snapshot: LiveSnapshot): LiveSnapshot =>
  ({ ...snapshot, settings: { ...snapshot.settings, mysteryBoxes } })
const sealed = withBoxes(snapshots.sealed)
const active = withBoxes(snapshots.active)
const other = snapshots.active.leaderSeatId
const none: Boxes = { own: { state: 'none' } }
const held: Boxes = { own: { state: 'held' } }
const shield: Boxes = { own: { state: 'open', power: 'shield', usedOn: null, safeUntil: null } }
const safeUntil = '2026-12-15T10:07:30.000Z'
const spent: Boxes = { own: { state: 'open', power: 'shield', usedOn: other, safeUntil } }
const blocked: Boxes = { ...none, blockedBy: { seatId: other, safeUntil } }
const danger = (near: boolean): Boxes => ({ own: { state: 'open', power: 'danger', near } })
const sonar = (pulse: number | null, withinM: 50 | 100 | 200 | null): Boxes =>
  ({ own: { state: 'open', power: 'sonar', pulse, withinM } })

const status = (snapshot: LiveSnapshot, boxes: Boxes | null, rest = {}) =>
  boxStatus({ snapshot, boxes, position: null, safeSeconds: null, tracked: true, ...rest })

describe('box status', () => {
  it('says nothing in a game without boxes, or after the reveal without a box', () => {
    expect(status(snapshots.sealed, null)).toBeNull()
    expect(status(active, none)).toBeNull()
  })

  it('leads to the nearest box until one is held or the round is over', () => {
    expect(nearestBoxM(mysteryBoxes, { lat: 0, lng: 0 })).toBe(56)
    expect(status(sealed, none, { position: { lat: 0, lng: 0 } })?.text).toContain('nearest is 56 m')
    expect(status(sealed, none)?.text).not.toContain('nearest')
    expect(boxesLeft(sealed, none)).toEqual(mysteryBoxes)
    expect(boxesLeft(sealed, held)).toBeUndefined()
    expect(boxesLeft(active, none)).toBeUndefined()
  })

  it('counts the safe time down for both sides of a blocked catch', () => {
    expect(status(active, spent, { safeSeconds: 12 })).toMatchObject({ urgent: true, text: expect.stringContaining('12 seconds') })
    expect(status(active, spent)).toMatchObject({ urgent: false, text: 'Used up.' })
    expect(status(active, blocked, { safeSeconds: 1 })).toMatchObject({ urgent: true, text: expect.stringMatching(/Aster.* 1 second\./) })
    expect(status(active, blocked)).toBeNull()
  })

  it('does not call a player safe when it has no reading', () => {
    expect(status(active, danger(true))).toMatchObject({ title: 'A tagger is near', urgent: true })
    expect(status(active, danger(false))?.text).toBe('Quiet right now.')
    expect(status(active, danger(false), { tracked: false })?.text).toContain('needs a good GPS reading')
  })

  it('gives the last sonar answer', () => {
    expect(status(active, sonar(null, null))?.text).toContain('Every minute')
    expect(status(active, sonar(40, 100))?.text).toContain('within 100 m')
    expect(status(active, sonar(40, null))?.text).toContain('No hider found within 200 m')
  })
})

describe('box news', () => {
  const news = (before: Boxes | null, after: Boxes, snapshot: Snapshot = active) => boxNews(before, after, snapshot)

  it('is silent on the first reply, without a change and outside play', () => {
    expect(news(null, held)).toBeNull()
    expect(news(held, held)).toBeNull()
    expect(news(spent, spent)).toBeNull()
    expect(news(blocked, blocked)).toBeNull()
    expect(news(none, held, snapshots.finished)).toBeNull()
  })

  it('has a cue for each event, and leaves the reveal to its own', () => {
    expect(news(none, held, sealed)).toMatchObject({ cue: 'box' })
    expect(news(held, shield)).toMatchObject({ cue: null, text: expect.stringContaining('Shield') })
    expect(news(shield, spent)).toMatchObject({ cue: 'shield', text: expect.stringContaining('Aster') })
    expect(news(none, blocked)).toMatchObject({ cue: 'shield' })
    expect(news(sonar(40, 50), sonar(41, 50))).toMatchObject({ cue: 'sonar', text: expect.stringContaining('50 m') })
  })

  it('repeats the danger cue but not its text while the tagger stays near', () => {
    expect(news(danger(false), danger(true))).toEqual({ text: 'A tagger is near.', cue: 'danger' })
    expect(news(danger(true), danger(true))).toEqual({ text: '', cue: 'danger' })
    expect(news(danger(true), danger(false))).toBeNull()
  })
})
