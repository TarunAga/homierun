import { requestSchemas, responseSchema, type Transport, type Snapshot } from '../../src/contracts'
import { snapshots } from './snapshots'

// Replays the reveal boundary for UI tests. No scoring or simulated GPS in the app.
export function fixtureTransport(read: () => Snapshot, nowMs: () => number): Transport {
  return {
    async ensureSession() {},
    async call(name, request) {
      if (name !== 'sync_v1' && name !== 'resume_v1') throw new Error('Unsupported fixture command')
      const sync = name === 'sync_v1' ? requestSchemas.sync_v1.parse(request).input : null
      const input = sync ?? requestSchemas.resume_v1.parse(request).input
      const snapshot = read()
      if ('lobbyId' in input && input.lobbyId && input.lobbyId !== snapshot.lobbyId) {
        return { ok: false, code: 'NOT_MEMBER' }
      }
      if (sync?.fix && (snapshot.phase !== 'active' || sync.roundIndex !== snapshot.roundIndex)) {
        return { ok: false, code: 'PHASE_CHANGED' }
      }
      const unchanged = sync?.knownRevision === snapshot.revision
      return responseSchema.parse({
        ok: true, serverNow: new Date(nowMs()).toISOString(), deadline: snapshot.deadline,
        revision: snapshot.revision, tracking: null, snapshot: unchanged ? null : snapshot,
      })
    },
  }
}

export function revealFixture(nowMs: () => number) {
  return fixtureTransport(() => {
    const now = nowMs()
    if (now < Date.parse(snapshots.dispersal.deadline)) return snapshots.dispersal
    if (now < Date.parse(snapshots.sealed.deadline)) return snapshots.sealed
    if (now < Date.parse(snapshots.intermission.deadline)) return snapshots.intermission
    if (now < Date.parse(snapshots.active.deadline)) return snapshots.active
    throw new RangeError('Reveal fixture ends after round two')
  }, nowMs)
}
