import { deviceStore } from '../deviceStore'

/** One entry per lobby in which the player tapped Stop sharing. It holds only a time. */
export const stopPrefix = 'homierun:stopped:'

/**
 * Notes a Stop sharing choice, or new consent, made before the match screen opens. The match may start
 * before the server hears about the stop, and must not turn GPS back on by itself.
 */
export function rememberStop(lobbyId: string, stopped: boolean) {
  if (stopped) deviceStore.setItem(stopPrefix + lobbyId, String(Date.now()))
  else deviceStore.removeItem(stopPrefix + lobbyId)
}

export function isStopRemembered(lobbyId: string) {
  return deviceStore.getItem(stopPrefix + lobbyId) !== null
}
