import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router'
import type { Availability, Fix, LocationProvider, MapView } from '../contracts'
import { mountMap } from '../map/browser'
import type { MapFrame } from '../map/geometry'
import { createBrowserLocationProvider } from './browser'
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
  const [active, setActive] = useState(false)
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
      onEvent(event) {
        if (event.kind === 'paused' || event.kind === 'resuming') {
          setPaused(true)
          setFix(null)
          setAvailability(null)
        }
        if (event.kind === 'watching') setPaused(false)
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

  const health = trackingHealth({ active, paused, availability, fix, nowMs: now, catchM })
  useEffect(() => {
    const map = view.current
    if (pocket) map?.pause()
    map?.render({ center: center ?? exampleCenter, current, next,
      position: health === 'ready' || health === 'weak' ? fix : null })
    if (!pocket) map?.resume()
  }, [center, fix, health, pocket])

  useEffect(() => {
    if (!active) return
    const timer = setInterval(() => setNow(Date.now()), 1_000)
    return () => clearInterval(timer)
  }, [active])

  function enable() {
    if (!session.current) return
    const { provider, metrics } = session.current
    setActive(true)
    setAvailability(null)
    setNow(Date.now())
    provider.start(reading => {
      setCenter(value => value ?? { lat: reading.lat, lng: reading.lng })
      setFix(reading)
      setNow(Date.now())
      metrics.addFix(Date.parse(reading.capturedAt), reading.accuracyM, maxAccuracyM(catchM), performance.now())
      setData(metrics.summary())
    }, state => {
      metrics.noteAvailability(state)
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
    setActive(false)
    setPaused(false)
    setAvailability(null)
    setFix(null)
    setCenter(null)
  }

  return <main className={pocket ? 'location-field location-field--pocket' : 'location-field'}>
    <h1>Location field diagnostics</h1>
    <p>{labels[pocket ? 'pocket' : 'map']} trial. Keep your phone unlocked and this tab open.</p>
    <div className="field-actions">
      {(!active || availability === 'denied') &&
        <LocationPermission permission={permission} onEnable={enable} purpose="field-trial" />}
      {active && <button type="button" onClick={stop}>Stop sharing</button>}
      {active && <button type="button" onClick={() => setMode(!pocket)}>
        {pocket ? 'Return to map' : 'Enter Pocket Mode'}
      </button>}
    </div>
    <TrackingStatus health={health} connected={connected} />
    {pocket && <WakeLockFeedback status={wakeStatus} onRetry={() => session.current?.wake.retry()} />}
    <div ref={node} hidden={pocket} />
    {!pocket && <Measurements data={data} />}
    <Link to="/">Back to HomieRun</Link>
  </main>
}
