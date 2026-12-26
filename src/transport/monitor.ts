import type { Fix, RpcResponse, Snapshot, Transport } from '../contracts'
import { TransportError } from './session'

export interface WatchOptions {
  lobbyId: string
  onReply(reply: RpcResponse): void
  onError(error: TransportError): void
}

const heartbeatMs = 3000

function acceptsFix(state?: Snapshot) {
  return state?.phase === 'waiting' ||
    (state?.phase === 'active' && (!('eligible' in state) || state.eligible))
}

// One active lobby per guest. A replacement mount supersedes the previous observer.
export function createMonitor(transport: Transport, nowMs: () => number) {
  let detach: (() => void) | undefined
  return function watchLobby({ lobbyId, onReply, onError }: WatchOptions) {
    detach?.()
    const browser = globalThis.window as Window | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let inFlight: AbortController | undefined
    let stopped = false
    let snapshot: Snapshot | undefined
    let newest: Fix | undefined
    let captureFloor = Date.now()
    let notBefore = 0

    function suspend() {
      clearTimeout(timer)
      inFlight?.abort()
      inFlight = undefined
      newest = undefined
      snapshot = undefined
    }

    function stop() {
      if (stopped) return
      stopped = true
      suspend()
      document.removeEventListener('visibilitychange', visibility)
      browser?.removeEventListener('online', online)
      if (detach === stop) detach = undefined
    }

    function visibility() {
      suspend()
      if (!document.hidden) {
        captureFloor = Date.now()
        void poll()
      }
    }

    // Not every reconnection raises this event, so the heartbeat goes on trying as well.
    function online() { void poll() }

    function schedule(ms: number) {
      clearTimeout(timer)
      if (!stopped && !document.hidden) timer = setTimeout(poll, Math.max(0, ms, notBefore - performance.now()))
    }

    async function poll() {
      if (stopped || document.hidden || inFlight) return
      if (performance.now() < notBefore) return schedule(0)
      clearTimeout(timer)
      const controller = new AbortController()
      inFlight = controller
      const started = performance.now()
      const due = snapshot?.deadline && Date.parse(snapshot.deadline) <= nowMs()
      const fix = !due && acceptsFix(snapshot) && newest
      newest = undefined
      let delay = heartbeatMs
      try {
        const reply = await transport.call('sync_v1', { input: {
          lobbyId, requestId: crypto.randomUUID(),
          knownRevision: snapshot?.revision ?? null,
          roundIndex: snapshot?.phase === 'active' ? snapshot.roundIndex : null,
          ...(fix ? { fix } : {}),
        } }, controller.signal)
        if (controller.signal.aborted) return
        if (reply.ok) {
          if (reply.snapshot) {
            const next = reply.snapshot
            if (!acceptsFix(next) || next.phase !== snapshot?.phase ||
              (next.phase === 'active' && snapshot?.phase === 'active' && next.roundIndex !== snapshot.roundIndex)) {
              newest = undefined
              captureFloor = Date.now()
            }
            snapshot = next
          }
          if (snapshot?.phase === 'finished' || snapshot?.phase === 'cancelled') stop()
          const remaining = snapshot?.deadline ? Date.parse(snapshot.deadline) - nowMs() : Infinity
          // A deadline fetch can land just before the server transitions. Avoid a busy loop.
          delay = Math.min(Math.max(0, started + heartbeatMs - performance.now()),
            remaining <= 0 ? 250 : remaining)
        } else {
          if (reply.code === 'PHASE_CHANGED' || reply.code === 'STALE_VERSION') {
            if (snapshot) delay = 0
            snapshot = undefined
            newest = undefined
          }
          if (reply.code === 'NOT_MEMBER' || reply.code === 'FORBIDDEN') stop()
          if (reply.retryAfterMs !== undefined) notBefore = performance.now() + reply.retryAfterMs
        }
        onReply(reply)
      } catch (error) {
        if (controller.signal.aborted) return
        snapshot = undefined
        newest = undefined
        if (error instanceof TransportError && error.code === 'SUPERSEDED') return
        onError(error instanceof TransportError ? error : new TransportError('NETWORK'))
      } finally {
        if (inFlight === controller) {
          inFlight = undefined
          schedule(delay)
        }
      }
    }

    detach = stop
    document.addEventListener('visibilitychange', visibility)
    browser?.addEventListener('online', online)
    void poll()
    return {
      stop,
      refresh: poll,
      // The location owner supplies fresh browser timestamps. Never buffer hidden movement.
      offerFix(fix: Fix) {
        if (stopped || document.hidden || !acceptsFix(snapshot)) return
        const captured = Date.parse(fix.capturedAt)
        if (!Number.isFinite(captured) || captured < captureFloor || captured > Date.now() + 2000) return
        newest = fix
        captureFloor = captured + 1
      },
      discardFixes() {
        suspend()
        captureFloor = Date.now()
        void poll()
      },
    }
  }
}
