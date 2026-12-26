import type { MapView } from '../contracts'

export type MapFrame = Parameters<MapView['render']>[0]
type Point = MapFrame['center']
type LngLat = [number, number]
const earthRadiusM = 6_371_008.8
const radians = Math.PI / 180
const normalizeLng = (lng: number) => ((lng + 180) % 360 + 360) % 360 - 180
export function unwrapLng(lng: number, center: number) {
  return Math.abs(lng - center) <= 180 ? lng : center + normalizeLng(lng - center)
}

export function circleRing(center: Point, radiusM: number, anchor = center.lng): LngLat[] {
  const distance = radiusM / earthRadiusM
  const lat = center.lat * radians
  const lng = center.lng * radians
  const ring: LngLat[] = []
  for (let i = 0; i < 96; i++) {
    const bearing = i * 2 * Math.PI / 96
    const destinationLat = Math.asin(Math.sin(lat) * Math.cos(distance)
      + Math.cos(lat) * Math.sin(distance) * Math.cos(bearing))
    const destinationLng = lng + Math.atan2(Math.sin(bearing) * Math.sin(distance) * Math.cos(lat),
      Math.cos(distance) - Math.sin(lat) * Math.sin(destinationLat))
    ring.push([unwrapLng(destinationLng / radians, anchor), destinationLat / radians])
  }
  return [...ring, ring[0]!]
}

export function zoneRing(center: Point, zone: MapFrame['current']): LngLat[] {
  return zone.boundary?.coordinates[0].map(([lng, lat]) => [unwrapLng(lng, center.lng), lat])
    ?? circleRing(center, zone.radiusM)
}

export function ringBounds(ring: LngLat[]): [LngLat, LngLat] {
  const lats = ring.map(([, lat]) => lat)
  const lngs = ring.map(([lng]) => lng)
  return [[Math.min(...lngs), Math.min(...lats)], [Math.max(...lngs), Math.max(...lats)]]
}

export function distanceM(from: Point, to: Point) {
  const dLat = (to.lat - from.lat) * radians
  const dLng = normalizeLng(to.lng - from.lng) * radians
  const separation = Math.sin(dLat / 2) ** 2
    + Math.cos(from.lat * radians) * Math.cos(to.lat * radians) * Math.sin(dLng / 2) ** 2
  return 2 * Math.asin(Math.sqrt(Math.min(1, separation))) * earthRadiusM
}

function polygonMarginM(point: Point, ring: LngLat[], anchor: number) {
  // For a nearby park edge, project longitude and latitude differences into local meters.
  // Unwrap around the center first so one continuous edge is used at the antimeridian.
  const lng = unwrapLng(point.lng, anchor)
  const scale = radians * earthRadiusM
  const projection = ring.map(([x, y]) => [
    (x - lng) * scale * Math.cos(point.lat * radians), (y - point.lat) * scale,
  ] as const)
  let inside = false
  let nearest = Number.POSITIVE_INFINITY
  for (let i = 1; i < projection.length; i++) {
    const [ax, ay] = projection[i - 1]!
    const [bx, by] = projection[i]!
    const dx = bx - ax
    const dy = by - ay
    const lengthSquared = dx ** 2 + dy ** 2
    const t = lengthSquared > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / lengthSquared)) : 0
    nearest = Math.min(nearest, Math.hypot(ax + t * dx, ay + t * dy))
    if ((ay > 0) !== (by > 0) && ax - ay * dx / dy > 0) inside = !inside
  }
  return inside ? nearest : -nearest
}

export function boundaryGuidance({ center, current, position }: MapFrame) {
  if (!position) return null
  const margin = current.boundary
    ? polygonMarginM(position, zoneRing(center, current), center.lng)
    : current.radiusM - distanceM(center, position)
  return {
    distanceM: Math.round(Math.abs(margin)),
    relation: margin >= position.accuracyM ? 'inside'
      : margin < -position.accuracyM ? 'outside' : 'uncertain',
  } as const
}
