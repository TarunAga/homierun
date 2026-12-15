// Anchor the countdown to elapsed time so wall-clock corrections do not move a deadline.
export function createServerClock() {
  let sample: { start: number; midpoint: number; server: number } | undefined
  const nowMs = () => sample
    ? sample.server + (performance.now() - sample.midpoint)
    : Date.now()

  return {
    nowMs,
    observe(start: number, serverNow: string) {
      const midpoint = (start + performance.now()) / 2
      if (!sample || start >= sample.start) {
        sample = { start, midpoint, server: Date.parse(serverNow) }
      }
    },
    capture(time: string) {
      const age = Date.now() - Date.parse(time)
      if (!sample || age > 10_000 || age < -2_000) return null
      return new Date(nowMs() - age).toISOString()
    },
  }
}
