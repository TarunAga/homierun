import type { Availability } from '../contracts'
import type { LocationEvent } from './browser'

type Mode = 'map' | 'pocket'
type Rejection = Extract<LocationEvent, { kind: 'rejected' }>['reason']
const maxSamples = 1_800

function samples() {
  const values: number[] = []
  let count = 0
  return {
    add(value: number) {
      values[count % maxSamples] = value
      count += 1
    },
    summary() {
      const sorted = [...values].sort((a, b) => a - b)
      return {
        count: sorted.length,
        median: sorted[Math.ceil(sorted.length * .5) - 1] ?? null,
        p95: sorted[Math.ceil(sorted.length * .95) - 1] ?? null,
      }
    },
  }
}

function measurement() {
  return {
    fixes: 0,
    weak: 0,
    wakeReleases: 0,
    wakeDenials: 0,
    rejected: { stale: 0, duplicate: 0, invalid: 0 },
    availability: { denied: 0, unavailable: 0, timeout: 0 },
    intervalsMs: samples(),
    accuracyM: samples(),
    recoveryMs: samples(),
  }
}

/** Stores only numerical samples and categories. Current fix coordinates stay in the screen. */
export function createFieldMetrics() {
  const data = { map: measurement(), pocket: measurement() }
  let previousCapture: number | null = null
  let recoveryStart: number | null = null
  let mode: Mode = 'map'
  return {
    changeMode(next: Mode) {
      mode = next
      previousCapture = null
    },
    addFix(captureMs: number, accuracyM: number, accuracyLimitM: number, now: number) {
      const metrics = data[mode]
      metrics.fixes += 1
      metrics.accuracyM.add(accuracyM)
      if (previousCapture !== null) metrics.intervalsMs.add(captureMs - previousCapture)
      previousCapture = captureMs
      if (accuracyM > accuracyLimitM) metrics.weak += 1
      else if (recoveryStart !== null) {
        metrics.recoveryMs.add(now - recoveryStart)
        recoveryStart = null
      }
    },
    reject(reason: Rejection) { data[mode].rejected[reason] += 1 },
    noteAvailability(state: Availability) {
      if (state !== 'available') data[mode].availability[state] += 1
    },
    releaseWake() { data.pocket.wakeReleases += 1 },
    denyWake() { data.pocket.wakeDenials += 1 },
    resume(now: number) { recoveryStart = now },
    summary() {
      const summarize = (metrics: ReturnType<typeof measurement>) => ({
        ...metrics,
        rejected: { ...metrics.rejected },
        availability: { ...metrics.availability },
        intervalsMs: metrics.intervalsMs.summary(),
        accuracyM: metrics.accuracyM.summary(),
        recoveryMs: metrics.recoveryMs.summary(),
      })
      return { map: summarize(data.map), pocket: summarize(data.pocket) }
    },
  }
}
