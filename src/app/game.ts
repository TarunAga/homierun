import type { GamePorts } from '../contracts'
import { createBrowserLocationProvider } from '../location/browser'
import { createBrowserWakeLock } from '../location/wakeLock'
import { createGuestTransport } from '../transport'
import { createCaptcha } from './captcha'
import type { GameConfig } from './config'
import { createLazyMap } from './lazyMap'

/** The real providers. Create this once per page: every screen shares one session, sync loop and GPS watch. */
export function createGame({ url, publishableKey, turnstileSiteKey }: GameConfig) {
  const transport = createGuestTransport({
    url, publishableKey, ...(turnstileSiteKey ? { captchaToken: createCaptcha(turnstileSiteKey) } : {}),
  })
  const ports: GamePorts = {
    transport,
    nowMs: transport.nowMs,
    location: createBrowserLocationProvider(),
    wakeLock: createBrowserWakeLock(),
    mountMap: createLazyMap(async () => (await import('../map/browser')).mountMap),
  }
  return { ports, watchLobby: transport.watchLobby }
}
export type Game = ReturnType<typeof createGame>
