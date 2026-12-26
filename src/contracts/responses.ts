import { z } from 'zod'
import { nameSchema, polygonSchema, settingsSchema, tauntSoundSchema, timestampSchema, uuidSchema } from './inputs'

const revision = z.int().nonnegative()
const zone = z.strictObject({
  radiusM: z.number().min(50).max(3000),
  boundary: polygonSchema.nullable(),
})
const seat = { seatId: uuidSchema, name: nameSchema }
const sealedSeat = z.strictObject(seat)
const tagger = z.strictObject({ ...seat, role: z.literal('tagger'), outcome: z.null() })
const elimination = z.enum(['caught', 'disqualified'])
const liveSeat = z.discriminatedUnion('role', [
  tagger,
  z.strictObject({ ...seat, role: z.literal('hider'), outcome: elimination.nullable() }),
])
const finalSeat = z.discriminatedUnion('role', [
  tagger,
  z.strictObject({
    ...seat,
    role: z.literal('hider'),
    outcome: elimination.or(z.enum(['survived', 'unverified'])),
  }),
])
const result = z.union([
  z.strictObject({ winner: z.enum(['taggers', 'hiders']) }),
  z.strictObject({
    winner: z.literal('incomplete'),
    reason: z.enum(['HIDER_COVERAGE', 'TAGGER_COVERAGE']),
  }),
])

const lobby = {
  lobbyId: uuidSchema,
  selfSeatId: uuidSchema,
  leaderSeatId: uuidSchema,
  revision,
}
const configured = { ...lobby, settingsVersion: revision, settings: settingsSchema }
const live = {
  ...configured,
  matchId: uuidSchema,
  deadline: timestampSchema,
  currentZone: zone,
  nextZone: zone.nullable(),
}
const sealed = { ...live, roster: z.array(sealedSeat).min(3).max(20) }
const revealed = { ...live, roster: z.array(liveSeat).min(3).max(20), eligible: z.boolean() }

// Round one deliberately has its own strict branch. Even null or false secret
// fields on a single seat must fail validation, including for the leader.
export const snapshotSchema = z.union([
  z.strictObject({
    ...configured,
    phase: z.literal('waiting'),
    deadline: z.null(),
    roster: z.array(z.strictObject({ ...seat, ready: z.boolean() })).min(1).max(20),
  }),
  z.strictObject({ ...sealed, phase: z.literal('dispersal') }),
  z.strictObject({ ...sealed, phase: z.literal('active'), roundIndex: z.literal(1) }),
  z.strictObject({ ...revealed, phase: z.literal('intermission') }),
  z.strictObject({ ...revealed, phase: z.literal('active'), roundIndex: z.int().min(2).max(10) }),
  z.strictObject({
    ...lobby,
    phase: z.literal('finished'),
    deadline: z.null(),
    matchId: uuidSchema,
    roster: z.array(finalSeat).min(3).max(20),
    result,
  }),
  z.strictObject({
    ...lobby,
    phase: z.literal('cancelled'),
    deadline: z.null(),
    roster: z.array(sealedSeat).min(1).max(20),
  }),
]).refine((snapshot) => {
  const seats = new Set(snapshot.roster.map((member) => member.seatId))
  return seats.size === snapshot.roster.length &&
    seats.has(snapshot.selfSeatId) && seats.has(snapshot.leaderSeatId)
}, 'Expected unique seats including the caller and leader')
  .refine((snapshot) => {
    if (snapshot.phase !== 'active') return true
    const finalRound = snapshot.settings.roundSeconds.length
    return snapshot.roundIndex <= finalRound &&
      (snapshot.nextZone === null) === (snapshot.roundIndex === finalRound)
  }, 'Active round and next zone must match the schedule')

export type Snapshot = z.infer<typeof snapshotSchema>

// The caller's own mystery box. Before the reveal it says only whether there is one.
const sealedBoxes = z.strictObject({
  own: z.strictObject({ state: z.enum(['none', 'held']) }),
})
const until = timestampSchema.nullable()
const open = { state: z.literal('open') }
const openBoxes = z.strictObject({
  own: z.union([
    z.strictObject({ state: z.literal('none') }),
    z.strictObject({ ...open, power: z.literal('shield'), usedOn: uuidSchema.nullable(), safeUntil: until }),
    z.strictObject({ ...open, power: z.literal('danger'), near: z.boolean() }),
    z.strictObject({
      ...open, power: z.literal('sonar'),
      /** Counts up with every new answer. Null until the first one of the round. */
      pulse: z.int().positive().nullable(),
      withinM: z.union([z.literal(50), z.literal(100), z.literal(200)]).nullable(),
    }),
  ]),
  /** Hiders whose shields just stopped a catch by the caller. */
  blockedBy: z.array(z.strictObject({ seatId: uuidSchema, safeUntil: timestampSchema })).min(1).optional(),
})
export type Boxes = z.infer<typeof sealedBoxes> | z.infer<typeof openBoxes>

