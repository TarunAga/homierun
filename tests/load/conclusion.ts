// What a run is allowed to claim. Only this file decides on the overall wording and the exit code.
import { verdict, type Check } from './budget'

/** T12 also asks for these. No load run on one computer can show them. */
export const unmeasured = [
  'Browser cost on phones: processor, memory and battery',
  'Map tile requests',
  'Signup rate against hosted limits and Turnstile',
  'Hosted latency, plan limits, connection pool and network egress',
  'GPS detection latency: synthetic readings have no sensor delay or error',
]

export interface Finish {
  mode: string
  checks: readonly Check[]
  complete: boolean
  problems: number
  /** Why this run is no evidence, whatever its numbers. */
  reasons: readonly string[]
}

export type Outcome = 'missed' | 'incomplete' | 'provisional' | 'load part of T12 met'

export function conclude({ mode, checks, complete, problems, reasons }: Finish): { outcome: Outcome; code: number } {
  const judged = complete && !problems ? verdict(checks) : 'missed'
  if (judged === 'missed') return { outcome: 'missed', code: 1 }
  if (judged === 'incomplete') return { outcome: 'incomplete', code: 3 }
  // Short runs only have to prove the runner. A full run that is no evidence did not do its job.
  if (mode !== 'full') return { outcome: 'provisional', code: 0 }
  return reasons.length ? { outcome: 'provisional', code: 3 } : { outcome: 'load part of T12 met', code: 0 }
}

/** Reasons that turn any run into a provisional one. */
export function provisionalReasons({ mode, busyPercent, changes, hidden }:
{ mode: string; busyPercent: number; changes: string; hidden: readonly string[] }) {
  return [
    ...mode === 'full' ? [] : ['A short run only proves the runner.'],
    ...busyPercent > 25 ? [`The computer was ${busyPercent}% busy before the run. At most 25% is allowed.`] : [],
    ...changes ? ['The checkout has local changes.'] : [],
    ...hidden.map(file => `${file} differs from the commit, and git status hides it.`),
  ]
}

/**
 * git status says nothing about files marked skip-worktree. A local project ID and ports are expected in the
 * Supabase configuration. Anything else there, such as another limit, would change the result.
 */
export function configDiffers(committed: string, used: string) {
  const plain = (text: string) => text.replaceAll('\r\n', '\n').trim()
    .replace(/^project_id = .*$/m, '').replace(/^(shadow_)?port = \d+$/gm, '')
  return plain(committed) !== plain(used)
}
