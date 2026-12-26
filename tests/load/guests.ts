// Synthetic guests from the ordinary signup endpoint. No limit is raised or avoided here.
import type { Target } from './target'

export interface Guest {
  id: string
  token: string
  /** Still in use by a request that is being retried while the session is renewed. */
  previousToken?: string
  refreshToken: string
  expiresAt: number
  lifeMs: number
}

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

async function authenticate(target: Target, path: string, body: object) {
  const response = await fetch(target.origin + path, {
    method: 'POST', signal: AbortSignal.timeout(8000), body: JSON.stringify(body),
    headers: { apikey: target.key, 'Content-Type': 'application/json' },
  })
  return { response, data: response.ok ? await response.json() as Record<string, unknown> : null }
}

function read(guest: Partial<Guest>, data: Record<string, unknown>): Guest {
  const lifeMs = Number(data.expires_in) * 1000
  return Object.assign(guest, {
    ...(guest.token ? { previousToken: guest.token } : {}),
    token: String(data.access_token), refreshToken: String(data.refresh_token), lifeMs, expiresAt: Date.now() + lifeMs,
  }) as Guest
}

export async function signUp(target: Target, captchaToken?: string): Promise<Guest> {
  const body = captchaToken ? { gotrue_meta_security: { captcha_token: captchaToken } } : {}
  for (let attempt = 1; ; attempt++) {
    const { response, data } = await authenticate(target, '/auth/v1/signup', body)
    if (data) {
      const user = data.user as { id: string; is_anonymous: boolean }
      if (!user.is_anonymous) throw new Error('Signup did not return an anonymous guest.')
      return read({ id: user.id }, data)
    }
    if (response.status === 429) {
      throw new Error('The signup limit of this project is used up. Wait an hour or start with fewer players.')
    }
    if (attempt === 3 || response.status < 500) throw new Error(`Signup returned HTTP ${response.status}.`)
    await pause(500 * attempt)
  }
}

export async function refresh(target: Target, guest: Guest) {
  const { response, data } = await authenticate(target, '/auth/v1/token?grant_type=refresh_token',
    { refresh_token: guest.refreshToken })
  if (!data) throw new Error(`Session renewal returned HTTP ${response.status}.`)
  read(guest, data)
}
