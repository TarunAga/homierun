import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  fixSchema, nameSchema, parkOutlineSchema, requestSchemas, settingsSchema,
  type RpcName, type RpcRequest,
} from '../../src/contracts/inputs'
import { responseSchema } from '../../src/contracts/responses'
import { snapshots, unchangedSync } from './snapshots'

const { lobbyId, settingsVersion, settings, selfSeatId } = snapshots.waiting
const requestId = 'f317ee76-d511-44e0-9cd8-3bb1bf3d8930'
const member = { requestId, lobbyId }
const versioned = { ...member, settingsVersion }
const invite = { inviteToken: 'ab'.repeat(16), joinCode: 'ABCD2345' }
const fix = {
  fixId: 'aa0f2d03-3c4b-4af5-8d5b-b8eff3a45bc2',
  lat: 0.001, lng: 0.002, accuracyM: 6, capturedAt: '2026-12-15T10:01:02.000Z',
}
const requests = {
  create_lobby_v1: { input: { requestId, name: 'Aster', ...invite, settings } },
  join_lobby_v1: { input: { requestId, name: 'Birch', joinCode: invite.joinCode } },
  resume_v1: { input: { requestId } },
  preview_zones_v1: { input: { requestId, settings } },
  manage_lobby_v1: { input: { ...versioned, action: 'remove_member', targetSeatId: selfSeatId } },
  set_ready_v1: { input: { ...versioned, ready: true, fix } },
  start_match_v1: { input: { ...versioned, expectedRevision: snapshots.waiting.revision } },
  sync_v1: { input: { ...member, knownRevision: 12, roundIndex: 1, fix } },
  stop_tracking_v1: { input: member },
  play_move_v1: { input: { ...member, move: 'taunt', sound: 'laugh' } },
} satisfies { [K in RpcName]: RpcRequest<K> }

it('keeps both documented wire examples in sync with executable fixtures', () => {
  const plan = readFileSync(new URL('../../plan.md', import.meta.url), 'utf8')
  const examples = plan.split('**Canonical wire examples**')[1]?.split('- **Envelope**')[0] ?? ''
  const [request, response] = Array.from(examples.matchAll(/```json\s+([\s\S]+?)```/g),
    match => JSON.parse(match[1] ?? '') as unknown)
  expect(requestSchemas.sync_v1.parse(request)).toStrictEqual(requests.sync_v1)
  expect(responseSchema.parse(response)).toStrictEqual(unchangedSync)
})

describe('RPC boundaries', () => {
  for (const [name, schema] of Object.entries(requestSchemas)) {
    it(`${name} rejects caller-supplied authority and unexpected fields`, () => {
      const request = requests[name as RpcName]
      expect(schema.parse(request)).toStrictEqual(request)
      expect(schema.safeParse({ ...request, actor: selfSeatId }).success).toBe(false)
      for (const key of ['actor', 'role', 'outcome', 'serverNow']) {
        expect(schema.safeParse({ input: { ...request.input, [key]: null } }).success).toBe(false)
      }
    })
  }

  it('requires exactly one valid invite credential to join', () => {
    const join = (fields: object) => requestSchemas.join_lobby_v1.safeParse({
      input: { requestId, name: 'Birch', ...fields },
    }).success
    expect(join({ inviteToken: invite.inviteToken })).toBe(true)
    expect(join(invite)).toBe(false)
    expect(join({})).toBe(false)
    expect(join({ joinCode: 'ABCD01IO' })).toBe(false)
    expect(join({ inviteToken: 'ab'.repeat(15) })).toBe(false)
  })

  it('admits only action-specific fields', () => {
    const manage = (fields: object) => requestSchemas.manage_lobby_v1.safeParse({
      input: { ...versioned, ...fields },
    }).success
    expect(manage({ action: 'rotate_invite', ...invite })).toBe(true)
    expect(manage({ action: 'transfer_leader' })).toBe(false)
    expect(manage({ action: 'leave', targetSeatId: selfSeatId })).toBe(false)
    expect(manage({ action: 'cancel', settings })).toBe(false)
  })

  it('requires a fix for readiness, permits preflight refresh and full resync', () => {
    const ready = requestSchemas.set_ready_v1
    expect(ready.safeParse({ input: { ...versioned, ready: true } }).success).toBe(false)
    expect(ready.safeParse({ input: { ...versioned, ready: false, fix } }).success).toBe(false)
    const input = { ...member, knownRevision: null, roundIndex: null }
    expect(requestSchemas.sync_v1.safeParse({ input }).success).toBe(true)
    expect(requestSchemas.sync_v1.safeParse({ input: { ...input, fix } }).success).toBe(true)
  })

  it('counts visible graphemes after normalization and rejects invisible names', () => {
    expect(nameSchema.parse('  Jose\u0301  ')).toBe('José')
    expect(nameSchema.safeParse('🏃'.repeat(24)).success).toBe(true)
    for (const name of [' ', '\u200B', 'A\n', 'x'.repeat(25)]) {
      expect(nameSchema.safeParse(name).success).toBe(false)
    }
  })

  it.each([
    { lat: 91 }, { lng: -181 }, { lng: Infinity }, { accuracyM: 0 }, { actor: selfSeatId },
    { capturedAt: '2026-12-15T10:01:02Z' }, { capturedAt: '2026-12-15T10:01:02.000+01:00' },
  ])('rejects malformed GPS input %o', fields => {
    expect(fixSchema.safeParse({ ...fix, ...fields }).success).toBe(false)
  })
})

describe('settings', () => {
  it('supports a 3 km park with automatic timing defaults', () => {
    const parsed = settingsSchema.parse({
      center: { lat: 0, lng: 0 }, startRadiusM: 3000,
      shrinkPct: 15, catchM: 100, taggerCount: 19, roundSeconds: [900, 900, 900, 900],
    })
    expect(parsed).toMatchObject({ parkOutline: null, dispersalSeconds: 30 })
  })

  it.each([
    { startRadiusM: 3001 }, { startRadiusM: 200.0001 }, { taggerCount: 0 }, { taggerCount: 20 },
    { roundSeconds: [900, 900, 900, 900, 30] }, { roundSeconds: [30, 30, 30, 30, 29] },
    { catchM: 53 }, { shrinkPct: 30 }, { breakSeconds: [30] }, { breakSeconds: [30, 25, 22, 19] },
    { center: { lat: 0, lng: 0, role: 'tagger' } },
  ])('rejects invalid settings %o', fields => {
    expect(settingsSchema.safeParse({ ...settings, ...fields }).success).toBe(false)
  })

  it('requires a single closed GeoJSON ring in longitude-first order', () => {
    const ring = [[120, 0], [120, 1], [121, 1], [120, 0]]
    const valid = (coordinates: number[][][]) =>
      parkOutlineSchema.safeParse({ type: 'Polygon', coordinates }).success
    expect(valid([ring])).toBe(true)
    expect(valid([ring, ring])).toBe(false)
    expect(valid([ring.map(point => [...point].reverse())])).toBe(false)
    expect(valid([[...ring, [121, 0]]])).toBe(false)
    expect(valid([[...ring, [120, 0]]])).toBe(false)
  })
})
