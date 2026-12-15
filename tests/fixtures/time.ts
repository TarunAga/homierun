export function fakeClock(start = '2026-12-15T10:00:00.000Z') {
  let now = Date.parse(start)
  if (!Number.isFinite(now)) throw new RangeError('Invalid clock origin')
  return {
    nowMs: () => now,
    advance(ms: number) {
      if (!Number.isSafeInteger(ms) || ms < 0) throw new RangeError('Expected nonnegative milliseconds')
      now += ms
    },
  }
}
