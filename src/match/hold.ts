export const holdMs = 1_500

interface Options {
  onProgress(fraction: number): void
  onComplete(): void
  nowMs?: () => number
  durationMs?: number
}

/** Press-and-hold timer. Anything that interrupts the press must call cancel(). */
export function createHold({ onProgress, onComplete, nowMs = () => performance.now(), durationMs = holdMs }: Options) {
  let started: number | null = null
  let timer: ReturnType<typeof setInterval> | undefined
  function cancel() {
    clearInterval(timer)
    if (started === null) return
    started = null
    onProgress(0)
  }
  return {
    start() {
      if (started !== null) return
      started = nowMs()
      onProgress(0.01)
      timer = setInterval(() => {
        if (started === null) return
        const fraction = (nowMs() - started) / durationMs
        if (fraction < 1) {
          onProgress(Math.max(0.01, fraction))
          return
        }
        cancel()
        onComplete()
      }, 50)
    },
    cancel,
  }
}
