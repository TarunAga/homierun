import { expect, it } from 'vitest'
import { boundaryGuidance, circleRing, zoneRing, ringBounds } from '../../src/map/geometry'
import type { MapFrame } from '../../src/map/geometry'
import { createFieldMetrics } from '../../src/location/fieldMetrics'

const center = { lng: 179.999, lat: 1 }
const frame: MapFrame = {
  center, current: { radiusM: 200, boundary: null }, next: { radiusM: 170, boundary: null }, position: null,
}
it('builds a closed circle in longitude-first order even across the date line', () => {
  const ring = circleRing(center, 3_000)
  const [[west, south], [east, north]] = ringBounds(ring)
  expect(ring[0]).toEqual(ring.at(-1))
  expect(east).toBeGreaterThan(180)
  expect(east - west).toBeLessThan(.06)
  expect((north + south) / 2).toBeCloseTo(center.lat, 6)
  const across = { lng: -179.999, lat: 1, accuracyM: 5 }
  expect(boundaryGuidance({ ...frame, position: across })).toEqual({ distanceM: 22, relation: 'outside' })
})

it('uses exact server park vertices and estimates accuracy overlap at a nearby clipped edge', () => {
  const zone: MapFrame['current'] = {
    radiusM: 200,
    boundary: { type: 'Polygon', coordinates: [[
      [-.001, -.001], [.001, -.001], [.001, .001], [-.001, .001], [-.001, -.001],
    ]] },
  }
  const inside = { ...frame, center: { lng: 0, lat: 0 }, current: zone, position: { lng: .0009, lat: 0, accuracyM: 5 } }
  expect(zoneRing(inside.center, zone)[0]?.[1]).toBe(-.001)
  expect(boundaryGuidance(inside)).toEqual({ distanceM: 11, relation: 'inside' })
  expect(boundaryGuidance({ ...inside, position: { ...inside.position, accuracyM: 12 } }))
    .toEqual({ distanceM: 11, relation: 'uncertain' })
})

it('keeps trial aggregates by mode and times return to usable GPS after a visibility change', () => {
  const metrics = createFieldMetrics()
  metrics.addFix(1_000, 4, 12.5, 900)
  metrics.addFix(2_000, 13, 12.5, 1_900)
  metrics.reject('stale')
  metrics.changeMode('pocket')
  metrics.resume(2_000)
  metrics.addFix(3_000, 13, 12.5, 2_250)
  metrics.addFix(6_000, 12.5, 12.5, 5_000)
  metrics.releaseWake()
  const result = metrics.summary()
  expect(result.map).toMatchObject({ fixes: 2, weak: 1, rejected: { stale: 1 },
    intervalsMs: { count: 1, median: 1_000, p95: 1_000 } })
  expect(result.pocket).toMatchObject({ fixes: 2, weak: 1, wakeReleases: 1,
    recoveryMs: { count: 1, median: 3_000, p95: 3_000 } })
})
