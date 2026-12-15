import { createClient } from '@supabase/supabase-js'

export interface GuestOptions {
  url: string
  publishableKey: string
  // Ask the UI for a fresh Turnstile response only when creating a hosted guest.
  captchaToken?: () => Promise<string>
}

export class TransportError extends Error {
  constructor(readonly code: 'SESSION' | 'NETWORK' | 'PROTOCOL' | 'SUPERSEDED') {
    super(code)
  }
}

export function createSession(options: GuestOptions) {
  const url = new URL(options.url)
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (!local && url.protocol !== 'https:') throw new TransportError('SESSION')
  const { auth } = createClient(options.url, options.publishableKey, {
    auth: { persistSession: true, detectSessionInUrl: false, autoRefreshToken: false },
  })

  // Supabase restores persisted sessions and renews expiring tokens on getSession.
  // Do not create a new identity if a refresh fails or a match loses its seat.
  async function resolve(create: boolean, expired?: string) {
    const { data, error } = await auth.getSession()
    if (error) throw error
    const session = data.session
    if (session && session.access_token !== expired) return session.access_token
    if (!session && (!create || expired)) throw new TransportError('SESSION')

    let result
    if (session) {
      result = await auth.refreshSession()
    } else {
      const captchaToken = await options.captchaToken?.()
      if (!local && !captchaToken) throw new TransportError('SESSION')
      result = await auth.signInAnonymously(captchaToken ? { options: { captchaToken } } : {})
    }
    if (result.error || !result.data.session) throw new TransportError('SESSION')
    return result.data.session.access_token
  }

  let pending: Promise<string> | undefined
  return async function token(create = false, expired?: string): Promise<string> {
    // Concurrent mounts share signup. A 401 racing a session read still needs a refresh.
    if (pending) {
      const current = await pending
      if (current !== expired) return current
    }
    pending ??= resolve(create, expired)
      .catch(() => { throw new TransportError('SESSION') })
      .finally(() => { pending = undefined })
    return pending
  }
}
