// The capacity budget from plan.md. A number that was not measured never counts as met.
import type { StageSummary } from './metrics'

export interface Check {
  stage: string
  measure: string
  target: string
  observed: string
  status: 'met' | 'missed' | 'not measured'
}

export interface StageFacts {
  name: string
  summary: StageSummary
  minMinutes: number
  violations: number
  /** Scenario name to whether it really happened. */
  scenarios: Record<string, boolean>
  /** Alerts of game.health() during the stage, or null if the database was out of reach. */
  alerts: string[] | null
  /** The slowest minute job in milliseconds. Null if none was seen. */
  slowestJobMs: number | null
  /** 99th percentile of the load generator's own delay. */
  clientDelayMs: number | null
}

export function judge(facts: StageFacts): Check[] {
  const { name: stage, summary } = facts
  const checks: Check[] = []
  function limit(measure: string, observed: number | null | undefined, max: number, unit: string, inclusive = false) {
    const known = observed !== null && observed !== undefined && Number.isFinite(observed)
    checks.push({
      stage, measure, target: `${inclusive ? 'at most' : 'below'} ${max}${unit}`,
      observed: known ? `${Math.round(observed * 100) / 100}${unit}` : 'none',
      status: !known ? 'not measured' : (inclusive ? observed <= max : observed < max) ? 'met' : 'missed',
    })
  }
  const { latencyMs, failures, propagationMs, lockWaitMs } = summary
  limit('Sync latency, p95', latencyMs.sync?.p95, 750, ' ms')
  limit('Sync latency, p99', latencyMs.sync?.p99, 2000, ' ms')
  limit('Database lock wait, p95 upper bound', lockWaitMs?.upperBound?.p95, 100, ' ms')
  limit('Unexpected failures', failures.share === null ? null : failures.share * 100, 1, '%')
  limit('Visible change on other phones, p95', propagationMs.visibleChange?.p95, 5000, ' ms', true)
  limit('Reveal after its deadline, p95', propagationMs.reveal?.p95, 2000, ' ms', true)
  limit('Correctness violations', facts.violations, 0, '', true)
  limit('Database health alerts', facts.alerts?.length, 0, '', true)
  // The scheduled job must fit well inside its minute. 15 s is where W10 raises its own alert.
  limit('Slowest minute job', facts.slowestJobMs, 15000, ' ms', true)
  // Beyond this the figures describe the load generator and not the service.
  limit('Delay in the load generator, p99', facts.clientDelayMs, 100, ' ms')
  checks.push({
    stage, measure: 'Duration', target: `at least ${facts.minMinutes} min`, observed: `${summary.minutes} min`,
    status: summary.minutes >= facts.minMinutes ? 'met' : 'missed',
  })
  for (const [scenario, happened] of Object.entries(facts.scenarios)) {
    checks.push({
      stage, measure: `Scenario: ${scenario}`, target: 'exercised', observed: happened ? 'yes' : 'no',
      status: happened ? 'met' : 'missed',
    })
  }
  return checks
}

export type Verdict = 'met' | 'missed' | 'incomplete'

export function verdict(checks: readonly Check[]): Verdict {
  if (!checks.length || checks.some(({ status }) => status === 'missed')) return 'missed'
  return checks.every(({ status }) => status === 'met') ? 'met' : 'incomplete'
}

/** Anything other than every budget met ends with a failure, so that automation cannot read it as a pass. */
export const exitCode = (outcome: Verdict) => ({ met: 0, missed: 1, incomplete: 3 })[outcome]
