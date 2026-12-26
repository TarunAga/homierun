import { describe, expect, it } from 'vitest'
import type { Sampling } from './database'
import { judge, predictRefusals, verdict, type StageFacts } from './budget'
import type { Propagation } from './ledger'
import { heartbeatOverlap, lockWaitBound, percentiles, summarize, worstWindows, type RequestRecord } from './metrics'

const record = (change: Partial<RequestRecord> = {}): RequestRecord => ({
  stage: 'test', group: 'game', name: 'sync_v1', ms: 20, burst: false, result: 'ok', code: '',
  at: 0, beat: null, requestBytes: 300, requestHeaderBytes: 1000, responseBytes: 150, responseHeaderBytes: 400, ...change,
})
const many = (count: number, change: (index: number) => Partial<RequestRecord>) =>
  Array.from({ length: count }, (_, index) => record(change(index)))

const beats = (phone: number, stepMs = 3000, offset = phone * 100) => many(34, i => ({
  at: offset + i * stepMs, beat: { game: 'a', phone, afterDeadline: true }, burst: i % 10 === 0,
}))
/** Five phones that each send a heartbeat every three seconds for 100 seconds. */
const healthy = (change: (index: number) => Partial<RequestRecord> = () => ({})) =>
  [0, 1, 2, 3, 4].flatMap(phone => beats(phone)).map((item, index) => ({ ...item, ...change(index) }))
const changes = (kind: Propagation['kind'], count: number, ms: number): Propagation[] => many(count, () => ({})).map(() => ({ kind, ms }))

function facts(requests: RequestRecord[], change: Partial<StageFacts> = {}, propagation: Propagation[] = [
  ...changes('elimination', 5, 2900), ...changes('phase', 10, 100), ...changes('lobby', 30, 2900), ...changes('reveal', 5, 100),
]): StageFacts {
  return {
    name: 'test', minMinutes: 1, lobbies: 1, players: 5, violations: 0, failedGames: 0, playerSeconds: 500, predictedRefusals: 14,
    scenarios: { turnover: true }, alerts: [], jobs: { runs: 2, failed: 0, slowestMs: 20 }, clientDelayMs: 16,
    summary: summarize({
      requests, sampling: { waits: [], coverage: 1, gaps: [], spanMs: 120_000 }, lockSampleMs: 50, minutes: 2, matches: 1, players: 5,
      propagation,
    }),
    ...change,
  }
}
const missed = (input: StageFacts) => judge(input).filter(({ status }) => status !== 'met').map(({ measure }) => measure)

describe('numbers', () => {
  it('uses values that were observed', () => {
    expect(percentiles([])).toBeNull()
    expect(percentiles(Array.from({ length: 100 }, (_, i) => 100 - i)))
      .toEqual({ count: 100, mean: 50.5, p50: 50, p95: 95, p99: 99, max: 100 })
  })

  const sampled = (change: Partial<Sampling> = {}): Sampling => ({ waits: [], coverage: 1, gaps: [], spanMs: 60_000, ...change })
  it('never reports lock waits below what sampling can prove', () => {
    expect(lockWaitBound(sampled(), 1000, 50)).toMatchObject({ p95: 75, max: 75 })
    const waits = Array.from({ length: 49 }, () => ({ ms: 400, type: 'tuple' }))
    expect(lockWaitBound(sampled({ waits }), 1000, 50)).toMatchObject({ p95: 75, max: 475 })
    expect(lockWaitBound(sampled({ waits: [...waits, ...waits] }), 1000, 50)).toMatchObject({ p95: 475 })
  })
  it('reports no lock waits when the sampler was dead, slow or blind for a while', () => {
    expect(lockWaitBound(sampled({ coverage: 0 }), 1000, 50)).toBeNull()
    expect(lockWaitBound(sampled({ coverage: 0.89 }), 1000, 50)).toBeNull()
    expect(lockWaitBound(sampled({ gaps: [1001] }), 1000, 50)).toBeNull()
  })
  it('assumes the worst for requests in a gap', () => {
    expect(lockWaitBound(sampled({ gaps: Array<number>(8).fill(500) }), 1000, 50)).toMatchObject({ p95: 575 })
  })

  it('tells phones in step from phones spread over the cycle', () => {
    const beats = (offset: (phone: number) => number) => many(200, i => ({
      at: Math.floor(i / 10) * 3000 + offset(i % 10), beat: { game: 'a', phone: i % 10, afterDeadline: true },
    }))
    expect(heartbeatOverlap(beats(phone => phone * 10), 10, true)).toBe(100)
    expect(heartbeatOverlap(beats(phone => phone * 300), 10, true)).toBe(0)
    expect(heartbeatOverlap(beats(() => 0), 10, false)).toBeNull()
  })

  it('keeps the deliberate overload and cut connections out of the budget', () => {
    const summary = summarize({
      requests: [...many(10, () => ({})), record({ group: 'pressure', ms: 9000, result: 'failed', code: '503' }),
        record({ result: 'cut', ms: 1 })],
      propagation: [], sampling: null, lockSampleMs: 50, minutes: 1, matches: 2, players: 20,
    })
    expect(summary.latencyMs.sync).toMatchObject({ count: 10, max: 20 })
    expect(summary.failures).toMatchObject({ unexpected: 0, share: 0, codes: { 'sync_v1 failed 503': 1 } })
    expect(summary.requests).toMatchObject({ total: 10, perMatch: 5, cutByTheRun: 1 })
    expect(summary.lockWaitMs).toBeNull()
    expect(summary.bytes).toMatchObject({ meanRequestBody: 300, meanResponseBody: 150, sentPerMatch: 6500 })
  })
})

