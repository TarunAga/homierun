import type { Fix, Availability, LocationProvider } from '../contracts'
import { fixSchema } from '../contracts'

export const refreshAgeMs = 6_000
export const maxFixAgeMs = 10_000
export const maxFutureFixMs = 2_000
const options: PositionOptions = { enableHighAccuracy: true, maximumAge: 0, timeout: 8_000 }
type Visibility = Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>
export type LocationEvent =
  | { kind: 'watching' | 'paused' | 'resuming' | 'resume-failed' }
  | { kind: 'rejected', reason: 'duplicate' | 'stale' | 'invalid' }

interface BrowserLocationOptions {
  geolocation?: Geolocation | null
  permissions?: Pick<Permissions, 'query'> | null
  visibility?: Visibility
  nowMs?: () => number
  createFixId?: () => string
  beforeResume?: () => Promise<void>
  onEvent?: (event: LocationEvent) => void
}

/** Captures foreground fixes on the device clock. W02 applies its server offset when sending. */
export function createBrowserLocationProvider({
  geolocation = globalThis.isSecureContext === false ? null : globalThis.navigator?.geolocation ?? null,
  permissions = globalThis.navigator?.permissions ?? null,
  visibility = globalThis.document,
  nowMs = Date.now,
  createFixId = () => crypto.randomUUID(),
  beforeResume,
  onEvent,
}: BrowserLocationOptions = {}): LocationProvider {
  let callbacks: { fix: (fix: Fix) => void, change: (state: Availability) => void } | undefined
  let availability: Availability | undefined
  let watch: number | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  let generation = 0
  let after = Number.NEGATIVE_INFINITY
  let lastCapture = Number.NEGATIVE_INFINITY
  let startedAt = 0
  let nextRefresh = 0
  let backoffMs = 2_000
  // getCurrentPosition has no cancellation API. A new session still awaits its settlement.
  let refreshPending = false

  function setAvailability(state: Availability) {
    if (state !== availability) {
      availability = state
      callbacks?.change(state)
    }
  }

  function clearWatch() {
    generation += 1
    if (watch !== undefined) geolocation?.clearWatch(watch)
    if (timer !== undefined) clearInterval(timer)
    watch = undefined
    timer = undefined
  }

  function stop() {
    clearWatch()
    visibility?.removeEventListener('visibilitychange', onVisibility)
    callbacks = undefined
    availability = undefined
  }

  function accept(position: GeolocationPosition, active: number) {
    if (generation !== active || !callbacks) return
    const capturedAt = Math.trunc(position.timestamp)
    const age = nowMs() - capturedAt
    if (!Number.isFinite(capturedAt) || age < -maxFutureFixMs ||
      !Number.isFinite(new Date(capturedAt).getTime())) {
      onEvent?.({ kind: 'rejected', reason: 'invalid' })
      return
    }
    if (age > maxFixAgeMs || capturedAt < after) {
      onEvent?.({ kind: 'rejected', reason: 'stale' })
      return
    }
    if (capturedAt <= lastCapture) {
      onEvent?.({ kind: 'rejected', reason: 'duplicate' })
      return
    }
    const fix = fixSchema.safeParse({
      fixId: createFixId(),
      lat: position.coords.latitude,
      lng: position.coords.longitude,
      accuracyM: position.coords.accuracy,
      capturedAt: new Date(capturedAt).toISOString(),
    })
    if (!fix.success) {
      onEvent?.({ kind: 'rejected', reason: 'invalid' })
      return
    }
    lastCapture = capturedAt
    backoffMs = 2_000
    setAvailability('available')
    if (generation === active) callbacks?.fix(fix.data)
  }

  function onError(error: GeolocationPositionError, active: number) {
    if (generation !== active) return
    if (error.code === 1) {
      const handler = callbacks?.change
      stop()
      handler?.('denied')
    } else {
      setAvailability(error.code === 3 ? 'timeout' : 'unavailable')
    }
  }

  function refresh(active: number) {
    const now = nowMs()
    if (refreshPending || now < nextRefresh || now - Math.max(startedAt, lastCapture) <= refreshAgeMs) return
    refreshPending = true
    function finish() {
      refreshPending = false
      if (active !== generation) return
      nextRefresh = nowMs() + backoffMs
      backoffMs = Math.min(backoffMs * 2, 20_000)
    }
    try {
      geolocation?.getCurrentPosition(position => {
        finish()
        accept(position, active)
      }, error => {
        finish()
        // A fresh watch callback may have arrived while this request was pending.
        if (error.code === 1 || nowMs() - lastCapture > refreshAgeMs) onError(error, active)
      }, options)
    } catch {
      finish()
      setAvailability('unavailable')
    }
  }

  function begin() {
    if (!geolocation || !callbacks || watch !== undefined) return
    const active = ++generation
    startedAt = nowMs()
    nextRefresh = startedAt
    backoffMs = 2_000
    availability = undefined
    onEvent?.({ kind: 'watching' })
    if (active !== generation) return
    try {
      const id = geolocation.watchPosition(position => accept(position, active),
        error => onError(error, active), options)
      if (active !== generation) {
        geolocation.clearWatch(id)
        return
      }
      watch = id
      timer = setInterval(() => refresh(active), 1_000)
    } catch {
      setAvailability('unavailable')
    }
  }

  function onVisibility() {
    clearWatch()
    if (visibility.visibilityState !== 'visible') {
      onEvent?.({ kind: 'paused' })
      return
    }
    const active = generation
    after = nowMs()
    onEvent?.({ kind: 'resuming' })
    void Promise.resolve().then(() => {
      if (active === generation) return beforeResume?.()
    }).then(() => {
      if (active === generation && callbacks) {
        after = nowMs()
        begin()
      }
    }, () => {
      if (active === generation) {
        onEvent?.({ kind: 'resume-failed' })
        setAvailability('unavailable')
      }
    })
  }

  return {
    async permission() {
      if (!geolocation) return 'unsupported'
      try {
        return (await permissions?.query({ name: 'geolocation' }))?.state ?? 'prompt'
      } catch {
        return 'prompt'
      }
    },
    start(fix, change) {
      if (callbacks) return
      if (!geolocation) {
        change('unavailable')
        return
      }
      callbacks = { fix, change }
      after = Number.NEGATIVE_INFINITY
      lastCapture = Number.NEGATIVE_INFINITY
      visibility?.addEventListener('visibilitychange', onVisibility)
      if (!visibility || visibility.visibilityState === 'visible') begin()
      else onEvent?.({ kind: 'paused' })
    },
    stop,
  }
}
