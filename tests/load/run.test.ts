import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { snapshots } from '../fixtures/snapshots'
import type { Guest } from './guests'
import { GameLedger } from './ledger'
import type { Group, RequestRecord } from './metrics'
import { createWire, Phone, ServerClock, type World } from './phone'
import { describe as summary, modes, readOptions } from './run'
import { Refusal } from './target'

// The runner swaps the browser session in the same way.
vi.mock('../../src/transport/session', async original => ({
  ...await original<object>(), createSession: (await import('./session')).createSession,
}))

describe('options', () => {
  it('reads a complete command', () => {
    expect(readOptions(['full', '--lobbies', '8', '--seed', '7']))
      .toEqual({ mode: 'full', target: 'local', lobbies: 8, seed: 7 })
  })
  it.each([[], ['soak'], ['toString'], ['smoke', 'full'], ['smoke', '--force'], ['smoke', '--seed', 'x'],
    ['full', '--lobbies', '0'], ['full', '--lobbies', '21'], ['full', '--lobbies']])('refuses %j', (...args) => {
    expect(() => readOptions(args)).toThrow(Refusal)
  })
  it('keeps the full run at one lobby and then at least 30 minutes', () => {
    const [one, many] = modes.full!(5)
    expect(one).toMatchObject({ lobbies: 1, players: 20 })
    expect(many).toMatchObject({ lobbies: 5, players: 20, minMinutes: 30 })
  })
})

describe('a simulated phone', () => {
  const guest = { id: 'g', token: 'secret-token', refreshToken: 'r', expiresAt: Date.now() + 3_600_000, lifeMs: 3_600_000 } as Guest
  const lobbyId = snapshots.sealed.lobbyId
  const answer = (body: object, status = 200) => async () => new Response(JSON.stringify(body), { status })
  const sync = { lobbyId, knownRevision: null, roundIndex: null }
  let records: RequestRecord[]
  let problems: string[]
  let world: World

  function connect(send: typeof fetch, group: Group = 'game') {
    const phone = new Phone(0, guest, world, group)
    phone.ledger = new GameLedger()
    vi.stubGlobal('fetch', createWire(world, () => [phone], send))
    return phone
  }

  beforeEach(() => {
    records = []
    problems = []
    world = {
      target: { kind: 'local', origin: 'http://127.0.0.1:60421', key: 'k' }, clock: new ServerClock(), random: () => 0,
      stage: 'test', record: request => { records.push(request) }, checked() {}, problem: text => { problems.push(text) },
      renew: async () => {},
    }
  })
  afterEach(() => vi.unstubAllGlobals())

  it('counts a lost connection as cut and carries on when it is back', async () => {
    const phone = connect(answer({ ok: false, code: 'PHASE_CHANGED' }))
    phone.goOffline()
    const reply = phone.command('sync_v1', () => sync)
    await vi.waitFor(() => expect(records).toHaveLength(1))
    phone.goOnline()
    await expect(reply).resolves.toMatchObject({ code: 'PHASE_CHANGED' })
    expect(records.map(({ result }) => result)).toEqual(['cut', 'refused'])
  })

  it('counts every failed answer, also when a retry succeeds', async () => {
    let calls = 0
    const phone = connect(async () => ++calls === 1 ? new Response('', { status: 503 })
      : answer({ ok: false, code: 'PHASE_CHANGED' })())
    await phone.command('sync_v1', () => sync)
    expect(records.map(({ result, code }) => `${result} ${code}`)).toEqual(['failed 503', 'refused PHASE_CHANGED'])
  })

  it('accepts a throttle only where it is provoked', async () => {
    const throttle = answer({ ok: false, code: 'RATE_LIMITED', retryAfterMs: 1 })
    await connect(throttle).command('sync_v1', () => sync)
    await connect(throttle, 'pressure').command('sync_v1', () => sync)
    expect(records.map(({ result }) => result)).toEqual(['failed', 'refused'])
  })

  it('notices a leak in a reply', async () => {
    const leaked = { ...snapshots.sealed, roster: snapshots.sealed.roster.map(seat => ({ ...seat, role: 'hider' })) }
    const phone = connect(answer({ ok: true, serverNow: '2026-12-15T10:01:00.000Z', deadline: leaked.deadline,
      revision: 12, tracking: 'good', snapshot: leaked }))
    await phone.command('sync_v1', () => sync, 1).catch(() => {})
    expect(phone.ledger!.violations).toEqual(['A reply did not match the schema'])
  })

  it('reports overlapping heartbeats', () => {
    const phone = connect(answer({}))
    phone.enter(new AbortController().signal)
    phone.enter(AbortSignal.abort())
    expect(problems).toHaveLength(1)
  })

  it('keeps tokens out of the records', async () => {
    await connect(answer({ ok: false, code: 'PHASE_CHANGED' })).command('sync_v1', () => sync)
    expect(JSON.stringify(records)).not.toContain('secret-token')
  })
})

it('labels a short run as provisional', () => {
  const text = summary({
    evidence: 'PROVISIONAL.', provisional: true, verdict: 'met', startedAt: 'a', endedAt: 'b', command: 'c', seed: 1, commit: 'd',
    cleanTree: true, checks: [], problems: [], cleanup: 'e',
    environment: { target: 'local', node: 'v24', platform: 'p', processors: 1, busyBeforePercent: 1 },
  })
  expect(text.split('\n')[0]).toContain('PROVISIONAL')
})
