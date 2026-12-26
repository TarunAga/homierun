// Collects numbers during a run and turns them into the measures of the capacity budget in plan.md.
import type { Sampling } from './database'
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
  beat: { game: string; phone: number; afterDeadline: boolean } | null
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
/** Never rounds a measured time down, which could carry it back under its limit. */
const up = (value: number) => Math.ceil(value * 10 - 1e-6) / 10

/** Nearest rank, so that every reported value was really observed. */
export function percentiles(values: readonly number[]): Percentiles | null {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const rank = (share: number) => up(sorted[Math.max(0, Math.ceil(share * sorted.length) - 1)]!)
  return {
    count: sorted.length,
    mean: round(sorted.reduce((sum, value) => sum + value, 0) / sorted.length),
    p50: rank(0.5), p95: rank(0.95), p99: rank(0.99), max: rank(1),
  }
}

/** Below this share of the expected samples, or with a longer gap, lock waits count as not measured. */
export const sampleLimits = { coverage: 0.9, longestGapMs: 1000 }

/**
 * An upper bound for lock waits, or null when the sampler saw too little. A wait can last until just before the
 * next sample, and a shorter one can be missed. So every request gets at least one and a half intervals, and
 * every sighting that much more. Requests that fell into a longer gap count as waiting for all of it.
 */
export function lockWaitBound({ waits, coverage, gaps, spanMs }: Sampling, requests: number, intervalMs: number) {
  if (coverage < sampleLimits.coverage || gaps.some(gap => gap > sampleLimits.longestGapMs)) return null
  const margin = intervalMs * 1.5
  const seen = waits.map(({ ms }) => ms + margin)
  const blind = gaps.flatMap(gap => Array<number>(Math.ceil(requests * gap / Math.max(1, spanMs))).fill(gap + margin))
  const unseen = Math.max(0, requests - seen.length - blind.length)
  return percentiles([...seen, ...blind, ...Array<number>(unseen).fill(margin)])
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

/** Time between the heartbeats of each phone within one game. */
export function heartbeatIntervals(requests: readonly RequestRecord[]) {
  const last = new Map<string, number>()
  const intervals: number[] = []
  for (const { at, beat } of [...requests].sort((a, b) => a.at - b.at)) {
    if (!beat) continue
    const key = `${beat.game} ${beat.phone}`
    const before = last.get(key)
    if (before !== undefined) intervals.push(at - before)
    last.set(key, at)
  }
  return percentiles(intervals)
}

/** The plan calls five minutes above 1% failures, with at least 100 requests, an incident. Steps of 15 seconds. */
export function worstWindows(requests: readonly RequestRecord[], windowMs = 300_000) {
  const sorted = [...requests].sort((a, b) => a.at - b.at)
  const first = sorted[0]?.at ?? 0
  const last = sorted.at(-1)?.at ?? 0
  let worstFailureShare = -1
  let worstSyncP95 = -1
  for (let from = first; from + windowMs <= last + 1; from += 15_000) {
    const window = sorted.filter(({ at }) => at >= from && at < from + windowMs)
    if (window.length < 100) continue
    worstFailureShare = Math.max(worstFailureShare, window.filter(({ result }) => result === 'failed').length / window.length)
    worstSyncP95 = Math.max(worstSyncP95,
      percentiles(window.filter(({ name }) => name === 'sync_v1').map(({ ms }) => ms))?.p95 ?? -1)
  }
  return worstFailureShare < 0 ? null : { worstFailureShare, worstSyncP95: worstSyncP95 < 0 ? null : worstSyncP95 }
}

export interface StageNumbers {
  requests: RequestRecord[]
  propagation: Propagation[]
  /** Null without a database. */
  sampling: Sampling | null
  lockSampleMs: number
  minutes: number
  matches: number
  players: number
  /** Leaves out what takes long to compute, so that saving halfway does not hold up the phones. */
  brief?: boolean
}

const mean = (values: number[]) => values.length ? round(values.reduce((sum, value) => sum + value, 0) / values.length) : 0

export function summarize({ requests, propagation, sampling, lockSampleMs, minutes, matches, players, brief = false }: StageNumbers) {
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
  const delays = (kind: Propagation['kind']) => percentiles(propagation.filter(change => change.kind === kind).map(({ ms }) => ms))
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
      beforeFirstDeadline: brief ? null : heartbeatOverlap(answered, players, false),
      afterFirstDeadline: brief ? null : heartbeatOverlap(answered, players, true),
    },
    cadence: brief ? null : heartbeatIntervals(game),
    windows: brief ? null : worstWindows(answered),
    failures: {
      unexpected: failed.length,
      share: answered.length ? failed.length / answered.length : null,
      timeouts: failed.filter(({ code }) => code === 'timeout').length,
      serverErrors: failed.filter(({ code }) => /^5\d\d$/.test(code)).length,
      ruleRefusals: answered.filter(({ result }) => result === 'refused').length,
      codes,
    },
    propagationMs: {
      elimination: delays('elimination'), phase: delays('phase'), lobby: delays('lobby'), reveal: delays('reveal'),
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
    lockWaitMs: sampling && {
      sampledEveryMs: lockSampleMs,
      coverage: Math.floor(sampling.coverage * 1000) / 1000,
      longestGapMs: Math.round(Math.max(0, ...sampling.gaps)),
      upperBound: lockWaitBound(sampling, answered.length, lockSampleMs),
      seen: percentiles(sampling.waits.map(({ ms }) => ms)),
      byType: Object.fromEntries([...new Set(sampling.waits.map(({ type }) => type))].sort()
        .map(type => [type, sampling.waits.filter(wait => wait.type === type).length])),
    },
  }
}

export type StageSummary = ReturnType<typeof summarize>
