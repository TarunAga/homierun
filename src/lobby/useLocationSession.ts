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
