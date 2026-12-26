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

/** The first break is where the server publishes roles. */
export function isFirstBreak(snapshot: LiveSnapshot) {
  return snapshot.phase === 'intermission' && roundNumber(snapshot) === 2
}

export function viewKind(snapshot: Snapshot | null): ViewKind {
  if (!snapshot) return 'loading'
  if (!isLive(snapshot)) return snapshot.phase as 'waiting' | 'finished' | 'cancelled'
  if (!isEligible(snapshot)) return 'spectator'
  if (isFirstBreak(snapshot)) return 'reveal'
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

/** Shown and announced only after the reveal, because a sealed snapshot is always eligible here. */
export function eliminationText(snapshot: LiveSnapshot) {
  if (isEligible(snapshot)) return ''
  const self = snapshot.roster.find(member => member.seatId === snapshot.selfSeatId)
  const outcome = self ? outcomeOf(self) : null
  return `You are out${outcome ? `: ${outcomeText[outcome].toLowerCase()}` : ''}. `
    + 'Location sharing has stopped. You can keep watching.'
}

/** The player's own role, once the server has published it. */
export function selfRole(snapshot: LiveSnapshot) {
  if (isSealed(snapshot)) return null
  const self = snapshot.roster.find(member => member.seatId === snapshot.selfSeatId)
  return self && 'role' in self ? self.role as 'tagger' | 'hider' : null
}

export function revealText(snapshot: LiveSnapshot) {
  const role = selfRole(snapshot)
  return `Taggers are revealed.${role ? ` You are a ${role}.` : ''}`
}

export function announcement(snapshot: Snapshot) {
  if (snapshot.phase === 'dispersal') return 'Spread out. Round one starts soon.'
  if (snapshot.phase === 'active') return `${phaseTitle(snapshot)} started.`
  if (snapshot.phase === 'intermission') {
    const reveal = isFirstBreak(snapshot) ? `Round one is over. ${revealText(snapshot)}` : ''
    // Spectators may go anywhere.
    if (!isEligible(snapshot)) return reveal || 'Break between rounds.'
    return `${reveal || 'Break.'} Move inside the new boundary.`
  }
  if (snapshot.phase === 'finished') return `Match finished. ${resultText(snapshot.result).title}.`
  if (snapshot.phase === 'cancelled') return 'Match cancelled. Location sharing stopped.'
  return 'Waiting for the match to start.'
}

const coverageGapMs = 30_000

/**
 * Play missed between two server times, counting only rounds where the absence breaks the coverage rule:
 * a gap over 30 seconds, or a whole round without a reading. Breaks and dispersal never count.
 */
export function missedPlayMs(snapshot: LiveSnapshot, from: number, to: number) {
  // The schedule is frozen at Start, so one deadline places every round.
  const { rounds } = computeSchedule(snapshot.settings)
  const current = rounds[(roundNumber(snapshot) ?? 0) - 1]
  if (!current) return 0
  const anchor = Date.parse(snapshot.deadline)
    - 1000 * (snapshot.phase === 'active' ? current.endSeconds : current.startSeconds)
  return rounds.reduce((total, round) => {
    const start = anchor + round.startSeconds * 1000
    const end = anchor + round.endSeconds * 1000
    const missed = Math.min(to, end) - Math.max(from, start)
    return missed > coverageGapMs || missed >= end - start ? total + missed : total
  }, 0)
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

/** Call only where the server publishes outcomes. */
export function outcomeOf(member: object) {
  return 'outcome' in member ? member.outcome as keyof typeof outcomeText | null : null
}

export function awayText(seconds: number) {
  const time = seconds < 120 ? `${seconds} seconds` : `${Math.round(seconds / 60)} minutes`
  return `GPS was not shared for about ${time} of play while this page was hidden. This phone’s estimate is `
    + 'that your coverage is lost for this match. The server makes the final decision.'
}
