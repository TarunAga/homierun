/** One entry per lobby in which the player tapped Stop sharing. It holds only a time. */
export const stopPrefix = 'homierun:stopped:'

type Source = Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'>

/**
 * localStorage that keeps an entry on this page when the browser blocks storage or has no room left.
 * Such an entry survives a change of screen, but not a reload.
 */
export function createDeviceStore(source: () => Source = () => window.localStorage) {
  const memory = new Map<string, string>()
  function attempt<T>(work: (storage: Source) => T, otherwise: T) {
    try { return work(source()) } catch { return otherwise }
  }
  const keys = () => [...new Set([
    ...attempt(storage => Array.from({ length: storage.length }, (_, index) => storage.key(index)), []),
    ...memory.keys(),
  ])].filter(key => key !== null)
  return {
    get length() { return keys().length },
    key: (index: number) => keys()[index] ?? null,
    getItem: (key: string) => attempt(storage => storage.getItem(key), null) ?? memory.get(key) ?? null,
    setItem(key: string, value: string) {
      const saved = attempt(storage => { storage.setItem(key, value); return true }, false)
      // Another tab may remove a stored entry, and an old copy here must not contradict it.
      if (saved) memory.delete(key)
      else memory.set(key, value)
    },
    removeItem(key: string) {
      memory.delete(key)
      attempt(storage => storage.removeItem(key), undefined)
    },
  }
}

/** The one store that the lobby and match screens share. */
export const deviceStore = createDeviceStore()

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
