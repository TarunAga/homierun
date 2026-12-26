import type { Fix, Settings, Snapshot } from '../contracts'
import type { TrackingHealth } from '../location/status'
import { boundaryGuidance } from '../map/geometry'

export type Waiting = Extract<Snapshot, { phase: 'waiting' }>

export function selfSeat(snapshot: Waiting) {
  return snapshot.roster.find(member => member.seatId === snapshot.selfSeatId)!
}

/** Why Start is disabled, in words. The server checks all of this again. */
export function startBlockers(snapshot: Waiting): string[] {
  const { roster, settings } = snapshot
  const reasons: string[] = []
  if (roster.length < 3) {
    const needed = 3 - roster.length
    reasons.push(`Invite ${needed} more ${needed === 1 ? 'player' : 'players'}. A game needs at least 3.`)
  } else if (settings.taggerCount > roster.length - 1) {
    reasons.push(`${settings.taggerCount} taggers is too many for ${roster.length} players. Choose ${roster.length - 1} or fewer.`)
  }
  const waiting = roster.filter(member => !member.ready)
  if (waiting.length) {
    reasons.push(`Waiting for ${waiting.length} to be ready: ${waiting.map(member =>
      member.seatId === snapshot.selfSeatId ? 'you' : member.name).join(', ')}.`)
  }
  return reasons
}

/** A local hint before sending a ready fix. The server decides. */
export function preflight(settings: Settings, fix: Fix | null, health: TrackingHealth): string | null {
  if (health !== 'ready' || !fix) return 'Waiting for an accurate, recent GPS reading.'
  const start = { radiusM: settings.startRadiusM, boundary: null }
  const zones = [start, ...(settings.parkOutline ? [{ ...start, boundary: settings.parkOutline }] : [])]
  const inside = zones.every(current => boundaryGuidance({
    center: settings.center, current, next: null, position: fix,
  })?.relation === 'inside')
  return inside ? null : 'Move further inside the play area before getting ready.'
}

/** Short screen-reader announcement for roster changes. */
export function rosterNews(before: Waiting | null, after: Waiting): string {
  if (!before) return ''
  const old = new Map(before.roster.map(member => [member.seatId, member]))
  const news: string[] = []
  for (const member of after.roster) {
    const previous = old.get(member.seatId)
    if (!previous) news.push(`${member.name} joined.`)
    else if (previous.ready !== member.ready) news.push(`${member.name} is ${member.ready ? '' : 'not '}ready.`)
    old.delete(member.seatId)
  }
  for (const member of old.values()) news.push(`${member.name} left.`)
  if (before.leaderSeatId !== after.leaderSeatId) {
    news.push(`${after.roster.find(member => member.seatId === after.leaderSeatId)?.name} is now the leader.`)
  }
  if (before.settingsVersion !== after.settingsVersion) news.push('Game settings changed. Get ready again.')
  return news.join(' ')
}
