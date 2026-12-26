import { useEffect, useRef } from 'react'
import { TrackingStatus, WakeLockFeedback } from '../location/status'
import { BoxStatus } from './BoxStatus'
import type { MatchController, MatchState } from './controller'
import { HoldButton } from './HoldButton'
import { MoveStatus, Offer } from './MoveCards'
import { awayText, edgeDistanceText, edgeWarnings, formatSeconds, type edgeInfo, type LiveSnapshot, phaseTitle,
  timerLabel } from './view'

export function PocketMode({ state, snapshot, edge, controller }: {
  state: MatchState
  snapshot: LiveSnapshot
  edge: ReturnType<typeof edgeInfo>
  controller: MatchController
}) {
  const heading = useRef<HTMLHeadingElement>(null)
  const offered = Boolean(state.moves?.offer)
  useEffect(() => {
    // On opening, and when the answered offer takes the focused button away. Escape needs focus in here.
    if (!offered && (!document.activeElement?.closest('.pocket'))) heading.current?.focus()
  }, [offered])
  useEffect(() => {
    // A swipe in a pocket must not scroll the page underneath or pull it to refresh.
    const { style } = document.documentElement
    const previous = { overflow: style.overflow, overscroll: style.overscrollBehavior }
    style.overflow = 'hidden'
    style.overscrollBehavior = 'none'
    return () => {
      style.overflow = previous.overflow
      style.overscrollBehavior = previous.overscroll
    }
  }, [])
  const urgent = edge.state === 'outside' || edge.state === 'uncertain' || edge.state === 'near'

  return <div className="pocket" role="dialog" aria-labelledby="pocket-title"
    onKeyDown={event => { if (event.key === 'Escape') controller.exitPocket() }}>
    <button type="button" className="pocket__stop" onClick={controller.stopSharing}>Stop sharing</button>
    <Offer state={state} snapshot={snapshot} controller={controller} hold />
    <div className="pocket__body">
      <h1 id="pocket-title" ref={heading} tabIndex={-1}>Pocket Mode</h1>
      <p>{phaseTitle(snapshot)}</p>
      <p className="pocket__label">{timerLabel(snapshot)}</p>
      <p className="pocket__time" role="timer" aria-live="off">
        {state.secondsLeft === null ? 'Syncing' : formatSeconds(state.secondsLeft)}
      </p>
      <p className={urgent ? 'match__warning match__warning--urgent' : 'match__warning'} role="status">
        {urgent && <span aria-hidden="true">⚠ </span>}{edgeWarnings[edge.state]}
      </p>
      <p>Edge: {edgeDistanceText(edge)}</p>
      <MoveStatus state={state} snapshot={snapshot} />
      <BoxStatus state={state} snapshot={snapshot} />
      {state.awaySeconds !== null && <p className="match__warning" role="status">{awayText(state.awaySeconds)}</p>}
      <TrackingStatus health={state.health} connected={state.connection === 'ok'} />
      {state.resuming && (state.wake === 'released' || state.wake === 'denied')
        ? <p role="status">Screen wake lock was released. Your screen may sleep. HomieRun will ask for it again
          as soon as the game reconnects.</p>
        : <WakeLockFeedback status={state.wake} onRetry={controller.retryWakeLock} />}
      <p className="pocket__note">Keep your phone unlocked and this tab open.</p>
    </div>
    <button type="button" className="match__skip" onClick={controller.exitPocket}>
      Exit Pocket Mode without holding
    </button>
    <HoldButton label="Return to map" hint="Hold for 1.5 seconds" onComplete={controller.exitPocket} />
  </div>
}
