import { beforeEach, describe, expect, it } from 'vitest'
import { requestSchemas } from '../../src/contracts'
import {
  captureInvite, codeAlphabet, createInvite, createInviteStore, forgetInvite, inviteLink, normalizeCode,
} from '../../src/lobby/invite'

const token = '0123456789abcdef0123456789abcdef'

describe('invite material', () => {
  it('encodes 16 random bytes and maps every byte evenly onto the code alphabet', () => {
    const counts = new Map<string, number>()
    for (let start = 0; start < 256; start += 8) {
      const { joinCode } = createInvite(bytes => bytes.forEach((_, i) => { bytes[i] = start + i }))
      for (const letter of joinCode) counts.set(letter, (counts.get(letter) ?? 0) + 1)
    }
    expect([...counts.keys()].sort()).toEqual([...codeAlphabet].sort())
    expect(new Set(counts.values())).toEqual(new Set([8]))
    expect(createInvite(bytes => bytes.fill(10)).inviteToken).toBe('0a'.repeat(16))
  })

  it('matches the wire schema when drawn from Web Crypto', () => {
    const invite = createInvite()
    expect(requestSchemas.join_lobby_v1.safeParse({ input: {
      requestId: crypto.randomUUID(), name: 'Aster', inviteToken: invite.inviteToken,
    } }).success).toBe(true)
    expect(invite.joinCode).toMatch(/^[A-HJ-NP-Z2-9]{8}$/)
    expect(createInvite()).not.toEqual(invite)
  })

  it('normalizes typed codes and builds the fragment link', () => {
    expect(normalizeCode(' abcd-efgh ')).toBe('ABCDEFGH')
    expect(inviteLink('https://play.example.test', token)).toBe('https://play.example.test/join#' + token)
  })

  it('stores only for the lobby and survives blocked storage', () => {
    const data = new Map<string, string>()
    const store = createInviteStore(() => ({
      getItem: key => data.get(key) ?? null,
      setItem: (key, value) => { data.set(key, value) },
      removeItem: key => { data.delete(key) },
    }))
    const invite = { inviteToken: token, joinCode: 'ABCDEFGH' }
    store.save('a', invite)
    expect(store.load('a')).toEqual(invite)
    expect(store.load('b')).toBeNull()
    store.clear('a')
    expect(store.load('a')).toBeNull()
    const blocked = createInviteStore(() => { throw new Error('blocked') })
    blocked.save('a', invite)
    expect(blocked.load('a')).toBeNull()
  })
})

describe('invite link capture', () => {
  beforeEach(() => forgetInvite())
  function page(hash: string, pathname = '/join') {
    const replaced: string[] = []
    const value = {
      location: { hash, pathname },
      history: { state: null, replaceState(_: unknown, __: string, url?: string | URL | null) {
        replaced.push(String(url))
        value.location.hash = ''
      } },
    }
    return { value, replaced }
  }

  it('replaces the history entry at once and keeps the token in memory', () => {
    const { value, replaced } = page('#' + token)
    expect(captureInvite(value)).toEqual({ token })
    expect(replaced).toEqual(['/join'])
    expect(captureInvite(value)).toEqual({ token })
    expect(replaced).toHaveLength(1)
  })

  it('takes over an invite that the first script already removed, once', () => {
    const { value, replaced } = page('')
    const early = Object.assign(value, { homierunInvite: token })
    expect(captureInvite(early)).toEqual({ token })
    expect(replaced).toEqual([])
    expect(early).not.toHaveProperty('homierunInvite')
    forgetInvite()
    expect(captureInvite(early)).toBeNull()
  })

  it('prefers a link opened after the first script ran', () => {
    const next = 'cd'.repeat(16)
    const { value, replaced } = page('#' + next)
    expect(captureInvite(Object.assign(value, { homierunInvite: token }))).toEqual({ token: next })
    expect(replaced).toEqual(['/join'])
    expect(captureInvite(value)).toEqual({ token: next })
  })

  it('also removes a malformed fragment and reports it as unavailable', () => {
    const { value, replaced } = page('#not-a-token')
    expect(captureInvite(value)).toEqual({ invalid: true })
    expect(replaced).toEqual(['/join'])
  })

  it.each(['/Join', '/JOIN/'])('removes the fragment from %s, which the router also serves', pathname => {
    const { value, replaced } = page('#' + token, pathname)
    expect(captureInvite(value)).toEqual({ token })
    expect(replaced).toEqual(['/join'])
  })

  it('leaves other pages alone', () => {
    const { value, replaced } = page('#' + token, '/')
    expect(captureInvite(value)).toBeNull()
    expect(replaced).toEqual([])
  })
})
