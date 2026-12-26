import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { MapView } from '../contracts'
import { LocationPermission, TrackingStatus } from '../location/status'
import {
  createMatchController, type MatchController, type MatchPorts, type MatchState, type MatchStorage,
  type WatchLobby,
} from './controller'
import { createBrowserCueOutput, type CueOutput } from './cues'
import {
  awayText, edgeDistanceText, edgeInfo, edgeWarnings, formatRadius, formatSeconds, isLive,
  phaseTitle, timerLabel, viewKind, type LiveSnapshot,
} from './view'
import './match.css'

export interface MatchScreenProps {
  lobbyId: string
  /** Keep these stable. They are read once for each lobbyId. */
  ports: MatchPorts
  watchLobby: WatchLobby
  onHome: () => void
  /** The route points at a lobby that has not started. */
  onWaiting?: (lobbyId: string) => void
  /** The match finished or was cancelled. This screen also renders that result itself. */
  onEnded?: (lobbyId: string) => void
  cueOutput?: CueOutput
  storage?: MatchStorage | null
}

function sessionStore(): MatchStorage | null {
  try { return window.sessionStorage } catch { return null }
}

function Roster({ snapshot }: { snapshot: Exclude<MatchState['snapshot'], null> }) {
  return <section aria-labelledby="match-roster">
    <h2 id="match-roster">Players ({snapshot.roster.length})</h2>
    <ul className="match__roster">
      {snapshot.roster.map(member => {
        return <li key={member.seatId}>
          <span className="match__name">
            <bdi>{member.name}</bdi>
            {member.seatId === snapshot.selfSeatId && <span className="match__tag">You</span>}
          </span>
        </li>
      })}
    </ul>
  </section>
}

function ZoneMap({ ports, snapshot, position, paused }: {
  ports: MatchPorts
  snapshot: LiveSnapshot
  position: MatchState['position']
  paused: boolean
}) {
  const node = useRef<HTMLDivElement>(null)
  const map = useRef<MapView>(null)

  useEffect(() => {
    if (!node.current) return
    const view = ports.mountMap(node.current)
    map.current = view
    return () => {
      map.current = null
      view.destroy()
    }
  }, [ports])

  useEffect(() => {
    const view = map.current
    if (!view) return
    if (paused) view.pause()
    view.render({
      center: snapshot.settings.center, current: snapshot.currentZone, next: snapshot.nextZone, position,
    })
    if (!paused) view.resume()
  }, [ports, snapshot, position, paused])

  return <div ref={node} className="match__map" hidden={paused} />
}

function Live({ state, snapshot, controller, ports }: {
  state: MatchState
  snapshot: LiveSnapshot
  controller: MatchController
  ports: MatchPorts
}) {
  const spectator = viewKind(snapshot) === 'spectator'
  const sharing = !spectator && state.stopped === 'no'
  const edge = edgeInfo({
    center: snapshot.settings.center, current: snapshot.currentZone,
    next: snapshot.nextZone, position: state.position,
  })
  const urgent = edge.state === 'outside' || edge.state === 'uncertain' || edge.state === 'near'
  return <>
    <main className="match">
      <p className="match__eyebrow">HomieRun</p>
      <h1>{phaseTitle(snapshot)}</h1>
      <div className="match__timer">
        <span id="match-timer-label">{timerLabel(snapshot)}</span>
        <strong role="timer" aria-live="off" aria-labelledby="match-timer-label">
          {state.secondsLeft === null ? 'Syncing' : formatSeconds(state.secondsLeft)}
        </strong>
      </div>
      {state.connection === 'lost' && <div className="match__card" role="status">
        <p>Can’t reach the game server. Reconnecting…</p>
        <button type="button" onClick={controller.retryConnection}>Retry now</button>
      </div>}

      {state.awaySeconds !== null && !spectator
        && <p className="match__warning match__warning--urgent" role="status">{awayText(state.awaySeconds)}</p>}

      {sharing && <section className="match__status" aria-label="Your position">
        <p className="match__distance">
          <span>Distance to edge</span>
          <strong>{edgeDistanceText(edge)}</strong>
        </p>
        <p className={urgent ? 'match__warning match__warning--urgent' : 'match__warning'} role="status">
          {urgent && <span aria-hidden="true">⚠ </span>}{edgeWarnings[edge.state]}
        </p>
        {(!state.needsConsent || state.health === 'denied') && <TrackingStatus health={state.health} connected={state.connection === 'ok'} />}
        {snapshot.phase === 'active' && (state.serverTracking === 'weak' || state.serverTracking === 'stale')
          && <p>The game server {state.serverTracking === 'weak' ? 'has only a weak' : 'has no recent'} reading
            from you.</p>}
      </section>}

      {sharing && state.needsConsent && <div className="match__card">
        <LocationPermission permission={state.permission} onEnable={controller.shareLocation} />
      </div>}
      {!spectator && state.stopped !== 'no' && <div className="match__card">
        <p role="status">
          {state.stopped === 'sending' ? 'Sharing stopped on this phone. Telling the server…'
            : state.stopped === 'confirmed' ? 'Location sharing is off.'
              : 'Sharing stopped on this phone. The server has not confirmed it yet.'}
        </p>
        <p>The match clock keeps running and tracking gaps count against you.</p>
        <button type="button" onClick={controller.shareLocation}>Share location again</button>
      </div>}

      <section aria-label="Zones">
        <ul className="match__zones">
          <li>{snapshot.phase === 'intermission' ? 'New zone' : 'Current zone'}:
            {' '}{formatRadius(snapshot.currentZone.radiusM)} radius
            {snapshot.currentZone.boundary && ', limited by the park boundary'}</li>
          <li>{snapshot.nextZone
            ? `Next zone: ${formatRadius(snapshot.nextZone.radiusM)} radius`
            : 'Final round: no next zone'}</li>
        </ul>
        <ZoneMap ports={ports} snapshot={snapshot} position={sharing ? state.position : null} paused={false} />
      </section>

      <Roster snapshot={snapshot} />

      {!spectator && state.stopped === 'no' && <div className="match__bar">
        <button type="button" className="match__stop" onClick={controller.stopSharing}>Stop sharing</button>
      </div>}
    </main>
  </>
}

