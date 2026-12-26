import { createClient, type Session } from '@supabase/supabase-js'
import { deviceStore } from '../deviceStore'

export interface GuestOptions {
  url: string
  publishableKey: string
  // Ask the UI for a fresh Turnstile response only when creating a hosted guest.
  captchaToken?: () => Promise<string>
}

export class TransportError extends Error {
  /** SESSION means that this browser has no guest session. NETWORK also covers a renewal that can be tried again. */
  constructor(readonly code: 'SESSION' | 'NETWORK' | 'PROTOCOL' | 'SUPERSEDED') {
    super(code)
  }
}

const requestTimeoutMs = 8_000
/** Renew this long before the token expires, or at half its life if that is shorter. */
const renewEarlyMs = 30 * 60_000
const renewIntervalMs = 30_000

const lifeLeftMs = ({ expires_at }: Session) =>
  expires_at === undefined ? Infinity : expires_at * 1000 - Date.now()

/** One auth client. `lost` rejects as soon as one of its requests fails for a reason that may pass. */
function connect({ url, publishableKey }: GuestOptions) {
  const closed = new AbortController()
  let lose = (error: TransportError) => { void error }
  const lost = new Promise<never>((_, reject) => { lose = reject })
  lost.catch(() => {})
  const { auth } = createClient(url, publishableKey, {
    auth: { persistSession: true, detectSessionInUrl: false, autoRefreshToken: false, storage: deviceStore },
    global: {
      async fetch(input, init) {
        try {
          const response = await fetch(input, {
            ...init, signal: AbortSignal.any([closed.signal, AbortSignal.timeout(requestTimeoutMs)]),
          })
          // The auth client would treat a rate limit as a refusal and delete the session.
          const renewing = String(input).includes('grant_type=refresh_token')
          if (response.status < 500 && !(renewing && response.status === 429)) return response
        } catch { /* no connection, or no answer in time */ }
        lose(new TransportError('NETWORK'))
        throw new TypeError('The auth server is unavailable.')
      },
    },
  })
  return {
    auth, lost,
    close() {
      closed.abort()
      void auth.dispose?.()
    },
  }
}

export function createSession(options: GuestOptions) {
  const url = new URL(options.url)
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (!local && url.protocol !== 'https:') throw new TransportError('SESSION')

  // Created on demand, because a new client starts to renew an expired session by itself.
  let client: ReturnType<typeof connect> | undefined
  /** The session as last read, for the time when a renewal fails but the token is still good. */
  let held: Session | null = null

  /**
   * After a lost request the auth client goes on retrying for up to 30 seconds, and then repeats the failure
   * for another minute without asking the server. So give up on that client at once. The next call starts
   * a new one, which finds the session in the same storage.
   */
  async function ask<T>(work: (auth: ReturnType<typeof connect>['auth']) => Promise<T>): Promise<T> {
    const current = client ??= connect(options)
    try {
      return await Promise.race([work(current.auth), current.lost])
    } catch (error) {
      if (client === current && error instanceof TransportError) {
        current.close()
        client = undefined
      }
      throw error
    }
  }

  /** The stored session, which another tab may have renewed. */
  async function read() {
    try {
      const { data, error } = await ask(auth => auth.getSession())
      if (error) throw new TransportError('SESSION')
      return held = data.session
    } catch (error) {
      if (held && lifeLeftMs(held) > 0) return held
      throw error
    }
  }

  async function renew(expired: string) {
    // Reading renews a session that is about to expire. Another tab may also have renewed it,
    // before this renewal or while it was on its way, which makes this one fail.
    const replaced = async () => {
      const session = await read()
      return session?.access_token === expired ? null : session
    }
    const session = await replaced() ?? (await ask(auth => auth.refreshSession())).data.session ?? await replaced()
    if (!session) throw new TransportError('SESSION')
    return held = session
  }

  let nextRenewal = 0
  /** Keeps a fresh token in hand, so that a player who loses signal does not also lose the session. */
  function renewEarly(session: Session) {
    if (lifeLeftMs(session) > Math.min(renewEarlyMs, (session.expires_in ?? 3600) * 500)) return
    if (performance.now() < nextRenewal) return
    nextRenewal = performance.now() + renewIntervalMs
    renew(session.access_token).catch(() => {})
  }

  // Supabase restores persisted sessions and renews expiring tokens on getSession.
  // Do not create a new identity if a refresh fails or a match loses its seat.
  async function resolve(create: boolean, expired?: string) {
    const session = await read()
    if (session && session.access_token !== expired) {
      renewEarly(session)
      return session.access_token
    }
    if (session) return (await renew(session.access_token)).access_token
    if (!create || expired) throw new TransportError('SESSION')

    const captchaToken = await options.captchaToken?.()
    if (!local && !captchaToken) throw new TransportError('SESSION')
    const { data } = await ask(auth =>
      auth.signInAnonymously(captchaToken ? { options: { captchaToken } } : {}))
    held = data.session
    if (!held) throw new TransportError('SESSION')
    return held.access_token
  }

  let pending: Promise<string> | undefined
  return async function token(create = false, expired?: string): Promise<string> {
    // Concurrent mounts share signup. A 401 racing a session read still needs a refresh.
    if (pending) {
      const current = await pending
      if (current !== expired) return current
    }
    pending ??= resolve(create, expired)
      .catch(error => { throw error instanceof TransportError ? error : new TransportError('SESSION') })
      .finally(() => { pending = undefined })
    return pending
  }
}
