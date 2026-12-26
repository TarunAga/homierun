import { boxReachM, computeSchedule, defaultTiming, parkOutlineSchema, settingsSchema, type Settings } from '../contracts'
import { boundaryGuidance, unwrapLng } from '../map/geometry'

export interface Draft {
  lat: string
  lng: string
  startRadiusM: string
  shrinkPct: string
  catchM: string
  taggerCount: string
  roundSeconds: string[]
  dispersalSeconds: string
  /** One per transition. Blank means the automatic walking allowance. */
  breakSeconds: string[]
  /** One "latitude, longitude" corner per line. Blank means a plain circle. */
  outline: string
  /** One "latitude, longitude" mystery box per line. Blank means none. */
  boxes: string
  snitch: boolean
  taunt: boolean
}
export type Errors = Partial<Record<string, string>>
export type Point = { lat: number, lng: number }

export const defaultDraft: Draft = {
  lat: '', lng: '',
  startRadiusM: String(defaultTiming.startRadiusM),
  shrinkPct: String(defaultTiming.shrinkPct),
  catchM: '25',
  taggerCount: '1',
  roundSeconds: defaultTiming.roundSeconds.map(String),
  dispersalSeconds: String(defaultTiming.dispersalSeconds),
  breakSeconds: ['', '', '', ''],
  outline: '',
  boxes: '',
  snitch: false,
  taunt: false,
}

export function draftFrom(settings: Settings): Draft {
  return {
    lat: String(settings.center.lat),
    lng: String(settings.center.lng),
    startRadiusM: String(settings.startRadiusM),
    shrinkPct: String(settings.shrinkPct),
    catchM: String(settings.catchM),
    taggerCount: String(settings.taggerCount),
    roundSeconds: settings.roundSeconds.map(String),
    dispersalSeconds: String(settings.dispersalSeconds),
    breakSeconds: settings.roundSeconds.slice(1).map((_, i) => String(settings.breakSeconds?.[i] ?? '')),
    outline: formatPoints(settings.parkOutline?.coordinates[0].slice(0, -1)
      .map(([lng, lat]) => ({ lat, lng })) ?? []),
    boxes: formatPoints(settings.mysteryBoxes ?? []),
    snitch: settings.snitch ?? false,
    taunt: settings.taunt ?? false,
  }
}

export function setRounds(draft: Draft, roundSeconds: string[]): Draft {
  return {
    ...draft, roundSeconds,
    breakSeconds: roundSeconds.slice(1).map((_, i) => draft.breakSeconds[i] ?? ''),
  }
}

/** Takes the removed round's own break with it. The last round takes the break before it. */
export function removeRound(draft: Draft, at: number): Draft {
  const gone = Math.min(at, draft.breakSeconds.length - 1)
  return {
    ...draft,
    roundSeconds: draft.roundSeconds.filter((_, i) => i !== at),
    breakSeconds: draft.breakSeconds.filter((_, i) => i !== gone),
  }
}

export function formatPoints(points: Point[]) {
  return points.map(({ lat, lng }) => `${Number(lat.toFixed(6))}, ${Number(lng.toFixed(6))}`).join('\n')
}

/** Returns null when a line is not a latitude, longitude pair on Earth. */
export function parsePoints(text: string): Point[] | null {
  const points: Point[] = []
  for (const line of text.split('\n').map(value => value.trim()).filter(Boolean)) {
    const parts = line.split(/[\s,]+/).filter(Boolean)
    const [lat, lng] = parts.map(Number)
    if (parts.length !== 2 || !Number.isFinite(lat) || !Number.isFinite(lng)
      || Math.abs(lat!) > 90 || Math.abs(lng!) > 180) return null
    points.push({ lat: lat!, lng: lng! })
  }
  return points
}

type XY = readonly [number, number]
const metersPerDegree = 111_195

