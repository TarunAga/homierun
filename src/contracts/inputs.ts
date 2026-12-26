import { z } from 'zod'
import { computeSchedule } from './schedule'

export const uuidSchema = z.uuid()
export const timestampSchema = z.iso.datetime({ precision: 3 })

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
export const nameSchema = z.string()
  .regex(/^[^\p{Cc}\p{Cs}\p{Bidi_Control}]*$/u, 'Remove control characters')
  .trim()
  .normalize('NFC')
  .regex(/[\p{L}\p{N}\p{P}\p{S}]/u, 'Enter a visible name')
  .refine(name => Array.from(graphemes.segment(name)).length <= 24, 'Use at most 24 characters')

const lat = z.number().min(-90).max(90)
const lng = z.number().min(-180).max(180)
export const fixSchema = z.strictObject({
  fixId: uuidSchema,
  lat,
  lng,
  accuracyM: z.number().positive(),
  capturedAt: timestampSchema,
})
export type Fix = z.infer<typeof fixSchema>

// GeoJSON uses [longitude, latitude]. PostGIS checks topology and playable area.
const ringSchema = z.array(z.tuple([lng, lat])).min(4).refine(ring => {
  const first = ring[0]
  const last = ring.at(-1)
  return first && last && first[0] === last[0] && first[1] === last[1]
}, 'Close the polygon')

export const polygonSchema = z.strictObject({
  type: z.literal('Polygon'),
  coordinates: z.tuple([ringSchema]),
})
export const parkOutlineSchema = polygonSchema.extend({
  coordinates: z.tuple([ringSchema.max(101).refine(ring => {
    const vertices = ring.slice(0, -1)
    return new Set(vertices.map(point => point.join(','))).size === vertices.length
  }, 'Use distinct vertices')]),
})

/** How close a reading must be to collect a mystery box, and how far inside the first zone each box must lie. */
export const boxReachM = 20

export const settingsSchema = z.strictObject({
  center: z.strictObject({ lat, lng }),
  startRadiusM: z.number().min(100).max(3000).multipleOf(0.001),
  parkOutline: parkOutlineSchema.nullable().default(null),
  shrinkPct: z.int().min(5).max(30),
  catchM: z.int().min(15).max(100),
  taggerCount: z.int().min(1).max(19),
  roundSeconds: z.array(z.int().min(30).max(900)).min(1).max(10)
    .refine(times => times.reduce((sum, seconds) => sum + seconds, 0) <= 3600,
      'Active play cannot exceed one hour'),
  dispersalSeconds: z.int().min(15).max(900).default(30),
  breakSeconds: z.array(z.int().min(15).max(1800).nullable()).max(9).optional(),
  /** Absent when the game has no mystery boxes. The server checks that each one lies inside the first zone. */
  mysteryBoxes: z.array(z.strictObject({ lat, lng })).min(1).max(10).optional(),
  /** Absent when off. A caught hider may give a teammate away instead of being out. */
  snitch: z.literal(true).optional(),
  /** Absent when off. A hider may show taggers roughly where they are to earn a shield. */
  taunt: z.literal(true).optional(),
}).transform((settings, ctx) => {
  // Run schedule checks only after the individual fields passed validation.
  const { roundSeconds, breakSeconds, catchM } = settings
  if (breakSeconds && breakSeconds.length !== roundSeconds.length - 1) {
    ctx.addIssue({ code: 'custom', path: ['breakSeconds'], message: 'Supply one break per transition' })
    return z.NEVER
  }
  if (settings.mysteryBoxes && roundSeconds.length < 2) {
    ctx.addIssue({ code: 'custom', path: ['mysteryBoxes'], message: 'Mystery boxes need at least two rounds' })
  }
  for (const [rule, name] of [['snitch', 'Snitching needs'], ['taunt', 'Taunts need']] as const) {
    if (settings[rule] && roundSeconds.length < 2) {
      ctx.addIssue({ code: 'custom', path: [rule], message: `${name} at least two rounds` })
    }
  }
  const { rounds } = computeSchedule(settings)
  const smallest = rounds.at(-1)
  if (smallest && smallest.radiusM < 50) {
    ctx.addIssue({ code: 'custom', path: ['startRadiusM'], message: 'Final radius must be at least 50 m' })
  }
  if (smallest && smallest.radiusM < 2 * catchM) {
    ctx.addIssue({ code: 'custom', path: ['catchM'], message: 'Catch distance exceeds half the final radius' })
  }
  breakSeconds?.forEach((seconds, i) => {
    const round = rounds[i]
    if (round && seconds !== null && seconds < round.minBreakSeconds) {
      ctx.addIssue({
        code: 'custom', path: ['breakSeconds', i],
        message: `Allow at least ${round.minBreakSeconds} seconds to walk inward`,
      })
    }
  })
  return settings
})
export type Settings = z.output<typeof settingsSchema>

