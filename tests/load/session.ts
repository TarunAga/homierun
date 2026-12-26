// Takes the place of src/transport/session.ts under load. The rest of the transport is the shipped code.
// One process plays many phones, so a guest comes from the runner and not from the browser's storage.
import { TransportError, type GuestOptions } from '../../src/transport/session'
import type { Guest } from './guests'

export { TransportError, type GuestOptions }

export interface LoadOptions extends GuestOptions {
  guest: Guest
  renew(guest: Guest): Promise<void>
}

export function createSession(options: GuestOptions) {
  const { guest, renew } = options as LoadOptions
  let pending: Promise<void> | undefined
  let nextRenewal = 0
  const start = () => pending ??= renew(guest).finally(() => { pending = undefined })
  return async function token(create = false, expired?: string): Promise<string> {
    void create // A guest always exists here.
    if (expired !== undefined && expired === guest.token) {
      await start().catch(() => { throw new TransportError('NETWORK') })
    } else if (guest.expiresAt - Date.now() < guest.lifeMs / 2 && performance.now() >= nextRenewal) {
      // The shipped session renews at half its life, at most every 30 seconds, without holding up the request.
      nextRenewal = performance.now() + 30_000
      start().catch(() => {})
    }
    return guest.token
  }
}
