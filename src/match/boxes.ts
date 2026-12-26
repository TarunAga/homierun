import type { Boxes, Snapshot } from '../contracts'
import { distanceM } from '../map/geometry'
import type { CueKind } from './cues'
import { isLive, isSealed, type LiveSnapshot } from './view'

type Point = { lat: number, lng: number }
type Open = Extract<Boxes['own'], { state: 'open' }>

const seconds = (count: number) => `${count} ${count === 1 ? 'second' : 'seconds'}`

/** Boxes to mark on the map: only while they can still be collected. */
export function boxesLeft(snapshot: LiveSnapshot, boxes: Boxes | null) {
  return isSealed(snapshot) && boxes?.own.state === 'none' ? snapshot.settings.mysteryBoxes : undefined
}

export function nearestBoxM(places: Point[], position: Point | null) {
  return position && places.length ? Math.round(Math.min(...places.map(place => distanceM(position, place)))) : null
}

function nameOf(snapshot: LiveSnapshot, seatId: string) {
  return snapshot.roster.find(member => member.seatId === seatId)?.name ?? 'A player'
}

const sonarText = (own: Extract<Open, { power: 'sonar' }>) => own.withinM === null
  ? 'No hider found within 200 m.' : `The nearest hider is within ${own.withinM} m.`

const powers = {
  shield: { name: 'Shield', text: 'It blocks the first catch by itself.' },
  danger: { name: 'Danger sense', text: 'It warns you when a tagger is near.' },
  sonar: { name: 'Sonar', text: 'Every minute of play it tells you roughly how far the nearest hider is.' },
} as const

/** What the player reads about their box. Null when there is nothing to say. */
export function boxStatus({ snapshot, boxes, position, safeSeconds, tracked }: {
  snapshot: LiveSnapshot
  boxes: Boxes | null
  position: Point | null
  /** Seconds left of the time after a shield worked. */
  safeSeconds: number | null
  /** The server has a good reading from this phone. */
  tracked: boolean
}): { title: string, text: string, urgent: boolean } | null {
  if (!boxes) return null
  const { own } = boxes
  if ('blockedBy' in boxes && boxes.blockedBy && safeSeconds) {
    return {
      title: 'Blocked by a shield', urgent: true,
      text: `${nameOf(snapshot, boxes.blockedBy.seatId)} cannot be caught for ${seconds(safeSeconds)}.`,
    }
  }
  if (own.state === 'held') {
    return { title: 'You have a mystery box', text: 'It opens when the taggers are revealed.', urgent: false }
  }
  if (own.state !== 'open') {
    const places = boxesLeft(snapshot, boxes)
    if (!places) return null
    const distance = nearestBoxM(places, position)
    return {
      title: 'Mystery boxes', urgent: false,
      text: `Walk to a box in round one to collect it.${distance === null ? '' : ` The nearest is ${distance} m away.`}`
        + ' Look out for traffic.',
    }
  }
  const { name, text } = powers[own.power]
  if (own.power === 'shield' && own.usedOn) {
    return safeSeconds ? {
      title: 'Your shield blocked a catch', urgent: true,
      text: `Get away from ${nameOf(snapshot, own.usedOn)}. You cannot be caught for ${seconds(safeSeconds)}.`,
    } : { title: name, text: 'Used up.', urgent: false }
  }
  if (own.power === 'danger' && snapshot.phase === 'active') {
    if (own.near) return { title: 'A tagger is near', text: 'Danger sense picked up a tagger.', urgent: true }
    return { title: name, text: tracked ? 'Quiet right now.' : 'It needs a good GPS reading.', urgent: false }
  }
  if (own.power === 'sonar' && own.pulse !== null && snapshot.phase === 'active') {
    return { title: name, text: `Last answer: ${sonarText(own)}`, urgent: false }
  }
  return { title: name, text, urgent: false }
}

/** What to announce and play when a reply changes something about the box. */
export function boxNews(before: Boxes | null, after: Boxes | null, snapshot: Snapshot | null):
{ text: string, cue: CueKind | null } | null {
  if (!before || !after || !isLive(snapshot)) return null
  const old = before.own
  const own = after.own
  const blocked = 'blockedBy' in after ? after.blockedBy : undefined
  if (blocked && !('blockedBy' in before && before.blockedBy?.safeUntil === blocked.safeUntil)) {
    return { text: `${nameOf(snapshot, blocked.seatId)} was protected by a shield.`, cue: 'shield' }
  }
  if (own.state === 'held' && old.state === 'none') {
    return { text: 'You collected a mystery box. It opens at the reveal.', cue: 'box' }
  }
  if (own.state !== 'open') return null
  // The reveal has its own cue.
  if (old.state !== 'open') return { text: `Your box holds ${powers[own.power].name}. ${powers[own.power].text}`, cue: null }
  if (own.power === 'shield' && own.usedOn && old.power === 'shield' && !old.usedOn) {
    return { text: `Your shield blocked ${nameOf(snapshot, own.usedOn)}. Get away.`, cue: 'shield' }
  }
  if (own.power === 'danger' && own.near) {
    // The cue repeats at its own pace for as long as the tagger stays near.
    return { text: old.power === 'danger' && old.near ? '' : 'A tagger is near.', cue: 'danger' }
  }
  if (own.power === 'sonar' && old.power === 'sonar' && own.pulse !== old.pulse) {
    return { text: `Sonar: ${sonarText(own)}`, cue: 'sonar' }
  }
  return null
}
