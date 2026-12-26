import { Map, setWorkerUrl } from 'maplibre-gl'
import type { CameraOptions, GeoJSONSource } from 'maplibre-gl'
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url'
import 'maplibre-gl/dist/maplibre-gl.css'
import type { MapView } from '../contracts'
import { boundaryGuidance, circleRing, ringBounds, unwrapLng, zoneRing } from './geometry'
import type { MapFrame } from './geometry'
import './style.css'

setWorkerUrl(workerUrl)

const attribution = '<a href="https://www.maptiler.com/copyright/">© MapTiler</a> · '
  + '<a href="https://www.openstreetmap.org/copyright">© OpenStreetMap contributors</a>'
const sourceId = 'homierun-position-and-zones'
const layerIds = {
  outside: 'homierun-outside', current: 'homierun-current', next: 'homierun-next',
  accuracy: 'homierun-accuracy', boxes: 'homierun-boxes', position: 'homierun-position',
}
type Ring = ReturnType<typeof circleRing>

function mapData(frame: MapFrame): Parameters<GeoJSONSource['setData']>[0] {
  const current = zoneRing(frame.center, frame.current)
  const [southwest, northeast] = ringBounds(current)
  const [west, south] = southwest
  const [east, north] = northeast
  const westLimit = Math.max(frame.center.lng - 180, west - (east - west) * 30)
  const eastLimit = Math.min(frame.center.lng + 180, east + (east - west) * 30)
  const southLimit = Math.max(-85.05, south - (north - south) * 30)
  const northLimit = Math.min(85.05, north + (north - south) * 30)
  const outer: Ring = [
    [westLimit, southLimit], [eastLimit, southLimit], [eastLimit, northLimit],
    [westLimit, northLimit], [westLimit, southLimit],
  ]
  const signedArea = current.slice(1).reduce((sum, [x, y], i) => {
    const [previousX, previousY] = current[i]!
    return sum + previousX * y - x * previousY
  }, 0)
  const outline = (kind: string, coordinates: Ring) => ({
    type: 'Feature' as const, properties: { kind },
    geometry: { type: 'LineString' as const, coordinates },
  })
  const area = (kind: string, coordinates: Ring[]) => ({
    type: 'Feature' as const, properties: { kind },
    geometry: { type: 'Polygon' as const, coordinates },
  })
  const { position } = frame
  const dot = (kind: string, { lat, lng }: MapFrame['center']) => ({
    type: 'Feature' as const, properties: { kind },
    geometry: { type: 'Point' as const, coordinates: [unwrapLng(lng, frame.center.lng), lat] },
  })
  return {
    type: 'FeatureCollection',
    features: [
      area('outside', [outer, signedArea < 0 ? current : [...current].reverse()]),
      outline('current', current),
      ...(frame.next ? [outline('next', zoneRing(frame.center, frame.next))] : []),
      ...(frame.boxes ?? []).map(box => dot('box', box)),
      ...(position ? [
        area('accuracy', [circleRing(position, position.accuracyM, frame.center.lng).reverse()]),
        dot('position', position),
      ] : []),
    ],
  }
}

function addZones(map: Map, frame: MapFrame) {
  map.addSource(sourceId, { type: 'geojson', data: mapData(frame) })
  map.addLayer({
    id: layerIds.outside, type: 'fill', source: sourceId, filter: ['==', ['get', 'kind'], 'outside'],
    paint: { 'fill-color': '#a91d2d', 'fill-opacity': 0.28 },
  })
  map.addLayer({
    id: layerIds.current, type: 'line', source: sourceId, filter: ['==', ['get', 'kind'], 'current'],
    paint: { 'line-color': '#53bd3b', 'line-width': 4 },
  })
  map.addLayer({
    id: layerIds.next, type: 'line', source: sourceId, filter: ['==', ['get', 'kind'], 'next'],
    paint: { 'line-color': '#fff', 'line-width': 3, 'line-dasharray': [3, 2] },
  })
  map.addLayer({
    id: layerIds.accuracy, type: 'fill', source: sourceId, filter: ['==', ['get', 'kind'], 'accuracy'],
    paint: { 'fill-color': '#167bd0', 'fill-opacity': 0.28, 'fill-outline-color': '#004d89' },
  })
  map.addLayer({
    id: layerIds.boxes, type: 'circle', source: sourceId, filter: ['==', ['get', 'kind'], 'box'],
    paint: { 'circle-color': '#ffd45c', 'circle-radius': 9, 'circle-stroke-color': '#102922', 'circle-stroke-width': 3 },
  })
  map.addLayer({
    id: layerIds.position, type: 'circle', source: sourceId, filter: ['==', ['get', 'kind'], 'position'],
    paint: { 'circle-color': '#0064b6', 'circle-radius': 6, 'circle-stroke-color': '#fff', 'circle-stroke-width': 2 },
  })
}

