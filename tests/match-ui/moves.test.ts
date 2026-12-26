import { describe, expect, it } from 'vitest'
import type { Moves } from '../../src/contracts'
import { clueText, moveNews, moveProblem, movesNow, moveStatus } from '../../src/match/moves'
import { snapshots } from '../fixtures/snapshots'

const { active } = snapshots
const [aster, birch, cedar] = active.roster.map(member => member.seatId) as [string, string, string]
const until = '2026-12-15T10:07:30.000Z'
const later = '2026-12-15T10:08:30.000Z'
const news = (before: Moves | null, after: Moves | null) => moveNews(before, after, active)
const taunt = (shield: 'none' | 'earning' | 'held'): Moves => ({ taunt: { ready: false, shield, shieldAt: null } })
const clue = { seatId: birch, direction: 'northeast', aboutM: 80, until } as const

describe('what still holds', () => {
  it('drops everything whose time is up, or unknown after a hidden spell', () => {
    const moves: Moves = {
      offer: { seatId: aster, until }, safe: { seatId: aster, until: later }, snitchedOn: { until },
      caught: [{ seatId: birch, until }, { seatId: cedar, until: later }], blocked: [{ seatId: birch, until, by: 'shield' }],
      clues: [{ ...clue, kind: 'snitch', sound: null }],
    }
    expect(movesNow(moves, at => at === later ? 9 : null)).toEqual({
      offer: null, safe: { seatId: aster, seconds: 9 }, snitchedOn: false, taunt: null,
      caught: [{ seatId: cedar, seconds: 9 }], blocked: [], clues: [],
    })
    expect(moveStatus(active, movesNow(moves, () => null))).toBeNull()
    expect(movesNow(null, () => 9)).toBeNull()
  })

  it('reads as sentences', () => {
    const lines = moveStatus(active, movesNow({
      caught: [{ seatId: cedar, until }], blocked: [{ seatId: birch, until, by: 'snitch' }],
      clues: [{ ...clue, kind: 'snitch', sound: null }, { ...clue, kind: 'taunt', sound: 'laugh' }],
    }, () => 1))
    expect(lines).toEqual([
      'Birch was given away: northeast, about 80 m away.', 'Birch is taunting you: northeast, about 80 m away.',
      'Cedar is caught and has 1 second to snitch.', 'Birch cannot be caught for 1 second.',
    ])
    expect(clueText(active, { ...clue, kind: 'taunt', direction: null, aboutM: null })).toBe('Birch is taunting you: no good position right now.')
  })
})

describe('news', () => {
  it('says nothing on the first reply, without a change or without the rules', () => {
    const offer: Moves = { offer: { seatId: aster, until } }
    expect(news(null, offer)).toBeNull()
    expect(news(offer, offer)).toBeNull()
    expect(news(offer, null)).toBeNull()
    expect(moveNews({}, offer, snapshots.finished)).toBeNull()
  })

  it('tells a hider about the offer, the head start, a shield and being given away', () => {
    const offer: Moves = { offer: { seatId: aster, until } }
    const safe: Moves = { safe: { seatId: aster, until } }
    expect(news({}, offer)?.text).toContain('Aster caught you')
    expect(news(offer, safe)).toEqual({ text: 'You snitched. Aster cannot catch you for a moment. Get away.', cues: [] })
    expect(news({}, safe)).toEqual({ text: 'Your shield blocked Aster. Get away.', cues: ['shield'] })
    expect(news({}, { snitchedOn: { until } })).toEqual({ text: 'Someone snitched on you. Move.', cues: ['snitched'] })
    expect(news({ snitchedOn: { until } }, { snitchedOn: { until: later } })?.cues).toEqual(['snitched'])
    expect(news(taunt('earning'), taunt('held'))?.text).toBe('Your taunt paid off. You have a Shield.')
    expect(news(taunt('none'), taunt('earning'))).toBeNull()
  })

  it('tells a tagger about a caught hider, the snitch and a taunt, once each', () => {
    const caught: Moves = { caught: [{ seatId: cedar, until }] }
    const snitched: Moves = { blocked: [{ seatId: cedar, until, by: 'snitch' }], clues: [{ ...clue, kind: 'snitch', sound: null }] }
    expect(news({}, caught)).toEqual({ text: 'You caught Cedar. They can still snitch on somebody.', cues: ['caught'] })
    expect(news(caught, snitched)).toEqual({
      text: 'Cedar snitched. Birch was given away: northeast, about 80 m away.', cues: ['caught'] })
    // The tagger may never see the offer when the answer is quick.
    expect(news({}, snitched)?.text).toMatch(/^Cedar snitched/)
    expect(news({}, { blocked: [{ seatId: cedar, until, by: 'shield' }] })).toEqual({ text: 'Cedar was protected by a shield.', cues: ['shield'] })
    const taunted: Moves = { clues: [{ ...clue, kind: 'taunt', sound: 'chicken' }] }
    expect(news({}, taunted)?.cues).toEqual(['chicken'])
    expect(news(taunted, taunted)).toBeNull()
    expect(news(taunted, { clues: [{ ...clue, kind: 'taunt', sound: 'slow', until: later }] })?.cues).toEqual(['slow'])
  })
})

it('explains a refusal in terms of the move', () => {
  expect(moveProblem('taunt', 'NOT_READY')).toContain('GPS')
  expect(moveProblem('snitch', 'NOT_READY')).toContain('nobody left')
  expect(moveProblem('accept', 'PHASE_CHANGED')).toContain('Too late')
  expect(moveProblem('snitch', 'NETWORK')).toContain('Try again')
})