describe('budget', () => {
  it('is met by a healthy stage', () => {
    const checks = judge(facts(healthy()))
    expect(checks.filter(({ status }) => status !== 'met')).toEqual([])
    expect(verdict(checks)).toBe('met')
  })

  it.each<[string, StageFacts]>([
    ['Sync latency, p95', facts(healthy(i => ({ ms: i % 10 ? 20 : 750 })))],
    ['Sync latency, p99', facts(healthy(i => ({ ms: i % 50 ? 20 : 2000 })))],
    ['Sync latency right after deadlines, p95', facts(healthy().map(item => item.burst ? { ...item, ms: 800 } : item))],
    ['Sync latency right after deadlines, p99', facts(healthy().map(item => item.burst ? { ...item, ms: 2000 } : item))],
    ['Unexpected failures', facts(healthy(i => i % 50 ? {} : { result: 'failed', code: 'timeout' }))],
    ['Correctness violations', facts(healthy(), { violations: 1 })],
    ['Database health alerts', facts(healthy(), { alerts: ['SWEEP_LATE'] })],
    ['Games given up', facts(healthy(), { failedGames: 1 })],
    ['Failed minute jobs', facts(healthy(), { jobs: { runs: 2, failed: 1, slowestMs: 20 } })],
    ['Slowest minute job', facts(healthy(), { jobs: { runs: 2, failed: 0, slowestMs: 15001 } })],
    ['Delay in the load generator, p99', facts(healthy(), { clientDelayMs: 100 })],
    ['Duration', facts(healthy(), { minMinutes: 30 })],
    ['Scenario: reconnect wave', facts(healthy(), { scenarios: { 'reconnect wave': false } })],
    ['Typical time between heartbeats', facts([0, 1, 2, 3, 4].flatMap(phone => beats(phone, 1500)))],
    ['Long time between heartbeats, p95', facts(healthy().filter((_, i) => i % 7))],
  ])('misses on %s', (measure, input) => {
    expect(missed(input)).toContain(measure)
    expect(verdict(judge(input))).toBe('missed')
  })

  it('is not carried by the many quick changes of the waiting room', () => {
    const slow = facts(healthy(), {}, [...changes('elimination', 5, 5001), ...changes('phase', 10, 5001),
      ...changes('lobby', 1000, 50), ...changes('reveal', 5, 100)])
    expect(missed(slow)).toEqual(['Elimination on other phones, p95', 'Change of phase on other phones, p95'])
  })

  it('accepts the refusals that are known to happen, and not many more', () => {
    const refused = (count: number) => [...healthy(), ...many(count, () => ({ result: 'refused', code: 'PHASE_CHANGED', name: 'sync_v1' }))]
    expect(predictRefusals(20, 5)).toBe(119)
    expect(missed(facts(refused(14)))).toEqual([])
    expect(missed(facts(refused(22)))).toEqual(['Expected refusals'])
  })

  it('does not pass without a measurement or with too few samples', () => {
    const input = facts(healthy(), { alerts: null, clientDelayMs: null, jobs: null })
    expect(verdict(judge(input))).toBe('incomplete')
    expect(verdict([])).toBe('missed')
    const thin = judge(facts([record()], {}, [{ kind: 'elimination', ms: 1 }, { kind: 'reveal', ms: 1 }]))
    expect(thin.filter(({ measure, source, status }) => source === 'plan.md' && /p9[59]/.test(measure) && status === 'met')).toEqual([])
  })

  it('counts a lock wait that was not measured as such', () => {
    const input = facts(healthy())
    Object.assign(input.summary.lockWaitMs!, { upperBound: null, coverage: 0.23, longestGapMs: 70_000 })
    expect(verdict(judge(input))).toBe('incomplete')
    expect(judge(input).find(({ status }) => status !== 'met')?.observed).toBe('the sampler delivered 23%, longest gap 70000 ms')
  })

  it('finds five bad minutes in a long run', () => {
    const long = many(1800, i => ({ at: i * 1000, ...(i >= 600 && i < 800 && i % 20 === 0 ? { result: 'failed' as const, code: '503' } : {}) }))
    const windows = worstWindows(long)!
    expect(long.filter(({ result }) => result === 'failed').length / long.length).toBeLessThan(0.01)
    expect(windows.worstFailureShare).toBeCloseTo(10 / 300, 2)
    const checks = judge(facts(healthy(), { minMinutes: 5, summary: { ...facts(healthy()).summary, windows } }))
    expect(checks.find(({ measure }) => measure === 'Unexpected failures, worst 5 minutes')?.status).toBe('missed')
    expect(worstWindows(long.slice(0, 200))).toBeNull()
  })

  it('says which limits come from the plan', () => {
    const sources = new Map(judge(facts(healthy(), { minMinutes: 30 })).map(({ measure, source }) => [measure, source]))
    expect(sources.get('Sync latency, p95')).toBe('plan.md')
    expect(sources.get('Expected refusals')).toBe('runner')
    expect(sources.get('Slowest minute job')).toBe('runner')
  })
})
