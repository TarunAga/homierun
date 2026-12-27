import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createHold, holdMs } from '../../src/match/hold'

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

function setup() {
  const onProgress = vi.fn()
  const onComplete = vi.fn()
  return { onProgress, onComplete, hold: createHold({ onProgress, onComplete, nowMs: () => Date.now() }) }
}

it('completes once after 1.5 seconds with progress on the way', () => {
  const { hold, onProgress, onComplete } = setup()
  expect(holdMs).toBe(1_500)
  hold.start()
  vi.advanceTimersByTime(750)
  expect(onProgress.mock.lastCall?.[0]).toBeCloseTo(0.5, 1)
  vi.advanceTimersByTime(700)
  expect(onComplete).not.toHaveBeenCalled()
  vi.advanceTimersByTime(3_000)
  expect(onComplete).toHaveBeenCalledTimes(1)
  expect(onProgress).toHaveBeenLastCalledWith(0)
})

it('resets on early release, and a second press starts over', () => {
  const { hold, onProgress, onComplete } = setup()
  hold.start()
  vi.advanceTimersByTime(1_400)
  hold.cancel()
  expect(onProgress).toHaveBeenLastCalledWith(0)
  hold.start()
  vi.advanceTimersByTime(1_400)
  expect(onComplete).not.toHaveBeenCalled()
  hold.cancel()
  vi.advanceTimersByTime(3_000)
  expect(onComplete).not.toHaveBeenCalled()
})
