// Watches every reply of one game while the load runs and compares the phones with each other.
// It holds what the server may not do under pressure: leak, repeat, skip or run late.
import { computeSchedule, responseSchema, type RpcResponse, type Snapshot } from '../../src/contracts'

type Match = Extract<Snapshot, { matchId: string }>
type Kind = 'lobby' | 'elimination' | 'phase' | 'reveal'

export interface Seen {
  phone: number
  /** Raw body, so that a field the schema would drop is noticed as well. */
  text: string
  /** Server clock estimates in milliseconds. */
  sentAt: number
  receivedAt: number
}

/** How long one phone took to learn of one visible change. */
export interface Propagation { kind: Kind; ms: number }

interface Revision {
  fingerprint: string | null
  phase: string
  /** The scheduled moment for a change of phase, otherwise the earliest server time that shows it. */
  changedAt: number
  kind: Kind
  causedBy: number
  seen: Map<number, number>
}

const secret = /"(role|outcome|eligible|result|winner|caught|disqualified|taggerSeatId)"/
const sealedPhases = ['waiting', 'dispersal', 'active 1']

const phaseOf = (snapshot: Snapshot) =>
  snapshot.phase === 'active' ? `active ${snapshot.roundIndex}` : snapshot.phase

/** What every member may see, in one comparable text. */
function publicState(snapshot: Snapshot) {
  const { selfSeatId, revision, ...rest } = snapshot
  void selfSeatId
  void revision
  if ('eligible' in rest) return JSON.stringify({ ...rest, eligible: undefined })
  return JSON.stringify(rest)
}

export class GameLedger {
  readonly violations: string[] = []
  readonly revisions = new Map<number, Revision>()
  private readonly replies = new Map<number, { revision: number; receivedAt: number }>()
  private readonly away = new Map<number, { from: number; to: number }[]>()
  private readonly tracked = new Set<number>()
  private readonly fates = new Map<string, { role: string; outcome: string | null; revision: number }>()
  private schedule: { deadlines: Map<string, number>; revealAt: number } | undefined

  private fail(text: string) {
    // One fault can repeat in every later reply. Keep the first few of each kind.
    if (this.violations.filter(known => known === text).length < 3) this.violations.push(text)
  }

  /** Call when a phone loses its connection or closes the page, and again when it is back. */
  leave(phone: number, at: number) {
    this.away.set(phone, [...this.away.get(phone) ?? [], { from: at, to: Infinity }])
  }

  back(phone: number, at: number) {
    const last = this.away.get(phone)?.at(-1)
    if (last) last.to = at
  }

  observe({ phone, text, sentAt, receivedAt }: Seen): RpcResponse | null {
    let body: unknown
    try {
      body = JSON.parse(text)
    } catch {
      this.fail('A reply was not JSON')
      return null
    }
    const parsed = responseSchema.safeParse(body)
    if (!parsed.success) {
      this.fail('A reply did not match the schema')
      return null
    }
    const reply = parsed.data
    if (!reply.ok || reply.revision === null || 'preview' in reply) return reply

    const { revision, snapshot } = reply
    const serverNow = Date.parse(reply.serverNow)
    if (reply.deadline !== null && serverNow >= Date.parse(reply.deadline)) {
      this.fail('A reply still showed a phase whose deadline had passed')
    }
    const previous = this.replies.get(phone)
    if (previous && sentAt > previous.receivedAt && revision < previous.revision) {
      this.fail('A later request saw an older revision')
    }
    if (!previous || revision >= previous.revision) this.replies.set(phone, { revision, receivedAt })

    if (snapshot) this.compare(phone, snapshot, serverNow)
    const known = this.revisions.get(revision)
    const phase = snapshot ? phaseOf(snapshot) : known?.phase
    if (phase !== undefined && sealedPhases.includes(phase)) {
      if (secret.test(text)) this.fail('A reply before the reveal contained a sealed field')
      // A sealed elimination must not change what the phone hears about its own GPS.
      if (phase === 'active 1') {
        if (reply.tracking !== null) this.tracked.add(phone)
        else if (this.tracked.has(phone)) this.fail('Tracking feedback disappeared before the reveal')
      }
    }

    // The phone also learns of every change that it skipped.
    for (const [number, entry] of this.revisions) {
      if (number <= revision && !entry.seen.has(phone)) entry.seen.set(phone, receivedAt)
    }
    return reply
  }

