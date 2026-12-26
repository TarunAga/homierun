import { computeSchedule, type Snapshot } from '../contracts'
import { boundaryGuidance, type MapFrame } from '../map/geometry'

export type LiveSnapshot = Extract<Snapshot, { phase: 'dispersal' | 'active' | 'intermission' }>
export type ViewKind = 'loading' | 'waiting' | 'dispersal' | 'active' | 'intermission' | 'reveal'
  | 'spectator' | 'finished' | 'cancelled'

export function isLive(snapshot: Snapshot | null): snapshot is LiveSnapshot {
  return snapshot?.phase === 'dispersal' || snapshot?.phase === 'active' || snapshot?.phase === 'intermission'
}

/** Roles and outcomes are hidden until round one ends. Nothing may branch on them before that. */
export function isSealed(snapshot: Snapshot) {
  return snapshot.phase === 'dispersal' || (snapshot.phase === 'active' && snapshot.roundIndex === 1)
}

export function isEligible(snapshot: LiveSnapshot) {
  return isSealed(snapshot) || !('eligible' in snapshot) || snapshot.eligible
}

/** Round now being played, or the round that follows the current break. */
export function roundNumber(snapshot: LiveSnapshot) {
  if (snapshot.phase === 'dispersal') return 1
  if (snapshot.phase === 'active') return snapshot.roundIndex
  const { rounds } = computeSchedule(snapshot.settings)
  const index = rounds.findIndex(round => Math.abs(round.radiusM - snapshot.currentZone.radiusM) < 0.001)
  return index < 0 ? null : index + 1
}

export function viewKind(snapshot: Snapshot | null): ViewKind {
  if (!snapshot) return 'loading'
  if (!isLive(snapshot)) return snapshot.phase as 'waiting' | 'finished' | 'cancelled'
  if (!isEligible(snapshot)) return 'spectator'
  // The first break is where the server publishes roles.
  if (snapshot.phase === 'intermission' && roundNumber(snapshot) === 2) return 'reveal'
  return snapshot.phase
}

export function phaseKey(snapshot: Snapshot) {
  if (!isLive(snapshot)) return snapshot.phase
  return `${snapshot.phase}:${roundNumber(snapshot) ?? snapshot.deadline}`
}

/** Whole seconds left, or null at zero: show "Syncing" until the server answers. */
export function secondsLeft(deadline: string | null | undefined, nowMs: number) {
  if (!deadline) return null
  const left = Math.ceil((Date.parse(deadline) - nowMs) / 1000)
  return left > 0 ? left : null
}

export function formatSeconds(seconds: number) {
  return [Math.floor(seconds / 60), seconds % 60].map(n => String(n).padStart(2, '0')).join(':')
}

export const formatRadius = (radiusM: number) => `${Number(radiusM.toFixed(1))} m`

export function phaseTitle(snapshot: Snapshot) {
  if (snapshot.phase === 'waiting') return 'Waiting to start'
  if (snapshot.phase === 'finished') return 'Match finished'
  if (snapshot.phase === 'cancelled') return 'Match cancelled'
  const round = roundNumber(snapshot)
  const total = snapshot.settings.roundSeconds.length
  if (snapshot.phase === 'dispersal') return 'Spread out'
  if (snapshot.phase === 'active') return `Round ${round} of ${total}`
  return round === 2 ? 'Taggers revealed' : 'Break · zone shrinking'
}

export function timerLabel(snapshot: LiveSnapshot) {
  if (snapshot.phase === 'dispersal') return 'Round 1 starts in'
  if (snapshot.phase === 'active') return 'Round time left'
  return `Round ${roundNumber(snapshot) ?? ''} starts in`
}

export function announcement(snapshot: Snapshot) {
  if (snapshot.phase === 'dispersal') return 'Spread out. Round one starts soon.'
  if (snapshot.phase === 'active') return `${phaseTitle(snapshot)} started.`
  if (snapshot.phase === 'intermission') {
    return snapshot.settings && roundNumber(snapshot) === 2
      ? 'Round one is over. Taggers are revealed. Move inside the new boundary.'
      : 'Break. Move inside the new boundary.'
  }
  if (snapshot.phase === 'finished') return `Match finished. ${resultText(snapshot.result).title}.`
  if (snapshot.phase === 'cancelled') return 'Match cancelled. Location sharing stopped.'
  return 'Waiting for the match to start.'
}

export type EdgeState = 'unknown' | 'clear' | 'near' | 'uncertain' | 'outside'
export const nearEdgeM = 15

export function edgeInfo(frame: MapFrame): { state: EdgeState, distanceM: number | null } {
  const guidance = boundaryGuidance(frame)
  if (!guidance) return { state: 'unknown', distanceM: null }
  const { relation, distanceM } = guidance
  return { state: relation === 'inside' ? (distanceM <= nearEdgeM ? 'near' : 'clear') : relation, distanceM }
}

export const edgeWarnings: Record<EdgeState, string> = {
  unknown: 'Distance to the edge needs a GPS reading.',
  clear: 'Inside the boundary.',
  near: 'Near the edge. Move inward.',
  uncertain: 'GPS accuracy overlaps the edge. Move inward.',
  outside: 'Outside the boundary. Move inward now.',
}

export function edgeDistanceText({ state, distanceM }: ReturnType<typeof edgeInfo>) {
  if (distanceM === null) return '—'
  return state === 'outside' ? `${distanceM} m outside` : state === 'uncertain' ? `about ${distanceM} m`
    : `${distanceM} m inside`
}

type Finished = Extract<Snapshot, { phase: 'finished' }>

export function resultText(result: Finished['result']) {
  if (result.winner === 'hiders') return { title: 'Hiders win', detail: 'At least one hider survived.' }
  if (result.winner === 'taggers') {
    return { title: 'Taggers win', detail: 'Every hider was caught or left the zone.' }
  }
  return {
    title: 'No winner: result incomplete',
    detail: 'reason' in result && result.reason === 'TAGGER_COVERAGE'
      ? 'Tagger GPS was missing for too long to judge the match.'
      : 'GPS for a remaining hider was missing for too long to confirm survival.',
  }
}

export const outcomeText = {
  caught: 'Caught', disqualified: 'Left the zone', survived: 'Survived', unverified: 'Unverified (GPS gap)',
} as const

export const awayText = (seconds: number) =>
  `GPS was not shared for about ${seconds} seconds while this page was hidden. A gap over 30 seconds in a round counts as lost coverage.`
