/** Every choice a live test makes comes from this number. Set TEST_SEED to repeat a run. */
export const seed = Number(process.env.TEST_SEED ??= String(Math.floor(Math.random() * 1e9)))
if (!Number.isInteger(seed)) throw new Error('TEST_SEED must be a whole number.')

/** Random numbers that depend only on the seed and this label, not on which test runs first. */
export function random(label: string) {
  let state = seed
  for (const char of label) state = Math.imul(state ^ char.codePointAt(0)!, 0x01000193)
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), state | 1)
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61)
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32
  }
}

export function shuffle<T>(items: readonly T[], next: () => number) {
  const left = [...items]
  return items.map(() => left.splice(Math.floor(next() * left.length), 1)[0]!)
}
