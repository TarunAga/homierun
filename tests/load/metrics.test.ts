import { describe, expect, it } from 'vitest'
import type { Sampling } from './database'
import { exitCode, judge, verdict, type StageFacts } from './budget'
import { heartbeatOverlap, lockWaitBound, percentiles, summarize, type RequestRecord } from './metrics'

const record = (change: Partial<RequestRecord> = {}): RequestRecord => ({
  stage: 'test', group: 'game', name: 'sync_v1', ms: 20, burst: false, result: 'ok', code: '',
  at: 0, beat: null, requestBytes: 300, requestHeaderBytes: 1000, responseBytes: 150, responseHeaderBytes: 400, ...change,
})
const many = (count: number, change: (index: number) => Partial<RequestRecord>) =>
  Array.from({ length: count }, (_, index) => record(change(index)))

function facts(requests: RequestRecord[], change: Partial<StageFacts> = {}): StageFacts {
  return {
    name: 'test', minMinutes: 1, violations: 0, scenarios: { turnover: true }, alerts: [], slowestJobMs: 20, clientDelayMs: 16,
    summary: summarize({
      requests, sampling: { waits: [], coverage: 1, gaps: [], spanMs: 120_000 }, lockSampleMs: 50, minutes: 2, matches: 1, players: 20,
      propagation: [{ kind: 'elimination', ms: 2900 }, { kind: 'reveal', ms: 100 }],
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
      at: Math.floor(i / 10) * 3000 + offset(i % 10), beat: { game: 'a', afterDeadline: true },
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
    const checks = judge(facts(many(200, () => ({}))))
    expect(checks.filter(({ status }) => status !== 'met')).toEqual([])
    expect(exitCode(verdict(checks))).toBe(0)
  })

  it.each<[string, StageFacts]>([
    ['Sync latency, p95', facts(many(100, i => ({ ms: i < 94 ? 20 : 750 })))],
    ['Sync latency, p99', facts(many(100, i => ({ ms: i < 98 ? 20 : 2000 })))],
    ['Unexpected failures', facts(many(100, i => i ? {} : { result: 'failed', code: 'timeout' }))],
    ['Correctness violations', facts(many(10, () => ({})), { violations: 1 })],
    ['Database health alerts', facts(many(10, () => ({})), { alerts: ['SWEEP_LATE'] })],
    ['Slowest minute job', facts(many(10, () => ({})), { slowestJobMs: 15001 })],
    ['Delay in the load generator, p99', facts(many(10, () => ({})), { clientDelayMs: 100 })],
    ['Duration', facts(many(10, () => ({})), { minMinutes: 30 })],
    ['Scenario: reconnect wave', facts(many(10, () => ({})), { scenarios: { 'reconnect wave': false } })],
  ])('misses on %s', (measure, input) => {
    expect(missed(input)).toContain(measure)
    expect(exitCode(verdict(judge(input)))).toBe(1)
  })

  it('does not count a rule refusal as a failure', () => {
    const input = facts(many(100, i => i % 2 ? {} : { result: 'refused', code: 'PHASE_CHANGED' }))
    expect(missed(input)).toEqual([])
  })

  it('does not pass without a measurement', () => {
    const input = facts(many(10, () => ({})), { alerts: null, clientDelayMs: null })
    expect(verdict(judge(input))).toBe('incomplete')
    expect(exitCode('incomplete')).not.toBe(0)
    expect(verdict([])).toBe('missed')
  })
})
