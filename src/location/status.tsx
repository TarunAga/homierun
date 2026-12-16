import type { Availability, Fix, LocationProvider } from '../contracts'
import { maxFixAgeMs, maxFutureFixMs } from './browser'
import type { WakeLockStatus } from './wakeLock'

export function maxAccuracyM(catchM: number) {
  return Math.min(15, catchM / 2)
}

export type TrackingHealth = 'off' | 'paused' | 'locating' | 'ready' | 'weak' | 'stale'
  | Exclude<Availability, 'available'>

export function trackingHealth({
  active, paused, availability, fix, nowMs, catchM,
}: {
  active: boolean
  paused: boolean
  availability: Availability | null
  fix: Fix | null
  nowMs: number
  catchM: number
}): TrackingHealth {
  if (!active) return 'off'
  if (paused) return 'paused'
  if (availability && availability !== 'available') return availability
  if (!fix) return 'locating'
  const age = nowMs - Date.parse(fix.capturedAt)
  if (!Number.isFinite(age) || age > maxFixAgeMs || age < -maxFutureFixMs) return 'stale'
  return fix.accuracyM > maxAccuracyM(catchM) ? 'weak' : 'ready'
}

const trackingLabels: Record<TrackingHealth, string> = {
  off: 'Location sharing is off.',
  paused: 'GPS paused. Keep this tab open and your phone unlocked.',
  locating: 'Requesting a location reading…',
  ready: 'GPS ready.',
  weak: 'GPS accuracy is low. Move to an open area.',
  stale: 'The last GPS reading is out of date. Waiting for a new reading.',
  denied: 'Location permission was denied. Allow it in your browser settings, then try again.',
  timeout: 'Location timed out. Check for a permission prompt or retry.',
  unavailable: 'GPS is unavailable. Check your device’s location settings.',
}

export function TrackingStatus({ health, connected = true }: {
  health: TrackingHealth
  connected?: boolean
}) {
  // Labels change only when the state changes, rather than on every GPS update.
  return <div role="status">
    <p>{trackingLabels[health]}</p>
    {!connected && <p>Network disconnected. Reconnecting…</p>}
  </div>
}

export function LocationPermission({ permission, onEnable, purpose = 'game' }: {
  permission: Awaited<ReturnType<LocationProvider['permission']>> | null
  onEnable: () => void
  purpose?: 'game' | 'field-trial'
}) {
  return <div>
    {purpose === 'game'
      ? <p>HomieRun uses your GPS for readiness and scoring. The game uses fresh readings and removes stored fixes when you stop sharing or the match ends.</p>
      : <p>This trial uses your GPS to measure tracking. Readings stay in this tab during the trial. The results contain only summary measurements.</p>}
    <p>Keep your phone unlocked and this tab open. MapTiler supplies the background map. Use Stop sharing to turn off GPS.</p>
    {permission === 'denied' && <p>Allow location in your browser settings before trying again.</p>}
    {permission === 'unsupported'
      ? <p>Device location is unavailable here. Open this page in Edge or Chrome over HTTPS or localhost.</p>
      : <button type="button" onClick={onEnable}>{permission === 'denied' ? 'Retry location' : 'Enable location'}</button>}
  </div>
}

const wakeLockLabels: Record<WakeLockStatus, string> = {
  off: 'Screen wake lock is off.',
  unsupported: 'This browser cannot keep the screen awake. Your screen may sleep.',
  requesting: 'Requesting a screen wake lock…',
  held: 'Keeping screen awake.',
  released: 'Screen wake lock was released. Your screen may sleep.',
  denied: 'The browser did not allow a screen wake lock. Your screen may sleep.',
}

export function WakeLockFeedback({ status, onRetry }: { status: WakeLockStatus, onRetry: () => void }) {
  return <div>
    <p role="status">{wakeLockLabels[status]}</p>
    {(status === 'denied' || status === 'released') &&
      <button type="button" onClick={onRetry}>Retry wake lock</button>}
  </div>
}
