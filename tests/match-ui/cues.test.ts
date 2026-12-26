import { expect, it, vi } from 'vitest'
import { createCues, cueGapMs, tunes, type CueOutput } from '../../src/match/cues'

function setup(plays = true) {
  let now = 0
  const output = {
    vibrationSupported: true, soundSupported: true,
    enableSound: vi.fn(async () => true), disableSound: vi.fn(),
    beep: vi.fn(() => plays), play: vi.fn(() => plays), vibrate: vi.fn(() => true),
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

it('plays a taunt as its own tune, and a warning as beeps', () => {
  const { output, cues } = setup()
  cues.set({ sound: true })
  for (const kind of ['laugh', 'chicken', 'slow'] as const) {
    expect(cues.emit(kind)).toBe(true)
    expect(output.play).toHaveBeenLastCalledWith(tunes[kind])
  }
  expect(output.beep).not.toHaveBeenCalled()
  expect(cues.emit('offer')).toBe(true)
  expect(output.beep).toHaveBeenCalledWith(5, 1760)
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
