// Collects numbers during a run and turns them into the measures of the capacity budget in plan.md.
import type { Propagation } from './ledger'

/** Budgeted games, or the extra small lobby that is pushed over its limits on purpose. */
export type Group = 'game' | 'pressure'

export interface RequestRecord {
  stage: string
  group: Group
  name: string
  /** Milliseconds from sending to the last byte, without the simulated network delay. */
  ms: number
  /** Sent within three seconds after a deadline of its game. */
  burst: boolean
  /** When it was sent, in milliseconds. */
  at: number
  /** The game of a heartbeat, and whether that game had already passed a deadline. */
  beat: { game: string; afterDeadline: boolean } | null
  /** An error code of the game, or a failure of the service. */
  result: 'ok' | 'refused' | 'failed' | 'cut'
  code: string
  requestBytes: number
  requestHeaderBytes: number
  responseBytes: number
  responseHeaderBytes: number
}

/** One wait for a database lock, as last seen by the sampler. */
export interface LockWait { ms: number; type: string }

export interface Percentiles { count: number; mean: number; p50: number; p95: number; p99: number; max: number }

const round = (value: number) => Math.round(value * 10) / 10

/** Nearest rank, so that every reported value was really observed. */
export function percentiles(values: readonly number[]): Percentiles | null {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const rank = (share: number) => round(sorted[Math.max(0, Math.ceil(share * sorted.length) - 1)]!)
  return {
    count: sorted.length,
    mean: round(sorted.reduce((sum, value) => sum + value, 0) / sorted.length),
    p50: rank(0.5), p95: rank(0.95), p99: rank(0.99), max: rank(1),
  }
}

/**
 * Waits shorter than the sampling interval can be missed, and a wait can last one interval longer than its
 * last sighting. So add one interval to every sighting and count every other request as one interval.
 * The result is an upper bound.
 */
export function lockWaitBound(waits: readonly LockWait[], requests: number, intervalMs: number) {
  const seen = waits.map(({ ms }) => ms + intervalMs)
  const unseen = Math.max(0, requests - seen.length)
  return percentiles([...seen, ...Array<number>(unseen).fill(intervalMs)])
}

/**
 * How much the phones of one game ask at the same moment: the average share of the other phones that send a
 * heartbeat within 150 ms of any heartbeat. Phones spread evenly over a 3 s cycle would give 10%.
 */
export function heartbeatOverlap(requests: readonly RequestRecord[], players: number, afterDeadline: boolean) {
  const games = new Map<string, number[]>()
  for (const { at, beat } of requests) {
    if (beat?.afterDeadline === afterDeadline) {
      const times = games.get(beat.game)
      if (times) times.push(at)
      else games.set(beat.game, [at])
    }
  }
  let beats = 0
  let near = 0
  for (const times of games.values()) {
    times.sort((a, b) => a - b)
    let from = 0
    let to = 0
    for (const time of times) {
      while (times[from]! < time - 150) from++
      while (to < times.length && times[to]! <= time + 150) to++
      beats++
      near += to - from - 1
    }
  }
  return beats && players > 1 ? round(100 * near / beats / (players - 1)) : null
}

export interface StageNumbers {
  requests: RequestRecord[]
  propagation: Propagation[]
  waits: LockWait[]
  lockSampleMs: number | null
  minutes: number
  matches: number
  players: number
}

const mean = (values: number[]) => values.length ? round(values.reduce((sum, value) => sum + value, 0) / values.length) : 0

export function summarize({ requests, propagation, waits, lockSampleMs, minutes, matches, players }: StageNumbers) {
  const game = requests.filter(({ group }) => group === 'game')
  // A connection that this run cut by itself says nothing about the service.
  const answered = game.filter(({ result }) => result !== 'cut')
  const times = (keep: (record: RequestRecord) => boolean) => percentiles(answered.filter(keep).map(({ ms }) => ms))
  const syncs = answered.filter(({ name }) => name === 'sync_v1')
  const failed = answered.filter(({ result }) => result === 'failed')
  const codes: Record<string, number> = {}
  for (const { name, result, code } of requests.filter(({ result }) => result === 'refused' || result === 'failed')) {
    const label = `${name} ${result} ${code}`
    codes[label] = (codes[label] ?? 0) + 1
  }
  const visible = propagation.filter(({ kind }) => kind !== 'reveal')
  const total = (field: 'requestBytes' | 'requestHeaderBytes' | 'responseBytes' | 'responseHeaderBytes') =>
    answered.reduce((sum, record) => sum + record[field], 0)
  return {
    minutes: round(minutes),
    matches,
    requests: {
      total: answered.length,
      perSecond: round(answered.length / Math.max(1, minutes * 60)),
      perMatch: matches ? Math.round(answered.length / matches) : null,
      byName: Object.fromEntries([...new Set(answered.map(({ name }) => name))].sort()
        .map(name => [name, answered.filter(record => record.name === name).length])),
      cutByTheRun: game.length - answered.length,
    },
    latencyMs: {
      sync: times(({ name }) => name === 'sync_v1'),
      syncAfterDeadline: times(({ name, burst }) => name === 'sync_v1' && burst),
      commands: times(({ name }) => name !== 'sync_v1'),
      start: times(({ name }) => name === 'start_match_v1'),
    },
    heartbeatOverlapPercent: {
      ifSpreadEvenly: 10,
      beforeFirstDeadline: heartbeatOverlap(answered, players, false),
      afterFirstDeadline: heartbeatOverlap(answered, players, true),
    },
    failures: {
      unexpected: failed.length,
      share: answered.length ? failed.length / answered.length : null,
      timeouts: failed.filter(({ code }) => code === 'timeout').length,
      serverErrors: failed.filter(({ code }) => /^5\d\d$/.test(code)).length,
      ruleRefusals: answered.filter(({ result }) => result === 'refused').length,
      codes,
    },
    propagationMs: {
      visibleChange: percentiles(visible.map(({ ms }) => ms)),
      elimination: percentiles(visible.filter(({ kind }) => kind === 'elimination').map(({ ms }) => ms)),
      phase: percentiles(visible.filter(({ kind }) => kind === 'phase').map(({ ms }) => ms)),
      lobby: percentiles(visible.filter(({ kind }) => kind === 'lobby').map(({ ms }) => ms)),
      reveal: percentiles(propagation.filter(({ kind }) => kind === 'reveal').map(({ ms }) => ms)),
    },
    bytes: {
      meanRequestBody: mean(answered.map(record => record.requestBytes)),
      meanRequestHeaders: mean(answered.map(record => record.requestHeaderBytes)),
      meanResponseBody: mean(answered.map(record => record.responseBytes)),
      meanResponseHeaders: mean(answered.map(record => record.responseHeaderBytes)),
      meanSyncResponseBody: mean(syncs.map(record => record.responseBytes)),
      sentPerMatch: matches ? Math.round((total('requestBytes') + total('requestHeaderBytes')) / matches) : null,
      receivedPerMatch: matches ? Math.round((total('responseBytes') + total('responseHeaderBytes')) / matches) : null,
    },
    lockWaitMs: lockSampleMs === null ? null : {
      sampledEveryMs: lockSampleMs,
      upperBound: lockWaitBound(waits, answered.length, lockSampleMs),
      seen: percentiles(waits.map(({ ms }) => ms)),
      byType: Object.fromEntries([...new Set(waits.map(({ type }) => type))].sort()
        .map(type => [type, waits.filter(wait => wait.type === type).length])),
    },
  }
}

export type StageSummary = ReturnType<typeof summarize>