/** Live play and results for one lobby, driven by the phase in the server snapshot. */
export function MatchScreen(props: MatchScreenProps) {
  // A new lobby gets a fresh controller, location watch and sync loop.
  return <Connected key={props.lobbyId} {...props} />
}

const idle = () => () => {}

function Connected({
  lobbyId, ports, watchLobby, onHome, onWaiting, onEnded, cueOutput, storage,
}: MatchScreenProps) {
  const [options] = useState(() => ({
    lobbyId, ports, watchLobby,
    cueOutput: cueOutput ?? createBrowserCueOutput(),
    storage: storage === undefined ? sessionStore() : storage,
  }))
  const [controller, setController] = useState<MatchController | null>(null)

  useEffect(() => {
    // Created here so a StrictMode remount never leaves a second watch or loop behind.
    const active = createMatchController(options)
    setController(active)
    active.start()
    return active.destroy
  }, [options])

  const state = useSyncExternalStore(
    controller?.subscribe ?? idle, () => controller?.getState() ?? null)
  const snapshot = state?.snapshot ?? null
  const phase = snapshot?.phase

  useEffect(() => {
    if (phase === 'waiting') onWaiting?.(lobbyId)
    if (phase === 'finished' || phase === 'cancelled') onEnded?.(lobbyId)
    // Navigation callbacks fire once per phase, whatever their identity.
  }, [phase, lobbyId])

  if (!state || !controller) return <main className="match"><p role="status">Loading the match…</p></main>

  const gone = state.connection === 'gone'
  return <>
    <p className="match__sr" aria-live="polite" aria-atomic="true">{state.announcement}</p>
    {gone && (!snapshot || isLive(snapshot)) ? <main className="match">
      <h1>This game is no longer available</h1>
      <p>It may have expired, or you are no longer in it. Location sharing has stopped.</p>
      <button type="button" className="match__primary" onClick={onHome}>Back to home</button>
    </main> : !snapshot ? <main className="match">
      <h1>Connecting</h1>
      <p role="status">{state.connection === 'lost'
        ? 'Can’t reach the game server. Reconnecting…' : 'Loading the match…'}</p>
      <button type="button" onClick={controller.retryConnection}>Retry now</button>
      <button type="button" onClick={onHome}>Back to home</button>
    </main> : isLive(snapshot)
      ? <Live state={state} snapshot={snapshot} controller={controller} ports={options.ports} />
      : snapshot.phase === 'waiting' ? <main className="match">
        <h1>Waiting to start</h1>
        <p>This match has not started yet.</p>
        <button type="button" className="match__primary" onClick={onHome}>Back to home</button>
      </main> : <main className="match">
        <h1>{phaseTitle(snapshot)}</h1>
        <button type="button" className="match__primary" onClick={onHome}>Back to home</button>
      </main>}
  </>
}