/** The renderer only receives the local player's fix and the public zone preview. */
export function mountMap(element: HTMLElement, key = import.meta.env.VITE_MAPTILER_KEY): MapView {
  const doc = element.ownerDocument
  const viewport = doc.createElement('div')
  viewport.className = 'homierun-map__viewport'
  viewport.hidden = true
  const canvas = doc.createElement('div')
  canvas.className = 'homierun-map__canvas'
  canvas.setAttribute('role', 'region')
  canvas.setAttribute('aria-label', 'Play area map')
  const logo = doc.createElement('a')
  logo.href = 'https://www.maptiler.com'
  logo.className = 'homierun-map__logo'
  const logoImage = doc.createElement('img')
  logoImage.alt = 'MapTiler'
  logo.append(logoImage)
  viewport.append(canvas, logo)

  const summary = doc.createElement('div')
  summary.className = 'homierun-map__summary'
  const status = doc.createElement('p')
  status.setAttribute('role', 'status')
  const zones = doc.createElement('p')
  zones.className = 'homierun-map__key'
  const current = doc.createElement('span')
  const next = doc.createElement('span')
  zones.append(current, next)
  const guidance = doc.createElement('p')
  const retry = doc.createElement('button')
  retry.type = 'button'
  retry.textContent = 'Retry map'
  retry.hidden = true
  summary.append(status, zones, guidance, retry)
  element.append(viewport, summary)

  let frame: MapFrame | undefined
  let map: Map | undefined
  let startup: ReturnType<typeof setTimeout> | undefined
  let camera: CameraOptions | undefined
  let stopRendering = false
  let failed = false
  let destroyed = false

  function removeMap() {
    if (startup !== undefined) clearTimeout(startup)
    startup = undefined
    map?.remove()
    map = undefined
    viewport.hidden = true
  }

  function fallback(message: string, canRetry: boolean) {
    removeMap()
    failed = true
    status.textContent = message
    retry.hidden = !canRetry
  }

  function showMap() {
    if (!frame || map || stopRendering || failed || destroyed) return
    if (!key) {
      fallback('Background map unavailable. Use the zone and GPS information below.', false)
      return
    }
    const bounds = ringBounds(circleRing(frame.center, frame.current.radiusM))
    if (bounds[0][1] <= -85.05 || bounds[1][1] >= 85.05) {
      fallback('Background map unavailable at this latitude. Use the zone and GPS information below.', false)
      return
    }
    status.textContent = 'Loading map…'
    retry.hidden = true
    viewport.hidden = false
    if (!logoImage.hasAttribute('src')) logoImage.src = 'https://api.maptiler.com/resources/logo.svg'
    try {
      const active = new Map({
        container: canvas,
        style: `https://api.maptiler.com/maps/streets-v4/style.json?key=${encodeURIComponent(key)}`,
        ...(camera ?? { bounds,
          fitBoundsOptions: { padding: 28, animate: false } }),
        attributionControl: { compact: false, customAttribution: attribution },
        pitchWithRotate: false,
        dragRotate: false,
        touchPitch: false,
      })
      map = active
      startup = setTimeout(() => fallback('The map did not load. Use the zone and GPS information below.', true), 12_000)
      active.on('load', () => {
        if (map !== active || !frame) return
        if (startup !== undefined) clearTimeout(startup)
        startup = undefined
        addZones(active, frame)
        status.textContent = ''
      })
      active.on('error', () => {
        if (map !== active) return
        if (startup !== undefined) {
          fallback('The map could not load. Use the zone and GPS information below.', true)
        } else {
          status.textContent = 'Some map data is unavailable. The zone and GPS information are still available.'
          retry.hidden = false
        }
      })
      active.on('webglcontextlost', () => {
        if (map === active) fallback('Map rendering was interrupted. Use the zone and GPS information below.', true)
      })
    } catch {
      fallback('Map rendering is unavailable on this device. Use the zone and GPS information below.', true)
    }
  }

  function retryMap() {
    removeMap()
    failed = false
    showMap()
  }
  retry.addEventListener('click', retryMap)

  function render(view: MapFrame) {
    if (destroyed) return
    const reframe = frame && (frame.center.lat !== view.center.lat || frame.center.lng !== view.center.lng
      || view.current.radiusM > frame.current.radiusM)
    frame = view
    if (reframe) {
      camera = undefined
      failed = false
      const bounds = ringBounds(circleRing(view.center, view.current.radiusM))
      if (bounds[0][1] <= -85.05 || bounds[1][1] >= 85.05) removeMap()
      else map?.fitBounds(bounds, { padding: 28, animate: false })
    }
    if (stopRendering) return
    current.textContent = `Current zone · ${view.current.radiusM} m radius${view.current.boundary ? ' with park boundary' : ''}`
    next.hidden = !view.next
    next.textContent = view.next
      ? `Next zone · ${view.next.radiusM} m radius${view.next.boundary ? ' with park boundary' : ''}` : ''
    const edge = boundaryGuidance(view)
    guidance.textContent = !edge ? 'Waiting for GPS to estimate your distance to the boundary.'
      : edge.relation === 'uncertain' ? 'GPS accuracy overlaps the boundary. Move inward.'
      : `Approximately ${edge.distanceM} m ${edge.relation} the current boundary.`
    map?.getSource<GeoJSONSource>(sourceId)?.setData(mapData(view))
    showMap()
  }

  return {
    render,
    pause() {
      if (destroyed || stopRendering) return
      stopRendering = true
      summary.hidden = true
      if (map) camera = { center: map.getCenter(), zoom: map.getZoom(), bearing: map.getBearing(), pitch: map.getPitch() }
      removeMap()
    },
    resume() {
      if (destroyed || !stopRendering) return
      stopRendering = false
      failed = false
      summary.hidden = false
      if (frame) render(frame)
    },
    destroy() {
      destroyed = true
      removeMap()
      retry.removeEventListener('click', retryMap)
      viewport.remove()
      summary.remove()
      frame = undefined
    },
  }
}
