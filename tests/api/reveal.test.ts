import { expect, it } from 'vitest'
import { fakeClock } from '../fixtures/time'
import { revealFixture } from '../fixtures/transport'
import { snapshots } from '../fixtures/snapshots'

it('replays the public v1 contract across the reveal and rejects a previous-round fix', async () => {
  const clock = fakeClock()
  const api = revealFixture(clock.nowMs)
  const { lobbyId } = snapshots.sealed
  const sync = (knownRevision: number | null) => api.call('sync_v1', {
    input: { requestId: crypto.randomUUID(), lobbyId, roundIndex: 1, knownRevision },
  })
  clock.advance(329999)
  expect(await sync(null)).toMatchObject({ snapshot: snapshots.sealed })
  expect(await sync(12)).toMatchObject({ snapshot: null, revision: 12 })
  clock.advance(1)
  expect(await api.call('sync_v1', { input: {
    requestId: crypto.randomUUID(), lobbyId, roundIndex: 1, knownRevision: 12,
    fix: { fixId: crypto.randomUUID(), lat: 0, lng: 0, accuracyM: 4,
      capturedAt: '2026-12-15T10:05:29.999Z' },
  } })).toEqual({ ok: false, code: 'PHASE_CHANGED' })
  expect(await sync(12)).toMatchObject({ snapshot: snapshots.intermission, revision: 13 })
  clock.advance(30000)
  expect(await api.call('resume_v1', { input: { lobbyId, requestId: crypto.randomUUID() } }))
    .toMatchObject({ snapshot: snapshots.active })
})
