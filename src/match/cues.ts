import type { TauntSound } from '../contracts'

export type CueKind = 'weak' | 'boundary' | 'transition' | 'reveal' | 'out' | 'end' | 'box' | 'shield' | 'danger' | 'sonar'
  | 'offer' | 'snitched' | 'caught' | TauntSound

/** Minimum gap between repeats of one cue. */
export const cueGapMs: Record<CueKind, number> = {
  weak: 30_000, boundary: 15_000, transition: 3_000, reveal: 3_000, out: 3_000, end: 3_000,
  box: 3_000, shield: 3_000, danger: 15_000, sonar: 3_000,
  offer: 2_500, snitched: 3_000, caught: 3_000, laugh: 3_000, chicken: 3_000, slow: 3_000,
}
const patterns: Record<CueKind, number[]> = {
  weak: [120], boundary: [200, 100, 200], transition: [300], reveal: [200, 100, 200, 100, 200],
  out: [600, 200, 600], end: [500],
  box: [100, 100, 100], shield: [500, 100, 200], danger: [300, 100, 300, 100, 300], sonar: [80, 80, 80, 80, 80, 80, 80],
  offer: [150, 80, 150, 80, 150, 80, 150, 80, 150], snitched: [150, 100, 150, 100, 150, 100, 600], caught: [100, 100, 400],
  laugh: [80, 80, 80, 80, 80], chicken: [60, 60, 60, 60, 300], slow: [200, 100, 200, 100, 600],
}
/** Boxes sound higher, so that three beeps for a tagger nearby cannot pass for the reveal. */
const pitch: Partial<Record<CueKind, number>> = {
  box: 1320, shield: 1320, danger: 1320, sonar: 1320, offer: 1760, snitched: 1760, caught: 1760,
}

/** Start and length in seconds, then the pitch at both ends. */
export type Note = [at: number, length: number, fromHz: number, toHz: number]
/** The taunts are made from plain tones, so there is no recording to load. */
export const tunes: Record<TauntSound, Note[]> = {
  laugh: [0, 1, 2, 3, 4].map(i => [i * 0.17, 0.12, 760 - i * 60, 560 - i * 60]),
  chicken: [[0, 0.07, 620, 900], [0.14, 0.07, 620, 900], [0.28, 0.07, 620, 900], [0.42, 0.35, 700, 1500]],
  slow: [[0, 0.25, 466, 440], [0.3, 0.25, 440, 415], [0.6, 0.7, 415, 330]],
}

export interface CueOutput {
  vibrationSupported: boolean
  soundSupported: boolean
  /** Call from a tap. Resolves false when the browser refuses playback. */
  enableSound(): Promise<boolean>
  disableSound(): void
  /** Returns false when the sound could not be played. */
  beep(pulses: number, hz?: number): boolean
  /** Like beep, for a few sliding notes. */
  play(notes: Note[]): boolean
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
      const played = !sound || (kind in tunes ? output.play(tunes[kind as TauntSound])
        : output.beep(Math.ceil(patterns[kind].length / 2), pitch[kind]))
      return played ? true : 'blocked' as const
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
      return this.play(Array.from({ length: pulses }, (_, i): Note => [i * 0.25, 0.15, hz, hz]))
    },
    play(notes) {
      if (!context || context.state !== 'running') {
        void context?.resume().catch(() => {})
        return false
      }
      try {
        for (const [at, length, from, to] of notes) {
          const start = context.currentTime + at
          const oscillator = context.createOscillator()
          const gain = context.createGain()
          oscillator.frequency.value = from
          if (to !== from) oscillator.frequency.linearRampToValueAtTime(to, start + length)
          gain.gain.value = 0.2
          oscillator.connect(gain)
          gain.connect(context.destination)
          oscillator.start(start)
          oscillator.stop(start + length)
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
