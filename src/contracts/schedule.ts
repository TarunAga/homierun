type Timing = {
  startRadiusM: number
  shrinkPct: number
  roundSeconds: readonly number[]
  dispersalSeconds?: number
  breakSeconds?: readonly (number | null)[] | undefined
}

// Calculate from the original radius in millimetres. Round half up only once
// per round, including when a binary float would land just below a tie.
export function computeSchedule(settings: Timing) {
  const startMm = BigInt(Math.round(settings.startRadiusM * 1000))
  const retain = BigInt(100 - settings.shrinkPct)
  function radiusMm(index: number) {
    const scale = 100n ** BigInt(index)
    return Number((startMm * retain ** BigInt(index) + scale / 2n) / scale)
  }

  let cursor = settings.dispersalSeconds ?? 30
  const rounds = settings.roundSeconds.map((duration, index) => {
    const startSeconds = cursor
    const endSeconds = startSeconds + duration
    const mm = radiusMm(index)
    const last = index === settings.roundSeconds.length - 1
    const minBreakSeconds = last ? 0 : Math.max(15, Math.ceil((mm - radiusMm(index + 1)) / 1000))
    const breakSeconds = last ? 0 : settings.breakSeconds?.[index] ?? minBreakSeconds
    cursor = endSeconds + breakSeconds
    return { radiusM: mm / 1000, startSeconds, endSeconds, minBreakSeconds, breakSeconds }
  })
  return { rounds, totalSeconds: cursor }
}
