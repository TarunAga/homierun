import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDeviceStore, deviceStore } from '../../src/deviceStore'
import { isStopRemembered, rememberStop } from '../../src/location/consent'

/** A page whose localStorage is replaced by this one. */
function browser(localStorage: Partial<Storage> | (() => never)) {
  const page = new EventTarget()
  Object.defineProperty(page, 'localStorage', {
    get: typeof localStorage === 'function' ? localStorage : () => localStorage,
  })
  vi.stubGlobal('window', page)
}
const blocked = () => { throw new DOMException('blocked', 'SecurityError') }

function working() {
  const values = new Map<string, string>()
  return {
    values,
    get length() { return values.size },
    key: (index: number) => [...values.keys()][index] ?? null,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) },
    removeItem: (key: string) => { values.delete(key) },
  }
}

afterEach(() => vi.unstubAllGlobals())

describe('the shared Stop record', () => {
  const full = { ...working(), setItem() { throw new DOMException('full', 'QuotaExceededError') } }
  it.each([['blocked', blocked], ['full', full]] as const)('holds on this page when storage is %s', (name, storage) => {
    browser(storage)
    rememberStop(name, true)
    expect(isStopRemembered(name)).toBe(true)
    expect(isStopRemembered('other')).toBe(false)
    expect(deviceStore.getItem('homierun:stopped:' + name)).not.toBeNull()
    rememberStop(name, false)
    expect(isStopRemembered(name)).toBe(false)
  })

  it('follows another tab that shares again, rather than an old copy on this page', () => {
    const storage = working()
    browser(storage)
    rememberStop('lobby', true)
    expect([...storage.values.keys()]).toEqual(['homierun:stopped:lobby'])
    storage.values.clear()
    expect(isStopRemembered('lobby')).toBe(false)
  })

  it('lists entries from both places so that old ones can be removed', () => {
    let refuse = false
    const storage = working()
    const store = createDeviceStore(() => ({ ...storage, setItem(key, value) {
      if (refuse) throw new Error('full')
      storage.setItem(key, value)
    }, length: storage.values.size }))
    store.setItem('kept', '1')
    refuse = true
    store.setItem('here', '2')
    expect(Array.from({ length: store.length }, (_, index) => store.key(index))).toEqual(['kept', 'here'])
    store.removeItem('here')
    store.removeItem('kept')
    expect(store.length).toBe(0)
  })
})
