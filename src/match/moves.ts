import type { Moves, RpcResponse, Snapshot, TauntSound } from '../contracts'
import type { CueKind } from './cues'
import { isLive, type LiveSnapshot } from './view'

type ErrorCode = Extract<RpcResponse, { ok: false }>['code']
export type Move = 'snitch' | 'accept' | 'taunt'
type Timed = { seatId: string, seconds: number }
type Clue = NonNullable<Moves['clues']>[number]

/** What still holds right now, with the time left instead of the time of day. */
export interface MovesNow {
  offer: Timed | null
  safe: Timed | null
  snitchedOn: boolean
  taunt: { ready: boolean, shield: 'none' | 'earning' | 'held', seconds: number | null } | null
  caught: Timed[]
  blocked: Timed[]
  clues: Pick<Clue, 'kind' | 'seatId' | 'direction' | 'aboutM'>[]
}

export function movesNow(moves: Moves | null, left: (until: string | null) => number | null): MovesNow | null {
  if (!moves) return null
  const one = (entry?: { seatId: string, until: string }) => {
    const seconds = entry && left(entry.until)
    return entry && seconds ? { seatId: entry.seatId, seconds } : null
  }
  const many = (entries: { seatId: string, until: string }[] = []) => entries.flatMap(entry => one(entry) ?? [])
  const { offer, safe, snitchedOn, taunt, caught, blocked, clues = [] } = moves
  return {
    offer: one(offer), safe: one(safe), snitchedOn: Boolean(snitchedOn && left(snitchedOn.until)),
    taunt: taunt ? { ready: taunt.ready, shield: taunt.shield, seconds: left(taunt.shieldAt) } : null,
    caught: many(caught), blocked: many(blocked),
    clues: clues.filter(clue => left(clue.until))
      .map(({ kind, seatId, direction, aboutM }) => ({ kind, seatId, direction, aboutM })),
  }
}

export const playerName = (snapshot: LiveSnapshot, seatId: string) =>
  snapshot.roster.find(member => member.seatId === seatId)?.name ?? 'A player'

const seconds = (count: number) => `${count} ${count === 1 ? 'second' : 'seconds'}`

export function clueText(snapshot: LiveSnapshot, { kind, seatId, direction, aboutM }: MovesNow['clues'][number]) {
  const name = playerName(snapshot, seatId)
  const where = direction && aboutM ? `${direction}, about ${aboutM} m away` : 'no good position right now'
  return kind === 'taunt' ? `${name} is taunting you: ${where}.` : `${name} was given away: ${where}.`
}

/** What the player reads besides the offer itself. Null when there is nothing to say. */
export function moveStatus(snapshot: LiveSnapshot, moves: MovesNow | null) {
  if (!moves) return null
  const name = (entry: Timed) => playerName(snapshot, entry.seatId)
  const lines = [
    moves.snitchedOn && 'Someone snitched on you. A tagger knows roughly where you are.',
    moves.safe && `Get away from ${name(moves.safe)}. You cannot be caught for ${seconds(moves.safe.seconds)}.`,
    ...moves.clues.map(clue => clueText(snapshot, clue)),
    ...moves.caught.map(entry => `${name(entry)} is caught and has ${seconds(entry.seconds)} to snitch.`),
    ...moves.blocked.map(entry => `${name(entry)} cannot be caught for ${seconds(entry.seconds)}.`),
  ].filter(line => line !== false && line !== null)
  return lines.length ? lines : null
}

const has = (list: { seatId: string }[] | undefined, seatId: string) => Boolean(list?.some(entry => entry.seatId === seatId))

/** What to announce and play when a reply changes something. */
export function moveNews(before: Moves | null, after: Moves | null, snapshot: Snapshot | null):
{ text: string, cues: CueKind[] } | null {
  if (!before || !after || !isLive(snapshot)) return null
  const name = (seatId: string) => playerName(snapshot, seatId)
  const text: string[] = []
  const cues: CueKind[] = []
  const say = (line: string, cue?: CueKind) => { text.push(line); if (cue) cues.push(cue) }
  // Its cue repeats for as long as the offer is open.
  if (after.offer && !before.offer) say(`${name(after.offer.seatId)} caught you. Snitch on a teammate, or accept the catch.`)
  if (after.safe && after.safe.until !== before.safe?.until) {
    if (before.offer) say(`You snitched. ${name(after.safe.seatId)} cannot catch you for a moment. Get away.`)
    else say(`Your shield blocked ${name(after.safe.seatId)}. Get away.`, 'shield')
  }
  if (after.snitchedOn && after.snitchedOn.until !== before.snitchedOn?.until) say('Someone snitched on you. Move.', 'snitched')
  if (after.taunt?.shield === 'held' && before.taunt?.shield !== 'held') say('Your taunt paid off. You have a Shield.', 'box')
  for (const { seatId } of after.caught ?? []) {
    if (!has(before.caught, seatId)) say(`You caught ${name(seatId)}. They can still snitch on somebody.`, 'caught')
  }
  for (const { seatId } of after.blocked ?? []) {
    if (has(before.blocked, seatId)) continue
    if (has(before.caught, seatId)) say(`${name(seatId)} snitched.`)
    else say(`${name(seatId)} was protected by a shield.`, 'shield')
  }
  for (const clue of after.clues ?? []) {
    const known = before.clues?.some(old => old.kind === clue.kind && old.seatId === clue.seatId && old.until === clue.until)
    if (!known) say(clueText(snapshot, clue), clue.sound ?? 'caught')
  }
  return text.length ? { text: text.join(' '), cues } : null
}

export const tauntNames: Record<TauntSound, string> = { laugh: 'Laugh', chicken: 'Chicken', slow: 'Too slow!' }

export function moveProblem(move: Move, code: ErrorCode | 'NETWORK') {
  if (code === 'NETWORK') return 'Can’t reach the server. Try again.'
  if (code === 'RATE_LIMITED') return 'Too many attempts. Wait a few seconds.'
  if (move === 'taunt') {
    return code === 'NOT_READY' ? 'A taunt needs a good GPS reading. Try again in a moment.' : 'You can’t taunt right now.'
  }
  return code === 'NOT_READY' ? 'There is nobody left to snitch on.' : 'Too late to choose.'
}
