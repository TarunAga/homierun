import { describe, expect, it } from 'vitest'
import {
  automaticBreaks, defaultDraft, draftFrom, duration, fromMeters, removeRound, setRounds, toMeters, validateDraft,
} from '../../src/lobby/settingsDraft'

const draft = { ...defaultDraft, lat: '0', lng: '0' }
const errors = (change: Partial<typeof draft>) => validateDraft({ ...draft, ...change }).errors
const square = '0.002, -0.002\n0.002, 0.002\n-0.002, 0.002\n-0.002, -0.002'

describe('settings draft', () => {
  it('accepts the defaults and round-trips them', () => {
    const { settings } = validateDraft(draft)
    expect(settings?.breakSeconds).toEqual([null, null, null, null])
    expect(validateDraft(draftFrom(settings!)).settings).toEqual(settings)
    expect(automaticBreaks(draft)).toEqual([30, 26, 22, 19])
  })

  it('requires a centre', () => {
    const result = validateDraft(defaultDraft)
    expect(result.settings).toBeNull()
    expect(Object.keys(result.errors)).toEqual(['center.lat', 'center.lng'])
  })

  it.each([
    [{ startRadiusM: '99' }, 'startRadiusM', '100 to 3,000'],
    [{ startRadiusM: '3001' }, 'startRadiusM', '100 to 3,000'],
    [{ catchM: '14' }, 'catchM', '15 to 100'],
    [{ taggerCount: '0' }, 'taggerCount', '1 to 19'],
    [{ shrinkPct: '31' }, 'shrinkPct', '5 to 30'],
    [{ dispersalSeconds: '' }, 'dispersalSeconds', '15 to 900'],
    [{ roundSeconds: ['300', '29'], breakSeconds: [''] }, 'roundSeconds.1', '30 to 900'],
    [{ roundSeconds: Array<string>(5).fill('900'), breakSeconds: ['', '', '', ''] }, 'roundSeconds', 'one hour'],
    [{ breakSeconds: ['29', '', '', ''] }, 'breakSeconds.0', 'at least 30 seconds'],
    [{ startRadiusM: '100', shrinkPct: '30' }, 'startRadiusM', 'at least 50 m'],
    [{ catchM: '100' }, 'catchM', 'half the final radius'],
  ])('puts the violated constraint beside its field: %o', (change, field, text) => {
    expect(errors(change)[field]).toContain(text)
  })

  it('accepts 2,000 m and 3,000 m', () => {
    for (const startRadiusM of ['2000', '3000']) expect(validateDraft({ ...draft, startRadiusM }).settings).not.toBeNull()
  })

  it('keeps one break per transition', () => {
    expect(setRounds(draft, ['60']).breakSeconds).toEqual([])
    expect(validateDraft(setRounds(draft, ['60'])).settings).not.toBeNull()
    expect(setRounds(draft, [...draft.roundSeconds, '60']).breakSeconds).toHaveLength(5)
  })

  it('turns snitching and taunts on by themselves, for two rounds or more', () => {
    expect(validateDraft(draft).settings).not.toHaveProperty('snitch')
    const { settings } = validateDraft({ ...draft, snitch: true })
    expect(settings).toMatchObject({ snitch: true })
    expect(settings).not.toHaveProperty('taunt')
    expect(validateDraft(draftFrom(settings!)).settings).toEqual(settings)
    expect(errors({ snitch: true, taunt: true, roundSeconds: ['300'], breakSeconds: [] })).toMatchObject({
      snitch: 'Snitching needs at least two rounds', taunt: 'Taunts need at least two rounds' })
  })

  it('places boxes well inside the first zone and round-trips them', () => {
    const { settings } = validateDraft({ ...draft, boxes: '0.001, 0\n0, -0.0005' })
    expect(settings?.mysteryBoxes).toEqual([{ lat: 0.001, lng: 0 }, { lat: 0, lng: -0.0005 }])
    expect(validateDraft(draftFrom(settings!)).settings).toEqual(settings)
    expect('mysteryBoxes' in validateDraft(draft).settings!).toBe(false)
  })

  it.each([
    [{ boxes: 'here' }, 'latitude, longitude'],
    [{ boxes: Array<string>(11).fill('0, 0').join('\n') }, 'at most 10'],
    [{ boxes: '0, 0\n0.0017, 0' }, 'Box 2 is too close to the edge of the first zone. Move it at least 21 m inside.'],
    [{ boxes: '0.0009, 0', outline: '0.001, -0.001\n0.001, 0.001\n-0.001, 0.001\n-0.001, -0.001' }, 'Box 1 is too close'],
    [{ boxes: '0, 0', roundSeconds: ['300'], breakSeconds: [] }, 'at least two rounds'],
  ])('refuses boxes players could not use: %o', (change, text) => {
    expect(errors(change).mysteryBoxes).toContain(text)
    expect(validateDraft({ ...draft, ...change }).settings).toBeNull()
  })

  it('closes a valid park outline', () => {
    const ring = validateDraft({ ...draft, outline: square }).settings?.parkOutline?.coordinates[0]
    expect(ring).toHaveLength(5)
    expect(ring?.[0]).toEqual([-0.002, 0.002])
  })

  it.each([
    ['somewhere', 'latitude, longitude'],
    ['0.002, -0.002\n0.002, 0.002', 'between 3 and 100'],
    ['0.002, -0.002\n-0.002, 0.002\n0.002, 0.002\n-0.002, -0.002', 'crosses or touches'],
    ['0.002, 0.001\n0.002, 0.002\n0.001, 0.002', 'centre must be inside'],
    ['0.002, 0\n0.002, 0\n-0.002, 0.002\n-0.002, -0.002', 'must be different'],
  ])('rejects the outline %j', (outline, text) => {
    const result = validateDraft({ ...draft, outline })
    expect(result.settings).toBeNull()
    expect(result.errors.parkOutline).toContain(text)
  })

  it('projects to metres and back, including across the antimeridian', () => {
    const center = { lat: 10, lng: 179.999 }
    const point = fromMeters(center, [500, -300])
    expect(point.lng).toBeLessThan(0)
    const [east, north] = toMeters(center, point)
    expect(east).toBeCloseTo(500, 6)
    expect(north).toBeCloseTo(-300, 6)
  })

  it('formats durations', () => {
    expect([duration(45), duration(120), duration(1027)]).toEqual(['45 s', '2 min', '17 min 7 s'])
  })
})

describe('removing a round', () => {
  const custom = { ...draft, roundSeconds: ['300', '240', '180', '120'], breakSeconds: ['40', '50', '60'] }

  it.each([
    [0, ['240', '180', '120'], ['50', '60']],
    [1, ['300', '180', '120'], ['40', '60']],
    [3, ['300', '240', '180'], ['40', '50']],
  ])('drops the break that belonged to round %i', (at, roundSeconds, breakSeconds) => {
    expect(removeRound(custom, at)).toMatchObject({ roundSeconds, breakSeconds })
  })
})
