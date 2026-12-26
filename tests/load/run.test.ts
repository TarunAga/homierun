import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { snapshots } from '../fixtures/snapshots'
import type { Check } from './budget'
import { conclude, configDiffers, provisionalReasons, unmeasured, type Finish } from './conclusion'
import { attempt, Results } from './files'
import type { Guest } from './guests'
import { leavers, playGame, quietMoment, settings } from './game'
import { GameLedger } from './ledger'
import type { Group, RequestRecord } from './metrics'
import { createWire, Phone, ServerClock, type World } from './phone'
import { describe as summary, modes, readOptions } from './run'
import { createSession, type LoadOptions } from './session'
import { Refusal } from './target'

// Stands in for the browser session. Do not import ./session in this factory: it imports the module
// that is being replaced here, so each would wait for the other for ever.
vi.mock('../../src/transport/session', async original => ({
  ...await original<object>(),
  createSession: ({ guest }: LoadOptions) => async () => guest.token,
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
      stage: 'test', record: request => { records.push(request) }, checked() {}, violation: text => { problems.push(text) },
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
    expect(phone.ledger!.violations).toContain('A reply before the reveal contained a sealed field')
  })

  it('reports overlapping heartbeats', () => {
    const phone = connect(answer({}))
    phone.enter(new AbortController().signal)
    phone.enter(AbortSignal.abort())
    expect(problems).toHaveLength(1)
  })

  it('still knows a phone whose session was renewed during a retry', async () => {
    const phone = connect(answer({ ok: false, code: 'PHASE_CHANGED' }))
    const reply = phone.command('sync_v1', () => sync)
    await Promise.resolve()
    Object.assign(phone.guest, { previousToken: phone.guest.token, token: 'renewed' })
    await expect(reply).resolves.toMatchObject({ code: 'PHASE_CHANGED' })
    Object.assign(phone.guest, { token: 'secret-token' })
  })

  it('keeps tokens out of the records', async () => {
    await connect(answer({ ok: false, code: 'PHASE_CHANGED' })).command('sync_v1', () => sync)
    expect(JSON.stringify(records)).not.toContain('secret-token')
  })
})

it('names a lobby before anything in it can fail', async () => {
  const phone = (index: number) => ({
    index, begin() {}, watch() {}, close() {}, step() {}, fix: () => null,
    command: async (name: string) => name === 'create_lobby_v1'
      ? { ok: true, snapshot: { lobbyId: 'the lobby' } } : { ok: false, code: 'FORBIDDEN' },
  }) as unknown as Phone
  const lobbies: string[] = []
  const phones = [phone(0), phone(1)]
  await expect(playGame({
    world: { random: () => 0, violation() {}, clock: new ServerClock() } as unknown as World, phones, leader: phones[0]!,
    settings: settings(100, 5, 15, 1, 15, [30]), onLobby: id => lobbies.push(id), stopping: () => false,
  })).rejects.toThrow('Could not')
  expect(lobbies).toEqual(['the lobby'])
})

it('always has a hider among those who leave the zone in round one', () => {
  for (const [players, taggers] of [[6, 1], [20, 1], [20, 3]] as const) {
    const phones = Array.from({ length: players }, (_, i) => i)
    const out = leavers(phones, 0, taggers)
    expect(out).not.toContain(0)
    // Even if every tagger is one of them. Two hiders and one to catch must remain when none is.
    expect(new Set(out).size).toBe(taggers + 1)
    expect(players - taggers - out.length).toBeGreaterThan(2)
  }
})

it('holds the lock away from every deadline', () => {
  // The trial: dispersal ends at 17 s, round one at 47 s. The refused start is over at 16.3 s.
  expect(quietMoment(16_300, [17_000, 47_000, 62_000], 5000, 5500)).toBe(22_000)
  expect(quietMoment(23_000, [17_000, 47_000, 62_000], 5000, 5500)).toBe(23_000)
  expect(quietMoment(42_000, [47_000, 52_000, 17_000], 5000, 5500)).toBe(57_000)
})

describe('the session of a simulated phone', () => {
  const hour = 3_600_000
  function open(lifeLeftMs: number, renew = vi.fn(async (guest: Guest) => {
    await Promise.resolve() // The server never answers within the same call.
    guest.token = 'new'
    guest.expiresAt = Date.now() + hour
  })) {
    const guest: Guest = { id: 'g', token: 'old', refreshToken: 'r', expiresAt: Date.now() + lifeLeftMs, lifeMs: hour }
    const options: LoadOptions = { url: 'http://127.0.0.1', publishableKey: 'k', guest, renew }
    return { token: createSession(options), renew }
  }

  it('keeps a fresh token', async () => {
    const { token, renew } = open(hour)
    expect(await token()).toBe('old')
    expect(renew).not.toHaveBeenCalled()
  })
  it('renews once in the background after half its life', async () => {
    const { token, renew } = open(hour / 2 - 1000)
    expect(await token()).toBe('old')
    await token()
    expect(renew).toHaveBeenCalledTimes(1)
    expect(await token()).toBe('new')
  })
  it('renews a refused token once for all waiting requests', async () => {
    const { token, renew } = open(hour)
    expect(await Promise.all([token(false, 'old'), token(false, 'old')])).toEqual(['new', 'new'])
    expect(renew).toHaveBeenCalledTimes(1)
  })
  it('reports a failed renewal as a network failure, which the sync loop tries again', async () => {
    const { token } = open(hour, vi.fn(async () => { throw new Error('down') }))
    await expect(token(false, 'old')).rejects.toMatchObject({ code: 'NETWORK' })
  })
})

