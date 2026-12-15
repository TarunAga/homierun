import { expect, it } from 'vitest'
import { computeSchedule, defaultTiming } from '../../src/contracts'

it('reproduces every scheduled boundary in the default game', () => {
  const schedule = computeSchedule(defaultTiming)
  expect(schedule.totalSeconds).toBe(1027)
  expect(schedule.rounds.map(r => [r.radiusM, r.startSeconds, r.endSeconds, r.breakSeconds])).toEqual([
    [200, 30, 330, 30],
    [170, 360, 600, 26],
    [144.5, 626, 806, 22],
    [122.825, 828, 948, 19],
    [104.401, 967, 1027, 0],
  ])
})

it('uses the original radius to prevent accumulated rounding errors', () => {
  const schedule = computeSchedule({ startRadiusM: 100, shrinkPct: 6, roundSeconds: Array(6).fill(30) })
  expect(schedule.rounds.at(-1)?.radiusM).toBe(73.390)
})

it('allows extra walking time at 3 km without changing the minimum', () => {
  const large = { ...defaultTiming, startRadiusM: 3000 }
  const automatic = computeSchedule(large)
  expect(automatic.rounds.map(r => r.breakSeconds)).toEqual([450, 383, 326, 277, 0])
  expect(automatic.totalSeconds).toBe(2366)
  const extended = computeSchedule({ ...large, dispersalSeconds: 90, breakSeconds: [510, null, null, null] })
  expect(extended.rounds[0]?.minBreakSeconds).toBe(450)
  expect(extended.totalSeconds).toBe(2486)
})