/** Local east/north metres around the centre, for drawing and simple shape checks. */
export function toMeters(center: Point, point: Point): XY {
  return [
    (unwrapLng(point.lng, center.lng) - center.lng) * metersPerDegree * Math.cos(center.lat * Math.PI / 180),
    (point.lat - center.lat) * metersPerDegree,
  ]
}

export function fromMeters(center: Point, [east, north]: XY): Point {
  const scale = metersPerDegree * Math.max(0.01, Math.cos(center.lat * Math.PI / 180))
  const lng = center.lng + east / scale
  return {
    lat: Math.max(-90, Math.min(90, center.lat + north / metersPerDegree)),
    lng: lng > 180 ? lng - 360 : lng < -180 ? lng + 360 : lng,
  }
}

const cross = (a: XY, b: XY, c: XY) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
const onSegment = (a: XY, b: XY, p: XY) => Math.abs(cross(a, b, p)) < 1e-9
  && p[0] >= Math.min(a[0], b[0]) && p[0] <= Math.max(a[0], b[0])
  && p[1] >= Math.min(a[1], b[1]) && p[1] <= Math.max(a[1], b[1])
function touches(a: XY, b: XY, c: XY, d: XY) {
  if (cross(a, b, c) * cross(a, b, d) < 0 && cross(c, d, a) * cross(c, d, b) < 0) return true
  return onSegment(a, b, c) || onSegment(a, b, d) || onSegment(c, d, a) || onSegment(c, d, b)
}

export function selfIntersects(ring: XY[]) {
  const n = ring.length
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const adjacent = j === i + 1 || (i === 0 && j === n - 1)
      if (!adjacent && touches(ring[i]!, ring[(i + 1) % n]!, ring[j]!, ring[(j + 1) % n]!)) return true
    }
  }
  return false
}

function containsOrigin(ring: XY[]) {
  let inside = false
  ring.forEach((a, i) => {
    const b = ring[(i + 1) % ring.length]!
    if ((a[1] > 0) !== (b[1] > 0) && a[0] - a[1] * (b[0] - a[0]) / (b[1] - a[1]) > 0) inside = !inside
  })
  return inside
}

function readOutline(text: string, center: Point | null) {
  if (!text.trim()) return { outline: null }
  const points = parsePoints(text)
  if (!points) return { error: 'Write each corner as “latitude, longitude” on its own line.' }
  const first = points[0]
  const last = points.at(-1)
  if (points.length > 1 && first!.lat === last!.lat && first!.lng === last!.lng) points.pop()
  if (points.length < 3 || points.length > 100) return { error: 'Use between 3 and 100 corners.' }
  const ring = points.map(({ lat, lng }) => [lng, lat] as [number, number])
  const outline = parkOutlineSchema.safeParse({ type: 'Polygon', coordinates: [[...ring, ring[0]!]] })
  if (!outline.success) return { error: 'Each corner must be different.' }
  const flat = points.map(point => toMeters(center ?? points[0]!, point))
  if (selfIntersects(flat)) return { error: 'The outline crosses or touches itself. Trace the edge in order.' }
  if (center && !containsOrigin(flat)) return { error: 'The centre must be inside the park outline.' }
  return { outline: outline.data }
}

function readBoxes(text: string) {
  if (!text.trim()) return {}
  const boxes = parsePoints(text)
  if (!boxes) return { error: 'Write each box as “latitude, longitude” on its own line.' }
  return boxes.length > 10 ? { error: 'Use at most 10 boxes.' } : { boxes }
}

/**
 * A box near the edge would lure players out of the zone. The server decides, on a more exact globe. The extra half
 * percent of the radius keeps this check the stricter one, so that nobody gets stuck on a box it calls fine.
 */
function misplacedBox({ center, startRadiusM, parkOutline, mysteryBoxes = [] }: Settings) {
  const accuracyM = boxReachM + startRadiusM * 0.005
  const zones = [null, ...(parkOutline ? [parkOutline] : [])]
  const at = mysteryBoxes.findIndex(box => zones.some(boundary => boundaryGuidance({
    center, current: { radiusM: startRadiusM, boundary }, next: null, position: { ...box, accuracyM },
  })?.relation !== 'inside'))
  return at < 0 ? undefined : `Box ${at + 1} is too close to the edge of the first zone. Move it at least ${Math.ceil(accuracyM)} m inside.`
}

