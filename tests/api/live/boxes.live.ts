import { expect, it } from 'vitest'
import { defaultDraft, fromMeters, validateDraft } from '../../../src/lobby/settingsDraft'
import { freshQuota, guests } from './server'

const directions = [[0, 1], [1, 0], [0, -1], [-1, 0], [0.7071, 0.7071]] as const

/** The box furthest from the centre that the settings form still accepts, to the centimetre. */
function furthest(draft: typeof defaultDraft, [east, north]: typeof directions[number], limit: number) {
  const center = { lat: Number(draft.lat), lng: Number(draft.lng) }
  const at = (metres: number) => {
    const { lat, lng } = fromMeters(center, [east * metres, north * metres])
    return `${lat}, ${lng}`
  }
  const fits = (metres: number) => validateDraft({ ...draft, boxes: at(metres) }).settings !== null
  let [low, high] = [0, limit]
  expect(fits(low)).toBe(true)
  while (high - low > 0.01) {
    const middle = (low + high) / 2
    if (fits(middle)) low = middle
    else high = middle
  }
  return at(low)
}

it('accepts every box that the settings form accepts, up to its limit', async () => {
  const [leader] = await guests('Leader')
  const refused: string[] = []
  for (const lat of ['0', '40', '-60', '78']) {
    for (const [startRadiusM, half] of [['100', 0], ['3000', 0], ['3000', 2000]] as const) {
      const draft = { ...defaultDraft, lat, lng: '179.999', startRadiusM }
      const center = { lat: Number(lat), lng: 179.999 }
      if (half) {
        draft.outline = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([x, y]) => {
          const point = fromMeters(center, [x! * half, y! * half])
          return `${point.lat}, ${point.lng}`
        }).join('\n')
      }
      const boxes = directions.map(direction => furthest(draft, direction, Number(startRadiusM))).join('\n')
      const { settings, errors } = validateDraft({ ...draft, boxes })
      expect(errors).toEqual({})
      freshQuota()
      const reply = await leader!.call('preview_zones_v1', { settings: settings! })
      if (!reply.ok) refused.push(`${lat}, ${startRadiusM} m, park ${half}: ${reply.code}`)
    }
  }
  expect(refused).toEqual([])
})