const invite = {
  inviteToken: z.string().regex(/^[0-9a-f]{32}$/),
  joinCode: z.string().regex(/^[A-HJ-NP-Z2-9]{8}$/),
}
const command = { requestId: uuidSchema }
const member = { ...command, lobbyId: uuidSchema }
const versioned = { ...member, settingsVersion: z.int().nonnegative() }
const join = { ...command, name: nameSchema }
const target = { ...versioned, targetSeatId: uuidSchema }
const rpc = <T extends z.ZodType>(input: T) => z.strictObject({ input })

export const tauntSoundSchema = z.enum(['laugh', 'chicken', 'slow'])
export type TauntSound = z.infer<typeof tauntSoundSchema>

export const requestSchemas = {
  create_lobby_v1: rpc(z.strictObject({ ...join, ...invite, settings: settingsSchema })),
  join_lobby_v1: rpc(z.union([
    z.strictObject({ ...join, inviteToken: invite.inviteToken }),
    z.strictObject({ ...join, joinCode: invite.joinCode }),
  ])),
  resume_v1: rpc(z.strictObject({ ...command, lobbyId: uuidSchema.optional() })),
  preview_zones_v1: rpc(z.strictObject({ ...command, settings: settingsSchema })),
  manage_lobby_v1: rpc(z.discriminatedUnion('action', [
    z.strictObject({ ...versioned, action: z.literal('replace_settings'), settings: settingsSchema }),
    z.strictObject({ ...versioned, action: z.literal('rotate_invite'), ...invite }),
    z.strictObject({ ...target, action: z.literal('remove_member') }),
    z.strictObject({ ...target, action: z.literal('transfer_leader') }),
    z.strictObject({ ...versioned, action: z.literal('cancel') }),
    z.strictObject({ ...versioned, action: z.literal('leave') }),
  ])),
  set_ready_v1: rpc(z.discriminatedUnion('ready', [
    z.strictObject({ ...versioned, ready: z.literal(true), fix: fixSchema }),
    z.strictObject({ ...versioned, ready: z.literal(false) }),
  ])),
  start_match_v1: rpc(z.strictObject({ ...versioned, expectedRevision: z.int().nonnegative() })),
  sync_v1: rpc(z.strictObject({
    ...member,
    knownRevision: z.int().nonnegative().nullable(),
    roundIndex: z.int().min(1).max(10).nullable(),
    fix: fixSchema.optional(),
  })),
  stop_tracking_v1: rpc(z.strictObject(member)),
  play_move_v1: rpc(z.discriminatedUnion('move', [
    z.strictObject({ ...member, move: z.enum(['snitch', 'accept']) }),
    z.strictObject({ ...member, move: z.literal('taunt'), sound: tauntSoundSchema }),
  ])),
}

export type RpcName = keyof typeof requestSchemas
export type RpcRequest<K extends RpcName> = z.input<(typeof requestSchemas)[K]>
