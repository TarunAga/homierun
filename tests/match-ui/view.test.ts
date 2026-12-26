import { describe, expect, it } from 'vitest'
import { snapshotSchema, type Snapshot } from '../../src/contracts'
import {
  announcement, edgeDistanceText, edgeInfo, formatSeconds, isEligible, isSealed, phaseKey, phaseTitle,
  resultText, roundNumber, secondsLeft, viewKind, type LiveSnapshot,
} from '../../src/match/view'
import { snapshots } from '../fixtures/snapshots'

describe('countdown', () => {
  const deadline = snapshots.sealed.deadline
  const at = (ms: number) => secondsLeft(deadline, Date.parse(deadline) - ms)

  it('rounds up and reports null at and after zero so the screen shows Syncing', () => {
    expect(at(300_000)).toBe(300)
    expect(at(1)).toBe(1)
    expect(at(0)).toBeNull()
    expect(at(-5_000)).toBeNull()
    expect(secondsLeft(null, 0)).toBeNull()
    expect(formatSeconds(65)).toBe('01:05')
  })
})

describe('phase view selection', () => {
  it('follows the server phase', () => {
    expect(viewKind(null)).toBe('loading')
    expect(viewKind(snapshots.waiting)).toBe('waiting')
    expect(viewKind(snapshots.dispersal)).toBe('dispersal')
    expect(viewKind(snapshots.sealed)).toBe('active')
    expect(viewKind(snapshots.intermission)).toBe('reveal')
    expect(viewKind(snapshots.active)).toBe('active')
    expect(viewKind(snapshots.finished)).toBe('finished')
    expect(viewKind(snapshots.cancelled)).toBe('cancelled')
    expect(viewKind({ ...snapshots.active, eligible: false })).toBe('spectator')
  })

  it('tells a later break from the reveal using the public zone', () => {
    const later = snapshotSchema.parse({
      ...snapshots.intermission,
      currentZone: { radiusM: 144.5, boundary: null }, nextZone: { radiusM: 122.825, boundary: null },
    }) as LiveSnapshot
    expect(roundNumber(later)).toBe(3)
    expect(viewKind(later)).toBe('intermission')
    expect(phaseTitle(later)).toBe('Break · zone shrinking')
    expect(phaseKey(later)).not.toBe(phaseKey(snapshots.intermission))
  })

  it('ignores any role or outcome information while the match is sealed', () => {
    for (const sealed of [snapshots.dispersal, snapshots.sealed]) {
      // A contract violation the client must still not react to.
      const leaked = {
        ...sealed, eligible: false,
        roster: sealed.roster.map(member => ({ ...member, role: 'tagger', outcome: 'caught' })),
      } as unknown as Snapshot
      expect(isSealed(leaked)).toBe(true)
      expect(isEligible(leaked as LiveSnapshot)).toBe(true)
      expect(viewKind(leaked)).toBe(viewKind(sealed))
      expect(phaseKey(leaked)).toBe(phaseKey(sealed))
      expect(announcement(leaked)).toBe(announcement(sealed))
    }
  })
})

describe('boundary guidance', () => {
  const frame = (metersNorth: number, accuracyM = 5) => ({
    center: { lat: 0, lng: 0 }, current: { radiusM: 200, boundary: null }, next: null,
    position: { lat: metersNorth / 111_195, lng: 0, accuracyM },
  })

  it('separates clear, near, uncertain and outside', () => {
    expect(edgeInfo(frame(100))).toEqual({ state: 'clear', distanceM: 100 })
    expect(edgeInfo(frame(190)).state).toBe('near')
    expect(edgeInfo(frame(202)).state).toBe('uncertain')
    expect(edgeInfo(frame(230))).toEqual({ state: 'outside', distanceM: 30 })
    expect(edgeDistanceText(edgeInfo(frame(230)))).toBe('30 m outside')
    expect(edgeInfo({ ...frame(0), position: null })).toEqual({ state: 'unknown', distanceM: null })
  })
})

it('words every result, including incomplete ones', () => {
  expect(resultText({ winner: 'hiders' }).title).toBe('Hiders win')
  expect(resultText({ winner: 'taggers' }).title).toBe('Taggers win')
  expect(resultText({ winner: 'incomplete', reason: 'TAGGER_COVERAGE' }).detail).toMatch(/Tagger GPS/)
  expect(resultText({ winner: 'incomplete', reason: 'HIDER_COVERAGE' }).detail).toMatch(/remaining hider/)
})
