import type { WakeLock } from '../contracts'

type ScreenWakeLock = { request(type: 'screen'): Promise<WakeLockSentinel> }
type Visibility = Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>
type HeldLock = Awaited<ReturnType<WakeLock['request']>>
export type WakeLockStatus = 'off' | 'unsupported' | 'requesting' | 'held' | 'released' | 'denied'

export function createBrowserWakeLock(
  native: ScreenWakeLock | undefined = globalThis.navigator?.wakeLock,
): WakeLock | null {
  if (!native) return null
  return {
    async request(onRelease) {
      const sentinel = await native.request('screen')
      sentinel.addEventListener('release', onRelease, { once: true })
      if (sentinel.released) {
        sentinel.removeEventListener('release', onRelease)
        onRelease()
      }
      return {
        async release() {
          sentinel.removeEventListener('release', onRelease)
          await sentinel.release()
        },
      }
    },
  }
}

/** Holds at most one request or release at a time, including after Pocket Mode exits. */
export function createWakeLockController(
  port: WakeLock | null = createBrowserWakeLock(),
  { visibility = globalThis.document, waitForResume = false }: {
    visibility?: Visibility
    waitForResume?: boolean
  } = {},
) {
  let status: WakeLockStatus = 'off'
  let wanted = false
  let foregroundReady = !visibility || visibility.visibilityState === 'visible'
  let acquiring = false
  let releasing = false
  let held: HeldLock | undefined
  let generation = 0
  let disposed = false
  const listeners = new Set<(value: WakeLockStatus) => void>()

  function setStatus(next: WakeLockStatus) {
    if (status === next) return
    status = next
    listeners.forEach(listener => listener(next))
  }

  function canRequest() {
    return !disposed && wanted && foregroundReady && (!visibility || visibility.visibilityState === 'visible')
  }

  async function release(lock: HeldLock) {
    // The browser may have released it during a visibility change.
    try { await lock.release() } catch { /* already lost or inaccessible */ }
  }

  async function acquire() {
    if (!canRequest() || acquiring || releasing || held) return
    if (!port) {
      setStatus('unsupported')
      return
    }
    acquiring = true
    const active = generation
    let alreadyReleased = false
    setStatus('requesting')
    try {
      if (!canRequest() || active !== generation) return
      const lock = await port.request(() => {
        alreadyReleased = true
        if (active === generation) {
          held = undefined
          setStatus('released')
        }
      })
      if (active !== generation || !canRequest()) await release(lock)
      else if (!alreadyReleased) {
        held = lock
        setStatus('held')
      }
    } catch {
      if (active === generation) setStatus('denied')
    } finally {
      acquiring = false
      // An enter or resume may have occurred while an obsolete request settled.
      if (active !== generation) void acquire()
    }
  }

  function invalidate(next: WakeLockStatus) {
    generation += 1
    const lock = held
    held = undefined
    if (lock) releasing = true
    setStatus(next)
    if (lock) void release(lock).finally(() => {
      releasing = false
      void acquire()
    })
  }

  function onVisibility() {
    const visible = visibility.visibilityState === 'visible'
    if (!visible) {
      foregroundReady = false
      invalidate(wanted ? 'released' : 'off')
    } else if (!waitForResume) {
      foregroundReady = true
      void acquire()
    }
  }

  visibility?.addEventListener('visibilitychange', onVisibility)
  return {
    get status() { return status },
    subscribe(listener: (value: WakeLockStatus) => void) {
      listeners.add(listener)
      listener(status)
      return () => { listeners.delete(listener) }
    },
    setWanted(next: boolean) {
      if (disposed || wanted === next) return
      wanted = next
      if (next) void acquire()
      else invalidate('off')
    },
    confirmResume() {
      if (!visibility || visibility.visibilityState === 'visible') {
        foregroundReady = true
        void acquire()
      }
    },
    retry() { void acquire() },
    destroy() {
      disposed = true
      wanted = false
      visibility?.removeEventListener('visibilitychange', onVisibility)
      invalidate('off')
      listeners.clear()
    },
  }
}
