import { describe, expect, it } from 'vitest'
import { snapshots } from '../fixtures/snapshots'
import { GameLedger } from './ledger'

const at = (time: string) => Date.parse(`2026-12-15T${time}Z`)
type AnySnapshot = { revision: number; deadline: string | null }

/** Sends one reply to a phone 40 ms after the server made it. */
function send(ledger: GameLedger, phone: number, time: string, snapshot: AnySnapshot, extra: object = {}, delay = 40) {
  const reply = { ok: true, serverNow: new Date(at(time)).toISOString(), deadline: snapshot.deadline,
    revision: snapshot.revision, tracking: null, snapshot, ...extra }
  return ledger.observe({ phone, text: JSON.stringify(reply), sentAt: at(time) - 10, receivedAt: at(time) + delay })
}

function play(ledger = new GameLedger()) {
  for (const phone of [1, 2, 3]) {
    send(ledger, phone, `09:59:5${phone}.000`, snapshots.waiting)
    send(ledger, phone, `10:00:0${phone}.000`, snapshots.dispersal)
    send(ledger, phone, `10:00:30.${phone}00`, snapshots.sealed)
    send(ledger, phone, '10:01:00.000', snapshots.sealed, { snapshot: null, tracking: 'good' })
    send(ledger, phone, `10:05:30.${phone}00`, snapshots.intermission)
    send(ledger, phone, '10:06:00.000', snapshots.active)
  }
  return ledger
}

describe('a correct game', () => {
  it('has no violations and measures each change from its cause', () => {
    const ledger = play()
    const delays = ledger.finish()
    expect(ledger.violations).toEqual([])
    // The deadline, not the first request after it, starts the clock for a reveal.
    expect(delays.filter(({ kind }) => kind === 'reveal').map(({ ms }) => ms)).toEqual([140, 240, 340])
    // The leader's own start is not news to the leader.
    expect(delays.filter(({ kind }) => kind === 'phase').map(({ ms }) => ms).sort((a, b) => a - b))
      .toEqual([40, 40, 40, 140, 240, 340, 1040, 2040])
  })

  it('leaves out phones that were away', () => {
    const ledger = new GameLedger()
    send(ledger, 1, '10:00:30.000', snapshots.sealed)
    send(ledger, 2, '10:00:31.000', snapshots.sealed)
    ledger.leave(2, at('10:05:20.000'))
    send(ledger, 1, '10:05:30.100', snapshots.intermission)
    ledger.back(2, at('10:05:50.000'))
    send(ledger, 2, '10:05:50.000', snapshots.intermission)
    expect(ledger.finish().filter(({ kind }) => kind === 'reveal')).toEqual([{ kind: 'reveal', ms: 140 }])
  })

  it('accepts an older state that arrives late', () => {
    const ledger = play()
    const text = JSON.stringify({ ok: true, serverNow: '2026-12-15T10:05:29.900Z', deadline: snapshots.sealed.deadline,
      revision: 12, tracking: 'good', snapshot: snapshots.sealed })
    ledger.observe({ phone: 1, text, sentAt: at('10:05:29.800'), receivedAt: at('10:05:30.300') })
    ledger.finish()
    expect(ledger.violations).toEqual([])
  })

  it('returns refusals without judging them', () => {
    const ledger = new GameLedger()
    expect(ledger.observe({ phone: 1, text: '{"ok":false,"code":"PHASE_CHANGED"}', sentAt: 0, receivedAt: 1 }))
      .toEqual({ ok: false, code: 'PHASE_CHANGED' })
    expect(ledger.violations).toEqual([])
  })
})

describe('faults', () => {
  const leak = (change: object) => ({ ...snapshots.sealed, ...change })
  const cases: [string, string, (ledger: GameLedger) => void][] = [
    ['a role before the reveal', 'schema', ledger => send(ledger, 1, '10:01:00.000',
      leak({ roster: snapshots.sealed.roster.map(seat => ({ ...seat, role: 'hider' })) }))],
    ['a sealed word where the schema allows text', 'sealed field', ledger =>
      send(ledger, 1, '10:01:00.000', leak({ roster: snapshots.sealed.roster.map((seat, i) =>
        i ? seat : { ...seat, name: 'caught' }) }))],
    ['tracking that stops for an eliminated player', 'Tracking feedback', ledger => {
      send(ledger, 1, '10:01:00.000', snapshots.sealed, { tracking: 'good' })
      send(ledger, 1, '10:01:03.000', snapshots.sealed, { snapshot: null })
    }],
    ['a new revision in round one', 'during round one', ledger => {
      send(ledger, 1, '10:01:00.000', snapshots.sealed)
      send(ledger, 1, '10:01:03.000', leak({ revision: 13 }) as never)
    }],
    ['a phase served after its deadline', 'deadline had passed', ledger =>
      send(ledger, 1, '10:05:30.000', snapshots.sealed)],
    ['a deadline that moves', 'schedule', ledger => {
      send(ledger, 1, '10:00:01.000', snapshots.dispersal)
      send(ledger, 1, '10:01:00.000', leak({ deadline: '2026-12-15T10:05:31.000Z' }) as never)
    }],
    ['two states under one revision', 'two different states', ledger => {
      send(ledger, 1, '10:06:01.000', snapshots.active)
      send(ledger, 2, '10:06:02.000', { ...snapshots.active, roster: snapshots.active.roster.map(seat =>
        seat.role === 'hider' ? { ...seat, outcome: 'caught' } : seat) } as never)
    }],
    ['a revision without a change', 'without a visible change', ledger => {
      send(ledger, 1, '10:06:01.000', snapshots.active)
      send(ledger, 1, '10:06:02.000', { ...snapshots.active, revision: 15 })
    }],
    ['a skipped revision', 'skipped', ledger => {
      send(ledger, 1, '10:00:01.000', snapshots.dispersal)
      send(ledger, 1, '10:05:31.000', snapshots.intermission)
    }],
    ['a second outcome', 'final outcome changed', ledger => {
      play(ledger)
      send(ledger, 1, '10:06:02.000', { ...snapshots.active, revision: 15, roster: snapshots.active.roster.map(seat =>
        seat.outcome === 'caught' ? { ...seat, outcome: 'disqualified' } : seat) } as never)
    }],
    ['another role', 'role changed', ledger => {
      play(ledger)
      send(ledger, 1, '10:06:02.000', { ...snapshots.active, revision: 15, roster: snapshots.active.roster.map(seat =>
        ({ seatId: seat.seatId, name: seat.name, role: 'hider', outcome: null })) } as never)
    }],
    ['a state that goes back', 'older revision', ledger => {
      send(ledger, 1, '10:06:01.000', snapshots.active)
      send(ledger, 1, '10:06:02.000', snapshots.intermission as never, { deadline: snapshots.intermission.deadline })
    }],
    ['a page instead of JSON', 'not JSON', ledger =>
      void ledger.observe({ phone: 1, text: '<html>', sentAt: 0, receivedAt: 1 })],
  ]
  it.each(cases)('reports %s', (_, expected, act) => {
    const ledger = new GameLedger()
    act(ledger)
    ledger.finish()
    expect(ledger.violations.join('\n')).toContain(expected)
  })
})
