import type { RpcResponse, Snapshot } from '../../src/contracts/responses'

// Synthetic match starts at 10:00 UTC, with the default schedule in plan.md.
const leader = { seatId: '10000000-0000-4000-8000-000000000001', name: 'Aster' }
const self = { seatId: '10000000-0000-4000-8000-000000000002', name: 'Birch' }
const third = { seatId: '10000000-0000-4000-8000-000000000003', name: 'Cedar' }
const roster = [leader, self, third]
const lobby = {
  lobbyId: '7ebdaeae-60e6-42dc-bb8b-44832c04b309',
  selfSeatId: self.seatId,
  leaderSeatId: leader.seatId,
}
const configured = {
  ...lobby,
  settingsVersion: 1,
  settings: {
    center: { lat: 0, lng: 0 },
    startRadiusM: 200,
    parkOutline: null,
    shrinkPct: 15,
    catchM: 25,
    taggerCount: 1,
    roundSeconds: [300, 240, 180, 120, 60],
    dispersalSeconds: 30,
    breakSeconds: [null, null, null, null],
  },
}
const matchId = '20000000-0000-4000-8000-000000000001'
const circle = (radiusM: number) => ({ radiusM, boundary: null })
const sealed = { ...configured, matchId, roster, currentZone: circle(200), nextZone: circle(170) }
const tagger = { ...leader, role: 'tagger', outcome: null } as const
const caught = { ...third, role: 'hider', outcome: 'caught' } as const
const revealed = {
  ...configured,
  matchId,
  currentZone: circle(170),
  nextZone: circle(144.5),
  roster: [tagger, { ...self, role: 'hider', outcome: null } as const, caught],
  eligible: true,
}

export const snapshots = {
  waiting: {
    ...configured, phase: 'waiting', revision: 10, deadline: null,
    roster: roster.map((member) => ({ ...member, ready: true })),
  },
  dispersal: {
    ...sealed, phase: 'dispersal', revision: 11, deadline: '2026-12-15T10:00:30.000Z',
  },
  sealed: {
    ...sealed, phase: 'active', roundIndex: 1, revision: 12, deadline: '2026-12-15T10:05:30.000Z',
  },
  intermission: {
    ...revealed, phase: 'intermission', revision: 13, deadline: '2026-12-15T10:06:00.000Z',
  },
  active: {
    ...revealed, phase: 'active', roundIndex: 2, revision: 14, deadline: '2026-12-15T10:10:00.000Z',
  },
  finished: {
    ...lobby, matchId, phase: 'finished', revision: 21, deadline: null,
    roster: [tagger, { ...self, role: 'hider', outcome: 'survived' }, caught],
    result: { winner: 'hiders' },
  },
  cancelled: { ...lobby, phase: 'cancelled', revision: 13, deadline: null, roster },
} satisfies Record<string, Snapshot>

export const unchangedSync = {
  ok: true,
  serverNow: '2026-12-15T10:01:03.000Z',
  deadline: '2026-12-15T10:05:30.000Z',
  revision: 12,
  tracking: 'good',
  snapshot: null,
} satisfies RpcResponse

export const leaveReceipt = {
  ok: true,
  serverNow: '2026-12-15T09:59:00.000Z',
  deadline: null,
  revision: null,
  tracking: null,
  snapshot: null,
} satisfies RpcResponse

// Short custom [30, 45] game, including dispersal and one 30-second break.
export const zonePreview = {
  ...leaveReceipt,
  preview: {
    rounds: [
      { zone: circle(200), minBreakSeconds: 30, breakSeconds: 30 },
      { zone: circle(170), minBreakSeconds: 0, breakSeconds: 0 },
    ],
    totalSeconds: 135,
  },
} satisfies RpcResponse
