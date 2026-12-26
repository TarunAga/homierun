import { uuidSchema } from '../contracts'

const key = 'homierun:last-result'

/**
 * The lobby whose result this tab showed last, so that the home screen can lead back to it. The server
 * finds a finished match only by its ID. It holds nothing else and disappears with the tab, and the server
 * shows the result only to a guest who played, for a day.
 */
export const lastResult = {
  load() {
    try { return uuidSchema.safeParse(window.sessionStorage.getItem(key)).data ?? null } catch { return null }
  },
  save(lobbyId: string) {
    try { window.sessionStorage.setItem(key, lobbyId) } catch { /* the browser history still leads there */ }
  },
  clear() {
    try { window.sessionStorage.removeItem(key) } catch { /* nothing to clear */ }
  },
}
