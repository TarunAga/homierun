export type CueKind = 'weak' | 'boundary' | 'transition' | 'reveal' | 'out' | 'end' | 'box' | 'shield' | 'danger' | 'sonar'

/** Minimum gap between repeats of one cue. */
export const cueGapMs: Record<CueKind, number> = {
  weak: 30_000, boundary: 15_000, transition: 3_000, reveal: 3_000, out: 3_000, end: 3_000,
  box: 3_000, shield: 3_000, danger: 15_000, sonar: 3_000,
}
const patterns: Record<CueKind, number[]> = {
  weak: [120], boundary: [200, 100, 200], transition: [300], reveal: [200, 100, 200, 100, 200],
  out: [600, 200, 600], end: [500],
  box: [100, 100, 100], shield: [500, 100, 200], danger: [300, 100, 300, 100, 300], sonar: [80, 80, 80, 80, 80, 80, 80],
}
/** Boxes sound higher, so that three beeps for a tagger nearby cannot pass for the reveal. */
const pitch: Partial<Record<CueKind, number>> = { box: 1320, shield: 1320, danger: 1320, sonar: 1320 }

export interface CueOutput {
  vibrationSupported: boolean
  soundSupported: boolean
  /** Call from a tap. Resolves false when the browser refuses playback. */
  enableSound(): Promise<boolean>
  disableSound(): void
  /** Returns false when the sound could not be played. */
  beep(pulses: number, hz?: number): boolean
  vibrate(pattern: number[]): boolean
}

export function createCues(output: CueOutput, nowMs: () => number) {
  const last = new Map<CueKind, number>()
  let sound = false
  let vibration = false
  return {
    set(options: { sound?: boolean, vibration?: boolean }) {
      sound = options.sound ?? sound
      vibration = options.vibration ?? vibration
    },
    /** Returns false when throttled or nothing is opted in. */
    emit(kind: CueKind) {
      if (!sound && !vibration) return false
      const now = nowMs()
      if (now - (last.get(kind) ?? -Infinity) < cueGapMs[kind]) return false
      last.set(kind, now)
      if (vibration) output.vibrate(patterns[kind])
      return !sound || output.beep(Math.ceil(patterns[kind].length / 2), pitch[kind]) ? true : 'blocked' as const
    },
    stop() {
      // Cancelling a vibration nobody opted into would still count as a call without a tap.
      if (vibration) output.vibrate([0])
      sound = false
      vibration = false
      output.disableSound()
    },
  }
}

export function createBrowserCueOutput(): CueOutput {
  let context: AudioContext | undefined
  const Audio = globalThis.AudioContext
  const canVibrate = typeof globalThis.navigator?.vibrate === 'function'
  return {
    vibrationSupported: canVibrate,
    soundSupported: Boolean(Audio),
    async enableSound() {
      if (!Audio) return false
      try {
        context ??= new Audio()
        // iOS can leave resume() pending forever, so do not wait on it without a limit.
        await Promise.race([context.resume(), new Promise(resolve => setTimeout(resolve, 1_000))])
        return context.state === 'running'
      } catch {
        return false
      }
    },
    disableSound() {
      void context?.close().catch(() => {})
      context = undefined
    },
    beep(pulses, hz = 880) {
      if (!context || context.state !== 'running') {
        void context?.resume().catch(() => {})
        return false
      }
      try {
        for (let i = 0; i < pulses; i++) {
          const oscillator = context.createOscillator()
          const gain = context.createGain()
          oscillator.frequency.value = hz
          gain.gain.value = 0.2
          oscillator.connect(gain)
          gain.connect(context.destination)
          oscillator.start(context.currentTime + i * 0.25)
          oscillator.stop(context.currentTime + i * 0.25 + 0.15)
        }
        return true
      } catch {
        return false
      }
    },
    vibrate(pattern) {
      try {
        return canVibrate && globalThis.navigator.vibrate(pattern)
      } catch {
        return false
      }
    },
  }
}
