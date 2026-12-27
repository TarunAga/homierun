import { describe, expect, it } from 'vitest'
import { responseSchema } from '../../src/contracts'
import { createCommandRunner } from '../../src/lobby/commands'
import { createLobby, joinLobby, screenPath } from '../../src/lobby/entry'
import { createInviteStore } from '../../src/lobby/invite'
import { errorText, failureText, type ErrorCode } from '../../src/lobby/messages'
import { snapshots } from '../fixtures/snapshots'
import { createFakeServer } from './fakeServer'

function memoryStore() {
  const data = new Map<string, string>()
  return { data, store: createInviteStore(() => ({
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, value) },
    removeItem: key => { data.delete(key) },
  })) }
}
const settings = snapshots.waiting.settings

describe('create and join', () => {
  it('reuses the requestId and invite after a lost response', async () => {
    const server = createFakeServer()
    const runner = createCommandRunner(server.transport)
    const { store } = memoryStore()
    server.fail('create_lobby_v1', 'NETWORK')
    expect(await createLobby(runner, store, 'Aster', settings)).toMatchObject({ ok: false })
    expect(await createLobby(runner, store, 'Aster', settings)).toMatchObject({ ok: true })
    const [first, second] = server.sent('create_lobby_v1')
    expect(second).toEqual(first)
    expect(store.load(server.lobby.lobbyId)).toEqual({ inviteToken: first!.inviteToken, joinCode: first!.joinCode })
  })

  it('regenerates after a token or code collision', async () => {
    const server = createFakeServer()
    server.fail('create_lobby_v1', 'INVITE_UNAVAILABLE')
    const result = await createLobby(createCommandRunner(server.transport), memoryStore().store, 'Aster', settings)
    expect(result.ok).toBe(true)
    const [first, second] = server.sent('create_lobby_v1')
    expect(second!.requestId).not.toBe(first!.requestId)
    expect(second!.inviteToken).not.toBe(first!.inviteToken)
  })

  it('does not treat a reused-requestId conflict as a collision', async () => {
    const server = createFakeServer()
    server.fail('create_lobby_v1', 'REQUEST_CONFLICT')
    const result = await createLobby(createCommandRunner(server.transport), memoryStore().store, 'Aster', settings)
    expect(result).toMatchObject({ ok: false, code: 'REQUEST_CONFLICT' })
    expect(server.sent('create_lobby_v1')).toHaveLength(1)
  })

  it('stops regenerating after three tries', async () => {
    const server = createFakeServer()
    server.fail('create_lobby_v1', 'INVITE_UNAVAILABLE', 'INVITE_UNAVAILABLE', 'INVITE_UNAVAILABLE')
    const { store, data } = memoryStore()
    const result = await createLobby(createCommandRunner(server.transport), store, 'Aster', settings)
    expect(result).toMatchObject({ ok: false })
    expect(server.sent('create_lobby_v1')).toHaveLength(3)
    expect(data.size).toBe(0)
  })

  it.each([
    ['INVITE_UNAVAILABLE', 'isn’t available'],
    ['NAME_TAKEN', 'already uses that name'],
    ['CAPACITY_REACHED', 'lobby is full'],
  ] as const)('explains %s when joining', async (code, text) => {
    const server = createFakeServer()
    server.fail('join_lobby_v1', code)
    const result = await joinLobby(createCommandRunner(server.transport), 'Aster', { joinCode: 'ABCDEFGH' })
    expect(result).toMatchObject({ ok: false, code })
    expect(!result.ok && result.message).toContain(text)
  })

  it('keeps one requestId while rate limited, and uses a new one for a different name', async () => {
    const server = createFakeServer()
    server.retryAfterMs = 4000
    server.fail('join_lobby_v1', 'RATE_LIMITED')
    const runner = createCommandRunner(server.transport)
    const limited = await joinLobby(runner, 'Aster', { joinCode: 'ABCDEFGH' })
    expect(!limited.ok && limited.message).toContain('4 seconds')
    await joinLobby(runner, 'Aster', { joinCode: 'ABCDEFGH' })
    await joinLobby(runner, 'Birch', { joinCode: 'ABCDEFGH' })
    const [a, b, c] = server.sent('join_lobby_v1')
    expect(b!.requestId).toBe(a!.requestId)
    expect(c!.requestId).not.toBe(a!.requestId)
  })

  it('has safe text for every contract error and transport failure', () => {
    const codes = (responseSchema.options.at(-1) as unknown as { shape: { code: { options: ErrorCode[] } } })
      .shape.code.options
    expect(codes).toHaveLength(11)
    for (const code of codes) expect(errorText(code, 'lobby')).toBeTruthy()
    for (const code of ['NETWORK', 'SESSION', 'PROTOCOL', 'SUPERSEDED'] as const) expect(failureText(code)).toBeTruthy()
  })

  it('routes by server phase without roles or outcomes', () => {
    const id = snapshots.waiting.lobbyId
    expect(screenPath(snapshots.waiting)).toBe('/lobby/' + id)
    expect(screenPath(snapshots.sealed)).toBe('/match/' + id)
    expect(screenPath(snapshots.finished)).toBe('/results/' + id)
  })
})
