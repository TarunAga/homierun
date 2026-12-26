/** One entry per lobby in which the player tapped Stop sharing. It holds only a time. */
export const stopPrefix = 'homierun:stopped:'

/**
 * Notes a Stop sharing choice, or new consent, made before the match screen opens. The match may start
 * before the server hears about the stop, and must not turn GPS back on by itself.
 */
export function rememberStop(lobbyId: string, stopped: boolean) {
  try {
    if (stopped) window.localStorage.setItem(stopPrefix + lobbyId, String(Date.now()))
    else window.localStorage.removeItem(stopPrefix + lobbyId)
  } catch { /* storage is blocked */ }
}

export function isStopRemembered(lobbyId: string) {
  try { return window.localStorage.getItem(stopPrefix + lobbyId) !== null } catch { return false }
}
