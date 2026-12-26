import type { MatchState } from './controller'
import { boxStatus } from './boxes'
import type { LiveSnapshot } from './view'

/** The player's own mystery box or power, on the map view and in Pocket Mode. */
export function BoxStatus({ state, snapshot }: { state: MatchState, snapshot: LiveSnapshot }) {
  const status = boxStatus({
    snapshot, boxes: state.boxes, position: state.position, safeSeconds: state.safeSeconds,
    blocked: state.blocked, connected: state.connection === 'ok' && !state.resuming,
    tracked: state.serverTracking === 'good',
  })
  if (!status) return null
  return <section className={status.urgent ? 'match__box match__warning--urgent' : 'match__box'} aria-label="Mystery box">
    <strong>{status.title}</strong>
    <p>{status.text}</p>
  </section>
}
