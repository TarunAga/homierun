import { expect, it, vi } from 'vitest'
import { createCues, cueGapMs, type CueOutput } from '../../src/match/cues'

function setup(plays = true) {
  let now = 0
  const output = {
    vibrationSupported: true, soundSupported: true,
    enableSound: vi.fn(async () => true), disableSound: vi.fn(),
    beep: vi.fn(() => plays), vibrate: vi.fn(() => true),
  } satisfies CueOutput
  return { output, cues: createCues(output, () => now), advance: (ms: number) => { now += ms } }
}

it('stays silent until the player opts in', () => {
  const { output, cues } = setup()
  expect(cues.emit('boundary')).toBe(false)
  expect(output.beep).not.toHaveBeenCalled()
  expect(output.vibrate).not.toHaveBeenCalled()
})

it('throttles each repeated cue on its own gap', () => {
  const { output, cues, advance } = setup()
  cues.set({ vibration: true })
  expect(cues.emit('boundary')).toBe(true)
  advance(cueGapMs.boundary - 1)
  expect(cues.emit('boundary')).toBe(false)
  expect(cues.emit('reveal')).toBe(true)
  advance(1)
  expect(cues.emit('boundary')).toBe(true)
  expect(output.vibrate).toHaveBeenCalledTimes(3)
  expect(output.beep).not.toHaveBeenCalled()
})

it('reports blocked playback and cuts off output when stopped', () => {
  const { output, cues } = setup(false)
  cues.stop()
  expect(output.vibrate).not.toHaveBeenCalled()
  cues.set({ sound: true, vibration: true })
  expect(cues.emit('end')).toBe('blocked')
  cues.stop()
  expect(output.vibrate).toHaveBeenLastCalledWith([0])
  expect(output.disableSound).toHaveBeenCalled()
  expect(cues.emit('weak')).toBe(false)
})
