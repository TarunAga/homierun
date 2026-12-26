// Invite material lives in memory and in the leader's sessionStorage. Never log it.
export interface Invite {
  inviteToken: string
  joinCode: string
}
export type InviteStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

export const codeAlphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
export const tokenPattern = /^[0-9a-f]{32}$/
export const codePattern = /^[A-HJ-NP-Z2-9]{8}$/

type Random = (bytes: Uint8Array<ArrayBuffer>) => unknown
const webCrypto: Random = bytes => crypto.getRandomValues(bytes)

export function createInvite(random: Random = webCrypto): Invite {
  const token = new Uint8Array(16)
  const code = new Uint8Array(8)
  random(token)
  random(code)
  return {
    inviteToken: Array.from(token, byte => byte.toString(16).padStart(2, '0')).join(''),
    // 256 is a multiple of the 32-character alphabet, so the remainder has no bias.
    joinCode: Array.from(code, byte => codeAlphabet[byte % codeAlphabet.length]).join(''),
  }
}

export function normalizeCode(value: string) {
  return value.toUpperCase().replace(/[\s-]/g, '')
}

export function inviteLink(origin: string, token: string) {
  return new URL('/join#' + token, origin).href
}

const key = (lobbyId: string) => 'homierun.invite.' + lobbyId

/** Storage can be blocked or full. A lost invite is recovered by rotating it. */
export function createInviteStore(storage: () => InviteStorage = () => window.sessionStorage) {
  return {
    load(lobbyId: string): Invite | null {
      try {
        const value = JSON.parse(storage().getItem(key(lobbyId)) ?? 'null') as Partial<Invite> | null
        return value && tokenPattern.test(value.inviteToken ?? '') && codePattern.test(value.joinCode ?? '')
          ? { inviteToken: value.inviteToken!, joinCode: value.joinCode! } : null
      } catch {
        return null
      }
    },
    save(lobbyId: string, { inviteToken, joinCode }: Invite) {
      try { storage().setItem(key(lobbyId), JSON.stringify({ inviteToken, joinCode })) } catch { /* rotate later */ }
    },
    clear(lobbyId: string) {
      try { storage().removeItem(key(lobbyId)) } catch { /* nothing to clear */ }
    },
  }
}
export type InviteStore = ReturnType<typeof createInviteStore>

export type LinkInvite = { token: string } | { invalid: true } | null
type Page = {
  /** Left by public/start.js, which runs before the app loads. */
  homierunInvite?: string
  location: Pick<Location, 'hash' | 'pathname'>
  history: Pick<History, 'state' | 'replaceState'>
}
let captured: LinkInvite = null

/**
 * Moves an invite fragment into memory and replaces the history entry right away.
 * Safe to call repeatedly, including React's double render.
 */
export function captureInvite(page: Page = window): LinkInvite {
  let token = page.homierunInvite
  delete page.homierunInvite
  const { hash, pathname } = page.location
  if (hash.length > 1 && /^\/join\/*$/i.test(pathname)) {
    token = hash.slice(1)
    page.history.replaceState(page.history.state, '', '/join')
  }
  if (token) captured = tokenPattern.test(token) ? { token } : { invalid: true }
  return captured
}

export function forgetInvite() {
  captured = null
}
