import { useCallback, useEffect, useRef, useState } from 'react'
import type { Availability, Fix, LocationProvider } from '../contracts'
import { trackingHealth } from '../location/status'

type Permission = Awaited<ReturnType<LocationProvider['permission']>>

/** One foreground watch owned by the screen that mounted it. */
export function useLocationSession(provider: LocationProvider, onFix?: (fix: Fix) => void) {
  const [permission, setPermission] = useState<Permission | null>(null)
  const [active, setActive] = useState(false)
  const [availability, setAvailability] = useState<Availability | null>(null)
  const [fix, setFix] = useState<Fix | null>(null)
  const [now, setNow] = useState(Date.now)
  const listener = useRef(onFix)
  useEffect(() => { listener.current = onFix })

  useEffect(() => {
    let mounted = true
    void provider.permission().then(value => { if (mounted) setPermission(value) })
    return () => {
      mounted = false
      provider.stop()
    }
  }, [provider])

  useEffect(() => {
    if (!active) return
    const timer = setInterval(() => setNow(Date.now()), 1_000)
    return () => clearInterval(timer)
  }, [active])

  const stop = useCallback(() => {
    provider.stop()
    setActive(false)
    setAvailability(null)
    setFix(null)
  }, [provider])

  const enable = useCallback(() => {
    setActive(true)
    setAvailability(null)
    setNow(Date.now())
    provider.start(reading => {
      setFix(reading)
      // A reading proves access, even after an earlier denial.
      setPermission('granted')
      setNow(Date.now())
      listener.current?.(reading)
    }, state => {
      setAvailability(state)
      if (state === 'denied') {
        // The provider already stopped itself.
        setActive(false)
        setFix(null)
        setPermission('denied')
      }
    })
  }, [provider])

  const health = (catchM: number) => trackingHealth({
    active: active || availability === 'denied', paused: false, availability, fix, nowMs: now, catchM,
  })
  return { permission, active, fix, health, enable, stop }
}
export type LocationSession = ReturnType<typeof useLocationSession>

/**
 * One "use my location" request. It takes only a reading captured after the tap,
 * and stops the watch again when the request was what started it.
 */
export function useCentreRequest(location: LocationSession, apply: (fix: Fix) => void) {
  const [request, setRequest] = useState<{ since: number, owns: boolean } | null>(null)
  useEffect(() => {
    if (!request) return
    // Stop sharing or a denial ends the request with the watch.
    if (!location.active) setRequest(null)
    else if (location.fix && Date.parse(location.fix.capturedAt) >= request.since) {
      setRequest(null)
      if (request.owns) location.stop()
      apply(location.fix)
    }
  })
  return {
    pending: request !== null,
    start() {
      setRequest({ since: Date.now(), owns: !location.active })
      if (!location.active) location.enable()
    },
    cancel() {
      if (request?.owns) location.stop()
      setRequest(null)
    },
  }
}
