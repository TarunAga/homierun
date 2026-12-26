import { useEffect, useRef, useState } from 'react'
import { TrackingStatus, WakeLockFeedback } from '../location/status'
import { BoxStatus } from './BoxStatus'
import type { MatchController, MatchState } from './controller'
import { createHold } from './hold'
import { awayText, edgeDistanceText, edgeWarnings, formatSeconds, type edgeInfo, type LiveSnapshot, phaseTitle,
  timerLabel } from './view'

function HoldToReturn({ onComplete }: { onComplete: () => void }) {
  const [progress, setProgress] = useState(0)
  const pointer = useRef<number | null>(null)
  const complete = useRef(onComplete)
  const hold = useRef<ReturnType<typeof createHold>>(null)

  useEffect(() => {
    complete.current = onComplete
  }, [onComplete])

  useEffect(() => {
    const active = createHold({ onProgress: setProgress, onComplete: () => complete.current() })
    hold.current = active
    // Lost visibility or focus must never leave a press running in a pocket.
    const cancel = () => { pointer.current = null; active.cancel() }
    document.addEventListener('visibilitychange', cancel)
    window.addEventListener('blur', cancel)
    return () => {
      cancel()
      document.removeEventListener('visibilitychange', cancel)
      window.removeEventListener('blur', cancel)
    }
  }, [])

  function release(id?: number) {
    if (id !== undefined && id !== pointer.current) return
    pointer.current = null
    hold.current?.cancel()
  }

  return <button type="button" className="pocket__hold"
    onPointerDown={event => {
      if (event.button !== 0 || pointer.current !== null) return
      pointer.current = event.pointerId
      hold.current?.start()
    }}
    onPointerUp={event => release(event.pointerId)}
    onPointerCancel={event => release(event.pointerId)}
    onPointerLeave={event => release(event.pointerId)}
    onPointerMove={event => {
      const box = event.currentTarget.getBoundingClientRect()
      if (event.clientX < box.left || event.clientX > box.right
        || event.clientY < box.top || event.clientY > box.bottom) release(event.pointerId)
    }}
    onContextMenu={event => event.preventDefault()}
    onKeyDown={event => {
      if (event.key !== 'Enter' && event.key !== ' ') return
      event.preventDefault()
      if (!event.repeat) hold.current?.start()
    }}
    onKeyUp={event => {
      if (event.key === 'Enter' || event.key === ' ') release()
    }}
    onBlur={() => release()}>
    <span className="pocket__progress" style={{ transform: `scaleX(${progress})` }} aria-hidden="true" />
    <span className="pocket__hold-label">Return to map</span>
    <small>{progress > 0 ? 'Keep holding…' : 'Hold for 1.5 seconds'}</small>
  </button>
}

export function PocketMode({ state, snapshot, edge, controller }: {
  state: MatchState
  snapshot: LiveSnapshot
  edge: ReturnType<typeof edgeInfo>
  controller: MatchController
}) {
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => { heading.current?.focus() }, [])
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
    <HoldToReturn onComplete={controller.exitPocket} />
  </div>
}