const timed = z.strictObject({ seatId: uuidSchema, until: timestampSchema })
const place = {
  seatId: uuidSchema,
  /** From this tagger, at the moment of the move. Null when the server had no good reading of both. */
  direction: z.enum(['north', 'northeast', 'east', 'southeast', 'south', 'southwest', 'west', 'northwest']).nullable(),
  aboutM: z.int().min(20).multipleOf(20).nullable(),
  until: timestampSchema,
}
/** The caller's own side of snitching and taunts. A spectator gets an empty object. */
const movesSchema = z.union([
  // Hiders
  z.strictObject({
    /** Snitch on somebody by then, or be out. `seatId` is the tagger. */
    offer: timed.optional(),
    /** Nobody can catch the caller until then. `seatId` is the tagger who was held off. */
    safe: timed.optional(),
    snitchedOn: z.strictObject({ until: timestampSchema }).optional(),
    taunt: z.strictObject({
      ready: z.boolean(),
      shield: z.enum(['none', 'earning', 'held']),
      shieldAt: timestampSchema.nullable(),
    }).optional(),
  }),
  // Taggers
  z.strictObject({
    /** Hiders who are deciding whether to snitch. */
    caught: z.array(timed).min(1).optional(),
    /** Hiders this tagger cannot catch until then. */
    blocked: z.array(timed.extend({ by: z.enum(['snitch', 'shield']) })).min(1).optional(),
    clues: z.array(z.discriminatedUnion('kind', [
      z.strictObject({ ...place, kind: z.literal('snitch'), sound: z.null() }),
      z.strictObject({ ...place, kind: z.literal('taunt'), sound: tauntSoundSchema }),
    ])).min(1).optional(),
  }),
])
export type HiderMoves = z.infer<typeof movesSchema.options[0]>
export type TaggerMoves = z.infer<typeof movesSchema.options[1]>
export type Moves = HiderMoves & TaggerMoves

const ok = { ok: z.literal(true), serverNow: timestampSchema }
const update = {
  ...ok,
  revision,
  deadline: timestampSchema.nullable(),
  tracking: z.enum(['good', 'weak', 'stale', 'off']).nullable(),
  /** Only while playing a game with mystery boxes. */
  boxes: z.union([sealedBoxes, openBoxes]).optional(),
  /** Only after the reveal, while playing a game with snitching or taunts. */
  moves: movesSchema.optional(),
}
const receipt = {
  ...ok,
  revision: z.null(),
  deadline: z.null(),
  tracking: z.null(),
  snapshot: z.null(),
}
const preview = z.strictObject({
  rounds: z.array(z.strictObject({
    zone,
    minBreakSeconds: z.int().min(0).max(1800),
    breakSeconds: z.int().min(0).max(1800),
  })).min(1).max(10),
  totalSeconds: z.int().positive(),
})

export const responseSchema = z.union([
  z.strictObject({ ...update, snapshot: snapshotSchema }).refine(
    (reply) => reply.revision === reply.snapshot.revision && reply.deadline === reply.snapshot.deadline,
    'Snapshot must reflect the same revision and deadline as the envelope',
  ).refine(({ boxes, snapshot }) => {
    if (!boxes) return true
    const playing = 'settings' in snapshot && snapshot.phase !== 'waiting' && snapshot.settings.mysteryBoxes
    return Boolean(playing) && (!('eligible' in snapshot) ? sealedBoxes : openBoxes).safeParse(boxes).success
  }, 'Boxes stay closed until the reveal').refine(({ moves, snapshot }) => {
    return !moves || ('eligible' in snapshot && Boolean(snapshot.settings.snitch || snapshot.settings.taunt))
  }, 'No moves before the reveal'),
  z.strictObject({ ...update, snapshot: z.null() }), // Unchanged sync
  z.strictObject(receipt), // Leave or retried cancellation
  z.strictObject({ ...receipt, preview }),
  z.strictObject({
    ok: z.literal(false),
    code: z.enum([
      'INVALID_INPUT', 'INVITE_UNAVAILABLE', 'NAME_TAKEN', 'NOT_MEMBER',
      'FORBIDDEN', 'STALE_VERSION', 'NOT_READY', 'PHASE_CHANGED',
      'RATE_LIMITED', 'CAPACITY_REACHED', 'REQUEST_CONFLICT',
    ]),
    retryAfterMs: z.int().nonnegative().optional(),
  }),
])

export type RpcResponse = z.infer<typeof responseSchema>