describe('what a run may claim', () => {
  const check = (status: Check['status']): Check =>
    ({ stage: 's', measure: 'm', target: 't', observed: 'o', source: 'plan.md', status })
  const finish = (change: Partial<Finish>) =>
    conclude({ mode: 'full', checks: [check('met')], complete: true, problems: 0, reasons: [], ...change })

  it.each<[string, Partial<Finish>, string, number]>([
    ['a clean full run', {}, 'load part of T12 met', 0],
    ['a provisional full run', { reasons: ['busy'] }, 'provisional', 3],
    ['a short run', { mode: 'trial', reasons: ['short'] }, 'provisional', 0],
    ['a missed budget', { checks: [check('met'), check('missed')] }, 'missed', 1],
    ['a missed budget in a provisional run', { checks: [check('missed')], reasons: ['busy'] }, 'missed', 1],
    ['a missing measurement', { checks: [check('not measured')] }, 'incomplete', 3],
    ['an interrupted run', { complete: false }, 'missed', 1],
    ['a problem along the way', { problems: 1 }, 'missed', 1],
  ])('judges %s', (_, change, outcome, code) => {
    expect(finish(change)).toEqual({ outcome, code })
    expect(finish(change).outcome).not.toBe('met')
  })

  it('names every reason why a run is no evidence', () => {
    const quiet = { mode: 'full', busyPercent: 25, changes: '', hidden: [] }
    expect(provisionalReasons(quiet)).toEqual([])
    expect(provisionalReasons({ mode: 'smoke', busyPercent: 26, changes: ' M a', hidden: ['supabase/config.toml'] })).toHaveLength(4)
  })

  it('allows only another project ID and ports in the hidden configuration', () => {
    const config = 'project_id = "a"\n[api]\nport = 1\n[auth]\nenable_anonymous_sign_ins = true\n'
    expect(configDiffers(config, config.replace('"a"', '"b"').replace('port = 1', 'port = 2'))).toBe(false)
    expect(configDiffers(config, config + '[auth.rate_limit]\nanonymous_users = 1000\n')).toBe(true)
  })

  it('says in the summary what stays unmeasured', () => {
    const text = summary({
      provisional: true, reasons: ['The computer was busy.'], outcome: 'provisional', unmeasured, startedAt: 'a', endedAt: 'b',
      command: 'c', seed: 1, commit: 'd', cleanTree: true, skipWorktree: ['supabase/config.toml'], checks: [check('met')], problems: [],
      cleanup: 'e', environment: { target: 'local', node: 'v24', platform: 'p', processors: 1, busyBeforePercent: 1 },
    })
    expect(text.split('\n')[0]).toBe('# Load run · PROVISIONAL, not a T12 result · provisional')
    for (const part of [...unmeasured, 'supabase/config.toml']) expect(text).toContain(part)
  })
})

describe('files of a run', () => {
  const root = pathToFileURL(mkdtempSync(join(tmpdir(), 'homierun-load-')) + '/')
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  it('stay out of the folder that Playwright empties', () => {
    expect(new Results(root).folder.pathname).toMatch(/\/tests\/load\/results\/$/)
  })
  it('remember what to tidy up, for the same project only', () => {
    const files = new Results(root)
    expect(files.recall('a')).toEqual({})
    files.remember({ project: 'a', guests: ['g'] })
    expect(files.recall('a')).toEqual({ project: 'a', guests: ['g'] })
    expect(files.recall('b')).toEqual({})
    expect(readdirSync(files.folder)).toEqual(['leftovers.json'])
    files.forget()
    expect(files.recall('a')).toEqual({})
  })
  it('survive a query that fails after the stage', async () => {
    const problems: string[] = []
    const note = (text: string) => { problems.push(text) }
    expect(await attempt('Health', async () => 1, note)).toBe(1)
    expect(await attempt('Health', async () => { throw new Error('docker is gone') }, note)).toBeNull()
    expect(problems).toEqual(['Health could not be read: docker is gone'])
  })
  it('do not hide a damaged journal', () => {
    const files = new Results(root)
    writeFileSync(new URL('leftovers.json', files.folder), '{"proj')
    expect(() => files.recall('a')).toThrow('not readable')
  })
})
