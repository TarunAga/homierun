import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router'
import type { Availability, Fix, LocationProvider, MapView } from '../contracts'
import { mountMap } from '../map/browser'
import type { MapFrame } from '../map/geometry'
import { createBrowserLocationProvider, firstFixTimeoutMs } from './browser'
import { createFieldMetrics } from './fieldMetrics'
import { LocationPermission, maxAccuracyM, TrackingStatus, trackingHealth, WakeLockFeedback } from './status'
import { createWakeLockController } from './wakeLock'
import type { WakeLockStatus } from './wakeLock'
import './diagnostics.css'

const exampleCenter = { lat: 37.77, lng: -122.49 }
const current = { radiusM: 200, boundary: null }
const next = { radiusM: 170, boundary: null }
const catchM = 25
const labels = { map: 'Map', pocket: 'Pocket Mode' }
type Trial = 'off' | 'live' | 'synthetic'
type Permission = Awaited<ReturnType<LocationProvider['permission']>>
type Summary = ReturnType<ReturnType<typeof createFieldMetrics>['summary']>
const emptySummary = () => createFieldMetrics().summary()

function formatSample(sample: Summary['map']['accuracyM'], unit: string, divisor = 1) {
  if (sample.median === null || sample.p95 === null) return 'Waiting for samples'
  return `${(sample.median / divisor).toFixed(1)} / ${(sample.p95 / divisor).toFixed(1)} ${unit} (n=${sample.count})`
}

function Measurements({ data }: { data: Summary }) {
  return <section className="field-measurements">
    <h2>Trial results</h2>
    <p>Median and 95th percentile use the latest 1,800 samples per measurement and mode. Record battery change from phone settings.</p>
    <table>
      <thead><tr><th scope="col">Measurement</th><th scope="col">Map</th><th scope="col">Pocket Mode</th></tr></thead>
      <tbody>
        {([
          ['GPS readings', 'fixes'],
          ['Above 12.5 m accuracy', 'weak'],
          ['Wake lock releases', 'wakeReleases'],
          ['Wake lock denials', 'wakeDenials'],
        ] as const).map(([label, field]) => <tr key={field}>
          <th scope="row">{label}</th><td>{data.map[field]}</td><td>{data.pocket[field]}</td>
        </tr>)}
        {([
          ['Duplicate or older readings', 'duplicate'], ['Stale readings', 'stale'], ['Invalid readings', 'invalid'],
        ] as const).map(([label, field]) => <tr key={field}>
          <th scope="row">{label}</th><td>{data.map.rejected[field]}</td><td>{data.pocket.rejected[field]}</td>
        </tr>)}
        {([
          ['GPS timeouts', 'timeout'], ['GPS unavailable', 'unavailable'], ['GPS permission denied', 'denied'],
        ] as const).map(([label, field]) => <tr key={field}>
          <th scope="row">{label}</th><td>{data.map.availability[field]}</td><td>{data.pocket.availability[field]}</td>
        </tr>)}
        {([
          ['Reading interval', 'intervalsMs', 's', 1_000], ['Reported accuracy', 'accuracyM', 'm', 1],
          ['Resume to usable GPS', 'recoveryMs', 's', 1_000],
        ] as const).map(([label, field, unit, divisor]) => <tr key={field}>
          <th scope="row">{label}</th><td>{formatSample(data.map[field], unit, divisor)}</td>
          <td>{formatSample(data.pocket[field], unit, divisor)}</td>
        </tr>)}
      </tbody>
    </table>
  </section>
}