  private compare(phone: number, snapshot: Snapshot, serverNow: number) {
    const phase = phaseOf(snapshot)
    const fingerprint = publicState(snapshot)
    const known = this.revisions.get(snapshot.revision)
    if (known) {
      if (known.fingerprint !== null && known.fingerprint !== fingerprint) {
        this.fail('One revision showed two different states')
      }
      known.fingerprint = fingerprint
      if (known.kind === 'lobby' || known.kind === 'elimination') {
        if (serverNow < known.changedAt) known.causedBy = phone
        known.changedAt = Math.min(known.changedAt, serverNow)
      }
    }
    if ('settings' in snapshot && snapshot.phase !== 'waiting') this.checkSchedule(snapshot, phase)
    this.checkFates(snapshot)
    if (known) return

    const before = [...this.revisions].filter(([number]) => number < snapshot.revision)
      .sort(([a], [b]) => b - a)[0]?.[1]
    if (before && before.fingerprint === fingerprint) this.fail('A revision changed without a visible change')
    const moved = before !== undefined && before.phase !== phase
    const reveals = moved && sealedPhases.includes(before.phase) && 'role' in (snapshot.roster[0] ?? {})
    const scheduled = this.schedule?.deadlines.get(before?.phase ?? '')
    // An early finish comes from an elimination, not from the clock.
    const onTime = moved && scheduled !== undefined && serverNow >= scheduled
    this.revisions.set(snapshot.revision, {
      fingerprint, phase,
      changedAt: onTime ? scheduled : serverNow,
      kind: reveals ? 'reveal' : moved ? 'phase' : phase === 'waiting' ? 'lobby' : 'elimination',
      causedBy: onTime ? -1 : phone,
      seen: new Map(),
    })
    if (phase === 'active 1' && [...this.revisions.values()].filter(entry => entry.phase === phase).length > 1) {
      this.fail('The public revision changed during round one')
    }
  }

  private checkSchedule(snapshot: Match, phase: string) {
    if (!('settings' in snapshot)) return
    const { rounds } = computeSchedule(snapshot.settings)
    if (!this.schedule) {
      const anchors: Record<string, number> = { dispersal: rounds[0]!.startSeconds }
      rounds.forEach((round, i) => { anchors[`active ${i + 1}`] = round.endSeconds })
      const seconds = anchors[phase]
      if (seconds === undefined) return
      const start = Date.parse(snapshot.deadline) - seconds * 1000
      this.schedule = {
        deadlines: new Map(Object.entries(anchors).map(([name, at]) => [name, start + at * 1000])),
        revealAt: start + rounds[0]!.endSeconds * 1000,
      }
    }
    const { deadlines } = this.schedule
    const deadline = Date.parse(snapshot.deadline)
    const expected = phase === 'intermission'
      ? rounds.slice(1).some((round, i) =>
        deadline === deadlines.get(`active ${i + 1}`)! + (round.startSeconds - rounds[i]!.endSeconds) * 1000)
      : deadline === deadlines.get(phase)
    if (!expected) this.fail('A deadline moved away from the schedule fixed at the start')
    if (phase === 'intermission') {
      // Several breaks share one phase name. Keep the end of the current one.
      deadlines.set('intermission', deadline)
    }
  }

  private checkFates(snapshot: Snapshot) {
    for (const seat of snapshot.roster) {
      if (!('role' in seat)) continue
      const { role, outcome } = seat
      const before = this.fates.get(seat.seatId)
      if (before && before.role !== role) this.fail('A role changed')
      const final = (value: string | null) => value === 'caught' || value === 'disqualified'
      if (before && outcome !== before.outcome) {
        // A slower phone may still receive the state from before an elimination.
        const [older, newer] = snapshot.revision < before.revision
          ? [outcome, before.outcome] : [before.outcome, outcome]
        if (final(older) || (older !== null && newer === null)) this.fail('A final outcome changed')
      }
      if (!before || snapshot.revision >= before.revision) {
        this.fates.set(seat.seatId, { role, outcome, revision: snapshot.revision })
      }
    }
  }

  /** Checks across the whole game, then the delay of each visible change on every phone in the foreground. */
  finish(): Propagation[] {
    const numbers = [...this.revisions.keys()].sort((a, b) => a - b)
    numbers.forEach((number, i) => {
      if (i && number !== numbers[i - 1]! + 1) this.fail('A revision was skipped')
    })
    const delays: Propagation[] = []
    const joined = new Map<number, number>()
    for (const { seen } of this.revisions.values()) {
      for (const [phone, at] of seen) joined.set(phone, Math.min(joined.get(phone) ?? Infinity, at))
    }
    for (const entry of this.revisions.values()) {
      for (const [phone, at] of entry.seen) {
        if (phone === entry.causedBy || entry.changedAt <= joined.get(phone)!) continue
        if (this.away.get(phone)?.some(({ from, to }) => from < at && to > entry.changedAt)) continue
        delays.push({ kind: entry.kind, ms: Math.max(0, at - entry.changedAt) })
      }
    }
    return delays
  }

  get roundOneEndsAt() { return this.schedule?.revealAt }
  get dispersalEndsAt() { return this.schedule?.deadlines.get('dispersal') }
  get eliminations() { return [...this.fates.values()].filter(({ outcome }) => /caught|disqualified/.test(outcome ?? '')).length }
  get lastRevision() { return Math.max(-1, ...this.revisions.keys()) }
}
