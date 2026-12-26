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
    // An entry in memory is one that storage refused, so it is newer than whatever storage holds.
    getItem: (key: string) => memory.get(key) ?? attempt(storage => storage.getItem(key), null),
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

/** One store for the page: every screen and the guest session share what it keeps in memory. */
export const deviceStore = createDeviceStore()