export default function LocationDiagnostics() {
  const session = useRef<{
    provider: LocationProvider
    wake: ReturnType<typeof createWakeLockController>
    metrics: ReturnType<typeof createFieldMetrics>
  } | null>(null)
  const node = useRef<HTMLDivElement>(null)
  const view = useRef<MapView>(null)
  const [permission, setPermission] = useState<Permission | null>(null)
  const [trial, setTrial] = useState<Trial>('off')
  const [retrying, setRetrying] = useState(false)
  const [approximate, setApproximate] = useState(false)
  const [pocket, setPocket] = useState(false)
  const [paused, setPaused] = useState(false)
  const [fix, setFix] = useState<Fix | null>(null)
  const [center, setCenter] = useState<MapFrame['center'] | null>(null)
  const [availability, setAvailability] = useState<Availability | null>(null)
  const [wakeStatus, setWakeStatus] = useState<WakeLockStatus>('off')
  const [data, setData] = useState<Summary>(emptySummary)
  const [now, setNow] = useState(Date.now)
  const [connected, setConnected] = useState(() => navigator.onLine)

  useEffect(() => {
    let mounted = true
    const metrics = createFieldMetrics()
    const provider = createBrowserLocationProvider({
      fallbackToApproximate: true,
      onEvent(event) {
        if (event.kind === 'paused' || event.kind === 'resuming') {
          setPaused(true)
          setFix(null)
        }
        if (event.kind === 'watching') {
          setPaused(false)
          setApproximate(event.approximate)
        }
        if (event.kind === 'resuming') metrics.resume(performance.now())
        if (event.kind === 'rejected') {
          metrics.reject(event.reason)
          setData(metrics.summary())
        }
      },
    })
    const wake = createWakeLockController()
    const unsubscribe = wake.subscribe(value => {
      setWakeStatus(value)
      if (value === 'released') metrics.releaseWake()
      if (value === 'denied') metrics.denyWake()
      setData(metrics.summary())
    })
    session.current = { provider, wake, metrics }
    void provider.permission().then(value => { if (mounted) setPermission(value) })
    function onNetwork() { setConnected(navigator.onLine) }
    window.addEventListener('online', onNetwork)
    window.addEventListener('offline', onNetwork)
    return () => {
      mounted = false
      session.current = null
      window.removeEventListener('online', onNetwork)
      window.removeEventListener('offline', onNetwork)
      provider.stop()
      unsubscribe()
      wake.destroy()
    }
  }, [])

  useEffect(() => {
    if (!node.current) return
    const map = mountMap(node.current)
    view.current = map
    return () => {
      view.current = null
      map.destroy()
    }
  }, [])

  const live = trial === 'live'
  const synthetic = trial === 'synthetic'
  const health = trackingHealth({ active: trial !== 'off', paused, availability, fix, nowMs: now, catchM })
  const hasLocationProblem = health === 'denied' || health === 'timeout'
    || health === 'unavailable' || health === 'stale'
  useEffect(() => {
    const map = view.current
    if (pocket) map?.pause()
    map?.render({ center: center ?? exampleCenter, current, next,
      position: health === 'ready' || health === 'weak' ? fix : null })
    if (!pocket) map?.resume()
  }, [center, fix, health, pocket])

  useEffect(() => {
    if (!live) return
    const timer = setInterval(() => setNow(Date.now()), 1_000)
    return () => clearInterval(timer)
  }, [live])

  function enable() {
    if (!session.current) return
    const { provider, metrics } = session.current
    provider.stop()
    if (!live) setAvailability(null)
    setTrial('live')
    setRetrying(true)
    setFix(null)
    setApproximate(false)
    setNow(Date.now())
    provider.start(reading => {
      setRetrying(false)
      setPermission('granted')
      setCenter(value => value ?? { lat: reading.lat, lng: reading.lng })
      setFix(reading)
      setNow(Date.now())
      metrics.addFix(Date.parse(reading.capturedAt), reading.accuracyM, maxAccuracyM(catchM), performance.now())
      setData(metrics.summary())
    }, state => {
      metrics.noteAvailability(state)
      setRetrying(false)
      setAvailability(state)
      setData(metrics.summary())
      if (state === 'denied') setPermission('denied')
    })
  }

  function setMode(wanted: boolean) {
    session.current?.metrics.changeMode(wanted ? 'pocket' : 'map')
    session.current?.wake.setWanted(wanted)
    setPocket(wanted)
  }

  function stop() {
    session.current?.provider.stop()
    setMode(false)
    setTrial('off')
    setRetrying(false)
    setApproximate(false)
    setPaused(false)
    setAvailability(null)
    setFix(null)
    setCenter(null)
  }

  function showSample(accuracyM: number) {
    if (!synthetic) stop()
    const timestamp = Date.now()
    setTrial('synthetic')
    setNow(timestamp)
    setFix({
      ...exampleCenter, accuracyM, capturedAt: new Date(timestamp).toISOString(),
      fixId: '00000000-0000-4000-8000-000000000001',
    })
  }

  return <main className={pocket ? 'location-field location-field--pocket' : 'location-field'}>
    <h1>Location field diagnostics</h1>
    {!synthetic && <p>{labels[pocket ? 'pocket' : 'map']} trial. Keep this tab open and your device awake.</p>}
    {trial === 'off' &&
      <LocationPermission permission={permission} onEnable={enable} purpose="field-trial" />}
    {synthetic && <section aria-label="Synthetic location test">
      <p><strong>Synthetic location test.</strong> Uses example readings. Field results record live readings only.</p>
      <div className="field-actions">
        <button type="button" onClick={() => showSample(5)} aria-pressed={fix?.accuracyM === 5}>Usable sample</button>
        <button type="button" onClick={() => showSample(60)} aria-pressed={fix?.accuracyM === 60}>Weak sample</button>
        <button type="button" onClick={stop}>Exit synthetic test</button>
      </div>
    </section>}
    {live && <div className="field-actions">
      {hasLocationProblem && <button type="button" onClick={enable} disabled={retrying}>
        {retrying ? 'Retrying location…' : 'Retry location'}
      </button>}
      <button type="button" onClick={stop}>Stop sharing</button>
      <button type="button" onClick={() => setMode(!pocket)}>{pocket ? 'Return to map' : 'Enter Pocket Mode'}</button>
    </div>}
    {live && health === 'locating' && <p>Check for a browser permission prompt. The first attempt takes up to {firstFixTimeoutMs / 1_000} seconds.</p>}
    <TrackingStatus health={health} connected={connected} />
    {live && approximate && !paused && !fix &&
      <p role="status">Trying a standard-accuracy location request.</p>}
    {fix && (health === 'ready' || health === 'weak') &&
      <p>Reported accuracy ±{fix.accuracyM.toLocaleString(undefined, { maximumFractionDigits: 1 })} m. This trial requires {maxAccuracyM(catchM)} m or better.</p>}
    {live && (hasLocationProblem || health === 'weak') &&
      <p>In an embedded browser, open this page in Edge or Chrome and check site and device location permissions. For a more precise reading, try outdoors on a phone.</p>}
    {!pocket && !synthetic && <div className="field-actions">
      <button type="button" onClick={() => showSample(5)}>Start synthetic location test</button>
    </div>}
    {pocket && <WakeLockFeedback status={wakeStatus} onRetry={() => session.current?.wake.retry()} />}
    <div ref={node} hidden={pocket} />
    {!pocket && !synthetic && <Measurements data={data} />}
    <Link to="/">Back to HomieRun</Link>
  </main>
}
