import { describe, expect, it } from 'vitest'
import { responseSchema, snapshotSchema } from '../../src/contracts/responses'
import { leaveReceipt, snapshots, unchangedSync, zonePreview } from './snapshots'

const { sealed, active, finished } = snapshots

describe('v1 public projections', () => {
  it.each(Object.entries(snapshots))('accepts the %s fixture intact', (_, snapshot) => {
    expect(snapshotSchema.parse(snapshot)).toEqual(snapshot)
  })

  it('accepts sealed and revealed fixtures only for their respective round indices', () => {
    const before = { ...unchangedSync, serverNow: '2026-12-15T10:05:29.999Z', snapshot: sealed }
    const after = {
      ...before,
      serverNow: sealed.deadline,
      deadline: snapshots.intermission.deadline,
      revision: snapshots.intermission.revision,
      snapshot: snapshots.intermission,
    }
    expect(responseSchema.parse(before)).toEqual(before)
    expect(responseSchema.parse(after)).toEqual(after)
    expect(snapshotSchema.safeParse({ ...active, roundIndex: 1 }).success).toBe(false)
    expect(snapshotSchema.safeParse({ ...sealed, roundIndex: 2 }).success).toBe(false)
  })

  it('rejects secrets at the envelope, snapshot, zone and roster levels', () => {
    const full = { ...unchangedSync, snapshot: sealed }
    expect(responseSchema.safeParse({ ...full, role: 'tagger' }).success).toBe(false)
    expect(responseSchema.safeParse({ ...full, tracking: 'eliminated' }).success).toBe(false)
    for (const leak of [
      { assignments: [] }, { outcomeCount: 0 }, { eligible: false },
      { currentZone: { ...sealed.currentZone, fix: { lat: 0, lng: 0 } } },
    ]) {
      const snapshot = { ...sealed, ...leak }
      expect(responseSchema.safeParse({ ...full, snapshot }).success).toBe(false)
    }
    for (const leak of [{ role: null }, { outcome: 'caught' }, { ready: true }, { guestId: sealed.selfSeatId }]) {
      const roster = sealed.roster.map((seat, i) => i === 0 ? { ...seat, ...leak } : seat)
      const snapshot = { ...sealed, roster }
      expect(responseSchema.safeParse({ ...full, snapshot }).success).toBe(false)
    }
  })

  it('accepts a final round without a next zone and requires incomplete results to give a reason', () => {
    const single = {
      ...sealed,
      settings: { ...sealed.settings, roundSeconds: [300], breakSeconds: [] },
      nextZone: null,
    }
    expect(snapshotSchema.parse(single)).toEqual(single)
    expect(snapshotSchema.safeParse({ ...single, nextZone: sealed.nextZone }).success).toBe(false)
    const incomplete = {
      ...finished,
      revision: single.revision + 1,
      result: { winner: 'incomplete', reason: 'TAGGER_COVERAGE' },
    }
    expect(snapshotSchema.parse(incomplete)).toEqual(incomplete)
    expect(snapshotSchema.safeParse({ ...incomplete, result: { winner: 'incomplete' } }).success)
      .toBe(false)
  })

  it('drops geometry at termination and never awards a cancelled game', () => {
    for (const terminal of [finished, snapshots.cancelled]) {
      expect(snapshotSchema.safeParse({ ...terminal, settings: sealed.settings }).success).toBe(false)
    }
    expect(snapshotSchema.safeParse({ ...snapshots.cancelled, result: finished.result }).success)
      .toBe(false)
    expect(snapshotSchema.safeParse({ ...snapshots.cancelled, roster: active.roster }).success)
      .toBe(false)
  })
})

describe('v1 RPC envelopes', () => {
  it('accepts unchanged sync, leave, preview and retry responses', () => {
    const retry = { ok: false, code: 'RATE_LIMITED', retryAfterMs: 2000 }
    for (const reply of [unchangedSync, leaveReceipt, zonePreview, retry]) {
      expect(responseSchema.parse(reply)).toEqual(reply)
    }
  })

  it('rejects stale envelopes and errors with extra context', () => {
    for (const reply of [
      { ...unchangedSync, snapshot: sealed, revision: 11 },
      { ...unchangedSync, snapshot: sealed, deadline: null },
      { ...leaveReceipt, snapshot: sealed },
      { ok: false, code: 'INVITE_UNAVAILABLE', inviteToken: 'synthetic' },
      { ok: false, code: 'HIDDEN_ELIMINATION' },
    ]) expect(responseSchema.safeParse(reply).success).toBe(false)
  })
})
