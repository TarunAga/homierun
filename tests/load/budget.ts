// The capacity budget from plan.md, and bounds of the runner's own that keep a hollow run from passing.
// A number that was not measured, or from too few samples, never counts as met.
import type { Percentiles, StageSummary } from './metrics'

export interface Check {
  stage: string
  measure: string
  target: string
  observed: string
  status: 'met' | 'missed' | 'not measured'
  /** The runner's own limits are not requirements of the plan. */
  source: 'plan.md' | 'runner'
}

export interface StageFacts {
  name: string
  summary: StageSummary
  minMinutes: number
  lobbies: number
  players: number
  violations: number
  /** Games that were given up. */
  failedGames: number
  /** Player seconds of all games, from the start to the end. */
  playerSeconds: number
  /** How many refusals the shipped client is known to cause: see predictRefusals. */
  predictedRefusals: number
  /** Scenario name to whether it really happened. */
  scenarios: Record<string, boolean>
  /** Alerts of game.health() during the stage, or null if the database was out of reach. */
  alerts: string[] | null
  /** Runs of the minute job, or null if they could not be read. */
  jobs: { runs: number; failed: number; slowestMs: number | null } | null
  /** 99th percentile of the load generator's own delay. */
  clientDelayMs: number | null
}

/**
 * Each phone names the old round once at the end of every active round, and everyone but the leader still sends
 * a waiting-room reading when the match starts. The contract answers both with PHASE_CHANGED.
 */
export const predictRefusals = (players: number, rounds: number) => players * rounds + players - 1

export function judge(facts: StageFacts): Check[] {
  const { name: stage, summary, players, lobbies } = facts
  const checks: Check[] = []

  type Limit = { unit?: string; inclusive?: boolean; source?: Check['source'] }
  function limit(measure: string, observed: number | null | undefined, max: number,
    { unit = '', inclusive = false, source = 'plan.md' }: Limit = {}) {
    const known = observed !== null && observed !== undefined && Number.isFinite(observed)
    checks.push({
      stage, measure, source, target: `${inclusive ? 'at most' : 'below'} ${max}${unit}`,
      observed: known ? `${Math.ceil(observed * 1000 - 1e-6) / 1000}${unit}` : 'none',
      status: !known ? 'not measured' : (inclusive ? observed <= max : observed < max) ? 'met' : 'missed',
    })
  }
  /** A percentile counts only with enough samples behind it. */
  function timing(measure: string, values: Percentiles | null | undefined, part: 'p95' | 'p99', max: number, floor: number,
    inclusive = false) {
    const enough = (values?.count ?? 0) >= floor
    limit(measure, enough ? values![part] : null, max, { unit: ' ms', inclusive })
    if (!enough) checks.at(-1)!.observed = `only ${values?.count ?? 0} of at least ${floor} samples`
  }
  function own(measure: string, target: string, observed: number | null, fits: (value: number) => boolean, unit = '') {
    checks.push({
      stage, measure, target, source: 'runner', observed: observed === null ? 'none' : `${observed}${unit}`,
      status: observed === null ? 'not measured' : fits(observed) ? 'met' : 'missed',
    })
  }

  const { latencyMs, failures, propagationMs, lockWaitMs, windows, cadence } = summary
  // Nine tenths of one heartbeat every three seconds for as long as the games lasted.
  const beats = Math.ceil(facts.playerSeconds / 3 * 0.9)
  const everyone = players * lobbies
  timing('Sync latency, p95', latencyMs.sync, 'p95', 750, Math.max(100, beats))
  timing('Sync latency, p99', latencyMs.sync, 'p99', 2000, Math.max(100, beats))
  timing('Sync latency right after deadlines, p95', latencyMs.syncAfterDeadline, 'p95', 750, everyone)
  timing('Sync latency right after deadlines, p99', latencyMs.syncAfterDeadline, 'p99', 2000, everyone)
  timing('Database lock wait, p95 upper bound', lockWaitMs?.upperBound, 'p95', 100, Math.max(100, beats))
  limit('Unexpected failures', failures.share === null ? null : failures.share * 100, 1, { unit: '%' })
  // Judge each kind by itself. The many quick changes of the waiting room would hide a slow elimination.
  timing('Elimination on other phones, p95', propagationMs.elimination, 'p95', 5000,
    Math.max(players >= 20 ? 20 : 5, Math.ceil((players - 1) * lobbies * 0.5)), true)
  timing('Change of phase on other phones, p95', propagationMs.phase, 'p95', 5000, Math.ceil(everyone * 1.5), true)
  timing('Waiting room on other phones, p95', propagationMs.lobby, 'p95', 5000, everyone, true)
  timing('Reveal after its deadline, p95', propagationMs.reveal, 'p95', 2000, Math.ceil(everyone * 0.8), true)
  if (facts.minMinutes >= 5) {
    // The incident rule of the plan: five minutes with at least 100 requests.
    limit('Unexpected failures, worst 5 minutes', windows && windows.worstFailureShare * 100, 1, { unit: '%', inclusive: true })
    limit('Sync latency p95, worst 5 minutes', windows?.worstSyncP95, 750, { unit: ' ms' })
  }
  limit('Correctness violations', facts.violations, 0, { inclusive: true })
  limit('Database health alerts', facts.alerts?.length, 0, { inclusive: true })

  own('Games given up', '0', facts.failedGames, value => value === 0)
  own('Failed minute jobs', '0', facts.jobs?.runs ? facts.jobs.failed : null, value => value === 0)
  // W10 raises its own alert at 15 seconds.
  limit('Slowest minute job', facts.jobs?.slowestMs, 15000, { unit: ' ms', inclusive: true, source: 'runner' })
  own('Typical time between heartbeats', '2,900 to 3,200 ms', cadence?.p50 ?? null, value => value >= 2900 && value <= 3200, ' ms')
  own('Long time between heartbeats, p95', 'at most 3,500 ms', cadence?.p95 ?? null, value => value <= 3500, ' ms')
  // A tenth more than the known ones, plus a few for phones that lose their connection.
  const most = Math.ceil(facts.predictedRefusals * 1.1) + 5
  own('Expected refusals', `at most ${most}, predicted ${facts.predictedRefusals}`, failures.ruleRefusals, value => value <= most)
  // Beyond this the figures describe the load generator and not the service.
  limit('Delay in the load generator, p99', facts.clientDelayMs, 100, { unit: ' ms', source: 'runner' })
  checks.push({
    stage, measure: 'Duration', target: `at least ${facts.minMinutes} min`, observed: `${summary.minutes} min`,
    source: facts.minMinutes >= 30 ? 'plan.md' : 'runner',
    status: summary.minutes >= facts.minMinutes ? 'met' : 'missed',
  })
  for (const [scenario, happened] of Object.entries(facts.scenarios)) {
    checks.push({
      stage, measure: `Scenario: ${scenario}`, target: 'exercised', observed: happened ? 'yes' : 'no',
      source: 'plan.md', status: happened ? 'met' : 'missed',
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
