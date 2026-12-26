import { randomBytes, randomInt, randomUUID } from 'node:crypto'
import { loadEnv } from 'vite'
import { afterEach, expect } from 'vitest'
import { responseSchema, type RpcResponse, type Snapshot } from '../../../src/contracts'
import { deal, describeLobby, moveDeadline, query, roles } from '../../e2e/live/database'
import { seed } from '../../seed'

const env = loadEnv('', process.cwd(), 'VITE_')
export const url = (env.VITE_SUPABASE_URL ?? '').replace(/\/$/, '')
export const key = env.VITE_SUPABASE_PUBLISHABLE_KEY ?? ''
if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(url) || !key) {
  throw new Error('Set a local VITE_SUPABASE_URL and VITE_SUPABASE_PUBLISHABLE_KEY in .env.local. Hosted targets are refused.')
}

// When a test fails, print the seed and what the server knows about its lobbies and those the whole file shares.
const created = new Map<string, string | undefined>()
afterEach(({ task }) => {
  if (task.result?.state !== 'fail') return
  for (const [lobbyId, test] of created) if (!test || test === expect.getState().currentTestName) console.error(`Seed ${seed}. Observed on the server: ${describeLobby(lobbyId)}`)
})

export type Input = Record<string, unknown>
export type Phase = Snapshot['phase']
export type Success = Extract<RpcResponse, { ok: true }>

/** One raw request to the data API. No token means a caller without a session. */
export async function send(path: string, { token, body, method = body === undefined ? 'GET' : 'POST', profile = 'api' }:
  { token?: string | undefined, body?: unknown, method?: string, profile?: string } = {}) {
  const response = await fetch(url + path, {
    method,
    headers: {
      apikey: key, 'Content-Type': 'application/json', 'Accept-Profile': profile, 'Content-Profile': profile,
      ...(token && { Authorization: 'Bearer ' + token }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  return { status: response.status, text, json: text ? JSON.parse(text) : null }
}

/** A real anonymous session that talks to the public interface only. */
export class Guest {
  lobbyId = ''
  private constructor(readonly name: string, readonly token: string) {}

  static async signUp(name: string) {
    const { status, json } = await send('/auth/v1/signup', { body: {} })
    expect(status, 'anonymous signup').toBe(200)
    expect(json.user.is_anonymous).toBe(true)
    return new Guest(name, json.access_token)
  }

  /** Calls one operation and holds its reply against the browser's own schema. */
  async call(name: string, input: Input): Promise<RpcResponse> {
    const { status, json } = await send('/rest/v1/rpc/' + name, { token: this.token, body: { input: { requestId: randomUUID(), ...input } } })
    expect(status, `${this.name}: ${name}`).toBe(200)
    const checked = responseSchema.safeParse(json)
    expect(checked.error?.issues, `${this.name}: ${name} must match the v1 schema`).toBeUndefined()
    // No reply may describe a phase that is already over.
    if (json.ok && json.deadline) expect(Date.parse(json.deadline), `${name}: deadline after serverNow`).toBeGreaterThan(Date.parse(json.serverNow))
    return json
  }

  async ok(name: string, input: Input = {}) {
    const reply = await this.call(name, input)
    if (!reply.ok) throw new Error(`${this.name}: ${name} was refused with ${reply.code}`)
    return reply as Success
  }

  sync(fix?: Fix, roundIndex: number | null = null, knownRevision: number | null = null) {
    return this.call('sync_v1', { lobbyId: this.lobbyId, knownRevision, roundIndex, ...(fix && { fix }) })
  }

  async snapshot() {
    const { snapshot } = await this.ok('sync_v1', { lobbyId: this.lobbyId, knownRevision: null, roundIndex: null })
    return snapshot!
  }
}

export type Fix = ReturnType<typeof fixAt>
/** A synthetic reading this many metres north of the centre of the play area on the equator. */
export function fixAt(metres = 0, { accuracyM = 5, age = 0 } = {}) {
  return { fixId: randomUUID(), lat: metres / 110_574, lng: 0, accuracyM, capturedAt: new Date(Date.now() - age * 1000).toISOString() }
}

/** The shortest legal game: 100 m, 15 m catch distance and 30 s rounds. */
export const settings = {
  center: { lat: 0, lng: 0 }, startRadiusM: 100, shrinkPct: 5, catchM: 15, taggerCount: 1,
  dispersalSeconds: 15, roundSeconds: [30, 30],
}

const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
export function newInvite() {
  return { inviteToken: randomBytes(16).toString('hex'), joinCode: Array.from({ length: 8 }, () => alphabet[randomInt(32)]).join('') }
}

export const guests = (...names: string[]) => Promise.all(names.map(name => Guest.signUp(name)))
export const pause = (seconds: number) => new Promise(resolve => setTimeout(resolve, seconds * 1000))

/** These tests send more in a minute than a phone may. The throttles have their own tests. */
export const freshQuota = () => { query('delete from game.rate_buckets') }

/** Creates a lobby through the public interface. The first guest leads. */
export async function newLobby(players: Guest[], changes: Partial<typeof settings> & Input = {}) {
  const [leader, ...others] = players as [Guest, ...Guest[]]
  const invite = newInvite()
  const { snapshot } = await leader.ok('create_lobby_v1', { name: leader.name, settings: { ...settings, ...changes }, ...invite })
  const { lobbyId } = snapshot!
  created.set(lobbyId, expect.getState().currentTestName)
  await Promise.all(others.map(player => player.ok('join_lobby_v1', { name: player.name, joinCode: invite.joinCode })))
  for (const player of players) player.lobbyId = lobbyId
  return { lobbyId, invite }
}

/** Readies everyone and starts. Without `taggers` the roles stay as the server drew them. */
export async function startMatch(players: Guest[], taggers?: Guest[]) {
  const { lobbyId } = players[0]!
  const { settingsVersion } = await players[0]!.snapshot() as Extract<Snapshot, { phase: 'waiting' }>
  await Promise.all(players.map(player => player.ok('set_ready_v1', { lobbyId, settingsVersion, ready: true, fix: fixAt() })))
  const { revision } = await players[0]!.snapshot()
  const command = { requestId: randomUUID(), lobbyId, settingsVersion, expectedRevision: revision }
  const { snapshot } = await players[0]!.ok('start_match_v1', command)
  if (taggers) deal(lobbyId, taggers.map(player => player.name))
  return { command, snapshot: snapshot!, roles: roles(lobbyId) }
}

/** Jumps past the next deadline. The next request applies it. */
export const passDeadline = (lobbyId: string, seconds = 0.5) => moveDeadline(lobbyId, -seconds)