const limits: Record<string, string> = {
  'center.lat': 'Enter a latitude from -90 to 90.',
  'center.lng': 'Enter a longitude from -180 to 180.',
  startRadiusM: 'Start radius must be 100 to 3,000 m.',
  shrinkPct: 'Shrink must be a whole number from 5 to 30%.',
  catchM: 'Catch distance must be a whole number from 15 to 100 m.',
  taggerCount: 'Taggers must be a whole number from 1 to 19.',
  dispersalSeconds: 'Head start must be a whole number from 15 to 900 seconds.',
}

function constraint(path: PropertyKey[], custom: boolean, message: string) {
  const [field] = path
  if (custom) return message
  if (field === 'roundSeconds') {
    return path.length > 1 ? 'Each round must be a whole number from 30 to 900 seconds.' : 'Use 1 to 10 rounds.'
  }
  if (field === 'breakSeconds') return 'A break must be a whole number from 15 to 1,800 seconds, or blank.'
  return limits[path.join('.')] ?? message
}

const number = (value: string) => value.trim() === '' ? Number.NaN : Number(value)

export function validateDraft(draft: Draft): { settings: Settings | null, errors: Errors } {
  const errors: Errors = {}
  const center = { lat: number(draft.lat), lng: number(draft.lng) }
  const usable = Math.abs(center.lat) <= 90 && Math.abs(center.lng) <= 180
  const park = readOutline(draft.outline, usable ? center : null)
  if (park.error) errors.parkOutline = park.error
  const placed = readBoxes(draft.boxes)
  if (placed.error) errors.mysteryBoxes = placed.error
  const result = settingsSchema.safeParse({
    center,
    startRadiusM: number(draft.startRadiusM),
    parkOutline: park.outline ?? null,
    shrinkPct: number(draft.shrinkPct),
    catchM: number(draft.catchM),
    taggerCount: number(draft.taggerCount),
    roundSeconds: draft.roundSeconds.map(number),
    dispersalSeconds: number(draft.dispersalSeconds),
    breakSeconds: draft.breakSeconds.map(value => value.trim() === '' ? null : Number(value)),
    ...(placed.boxes && { mysteryBoxes: placed.boxes }),
    ...(draft.snitch && { snitch: true }),
    ...(draft.taunt && { taunt: true }),
  })
  if (!result.success) {
    for (const issue of result.error.issues) {
      errors[issue.path.join('.')] ??= constraint(issue.path, issue.code === 'custom', issue.message)
    }
  }
  const misplaced = result.success ? misplacedBox(result.data) : undefined
  if (misplaced) errors.mysteryBoxes ??= misplaced
  return { settings: result.success && !park.error && !errors.mysteryBoxes ? result.data : null, errors }
}

/** Automatic break for each transition, when the numbers allow a schedule. */
export function automaticBreaks(draft: Draft): (number | null)[] {
  const radius = number(draft.startRadiusM)
  const shrink = number(draft.shrinkPct)
  if (!(radius >= 100 && radius <= 3000) || !Number.isInteger(shrink) || shrink < 5 || shrink > 30) {
    return draft.breakSeconds.map(() => null)
  }
  return computeSchedule({ startRadiusM: radius, shrinkPct: shrink, roundSeconds: draft.roundSeconds.map(() => 60) })
    .rounds.slice(0, -1).map(round => round.minBreakSeconds)
}

export function duration(seconds: number) {
  const minutes = Math.floor(seconds / 60)
  const rest = seconds % 60
  return [minutes ? `${minutes} min` : '', rest || !minutes ? `${rest} s` : ''].filter(Boolean).join(' ')
}
