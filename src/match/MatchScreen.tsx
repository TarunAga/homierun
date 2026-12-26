import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import type { MapView } from '../contracts'
import { deviceStore } from '../deviceStore'
import { LocationPermission, TrackingStatus } from '../location/status'
import {
  createMatchController, type MatchController, type MatchPorts, type MatchState, type MatchStorage,
  type WatchLobby,
} from './controller'
import { boxesLeft } from './boxes'
import { BoxStatus } from './BoxStatus'
import { createBrowserCueOutput, type CueOutput } from './cues'
import { MoveStatus, Offer, Taunt } from './MoveCards'
import { PocketMode } from './PocketMode'
import {
  awayText, edgeDistanceText, edgeInfo, edgeWarnings, eliminationText, formatRadius, formatSeconds, isFirstBreak,
  isLive, isSealed, outcomeOf, outcomeText, phaseTitle, resultText, selfRole, timerLabel, viewKind, type LiveSnapshot,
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
  /** The match is being played. */
  onLive?: (lobbyId: string) => void
  /** The match finished or was cancelled. This screen also renders that result itself. */
  onEnded?: (lobbyId: string) => void
  cueOutput?: CueOutput
  storage?: MatchStorage | null
}

function Roster({ snapshot }: { snapshot: Exclude<MatchState['snapshot'], null> }) {
  return <section aria-labelledby="match-roster">
    <h2 id="match-roster">Players ({snapshot.roster.length})</h2>
    <ul className="match__roster">
      {snapshot.roster.map(member => {
        // Read role and outcome only where the server publishes them.
        const revealed = !isSealed(snapshot) && snapshot.phase !== 'cancelled' && snapshot.phase !== 'waiting'
        const role = revealed && 'role' in member ? member.role as 'tagger' | 'hider' : null
        const outcome = revealed ? outcomeOf(member) : null
        return <li key={member.seatId}>
          <span className="match__name">
            <bdi>{member.name}</bdi>
            {member.seatId === snapshot.selfSeatId && <span className="match__tag">You</span>}
          </span>
          {role && <span className="match__role">
            {role === 'tagger' ? 'Tagger' : 'Hider'}
            {outcome ? ` · ${outcomeText[outcome]}` : role === 'hider' ? ' · Still in' : ''}
          </span>}
        </li>
      })}
    </ul>
  </section>
}

function Reveal({ snapshot }: { snapshot: LiveSnapshot }) {
  const taggers = snapshot.roster.filter(member => 'role' in member && member.role === 'tagger')
  const role = selfRole(snapshot)
  if (!role) return null
  return <section className="match__card" aria-labelledby="match-reveal">
    <h2 id="match-reveal">You are a {role}</h2>
    <p>{taggers.length === 1 ? 'Tagger' : 'Taggers'}: {taggers.map((member, index) =>
      <span key={member.seatId}>{index > 0 && ', '}<bdi className="match__name">{member.name}</bdi></span>)}</p>
  </section>
}

const lostText = (state: MatchState) => state.sessionLost
  ? 'Couldn’t restore your guest session. Retrying… A seat belongs to the browser that joined, so open the game there.'
  : 'Can’t reach the game server. Reconnecting…'

/** Takes focus when it replaces a live screen whose controls are gone. */
function FocusedHeading({ children }: { children: ReactNode }) {
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => { heading.current?.focus() }, [])
  return <h1 ref={heading} tabIndex={-1}>{children}</h1>
}

function Ended({ snapshot, onHome }: { snapshot: Exclude<MatchState['snapshot'], null>, onHome: () => void }) {
  const result = snapshot.phase === 'finished' ? resultText(snapshot.result) : null
  const self = snapshot.phase === 'finished'
    ? snapshot.roster.find(member => member.seatId === snapshot.selfSeatId) : undefined
  return <>
    <FocusedHeading>{result ? result.title : 'Match cancelled'}</FocusedHeading>
    <p>{result ? result.detail : 'No winner was decided.'}</p>
    {self && <p className="match__card">
      {self.role === 'tagger' ? 'You were a tagger.' : `Your result: ${outcomeText[self.outcome]}`}
    </p>}
    <p>Location sharing has stopped.</p>
    <Roster snapshot={snapshot} />
    <button type="button" className="match__primary" onClick={onHome}>Back to home</button>
  </>
}

function ZoneMap({ ports, snapshot, boxes, position, paused }: {
  ports: MatchPorts
  snapshot: LiveSnapshot
  boxes: MatchState['boxes']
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
      boxes: boxesLeft(snapshot, boxes),
    })
    if (!paused) view.resume()
  }, [ports, snapshot, boxes, position, paused])

  return <div ref={node} className="match__map" hidden={paused} />
}

function Alerts({ state, controller, output }: {
  state: MatchState
  controller: MatchController
  output: CueOutput
}) {
  return <fieldset className="match__alerts">
    <legend>Alerts</legend>
    <div className="match__actions">
      <button type="button" aria-pressed={state.sound !== 'off'} disabled={!output.soundSupported}
        onClick={() => void controller.setSound(state.sound !== 'on')}>
        Sound: {state.sound === 'on' ? 'on' : state.sound === 'blocked' ? 'blocked, tap to retry' : 'off'}
      </button>
      <button type="button" aria-pressed={state.vibration} disabled={!output.vibrationSupported}
        onClick={() => controller.setVibration(!state.vibration)}>
        Vibration: {state.vibration ? 'on' : 'off'}
      </button>
    </div>
    {!output.vibrationSupported && <p>This browser does not support vibration.</p>}
    <p>Warnings always appear as text. A silent or ringer switch can mute sound.</p>
  </fieldset>
}

function Live({ state, snapshot, controller, ports, output }: {
  state: MatchState
  snapshot: LiveSnapshot
  controller: MatchController
  ports: MatchPorts
  output: CueOutput
}) {
  const pocketButton = useRef<HTMLButtonElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  // The stopped and spectator cards never appear together.
  const status = useRef<HTMLDivElement>(null)
  const spectator = viewKind(snapshot) === 'spectator'
  const { pocket, needsConsent } = state
  const offered = Boolean(state.moves?.offer)
  const stopped = state.stopped !== 'no'
  const shown = useRef<{ pocket: boolean, stopped: boolean, spectator: boolean, needsConsent: boolean, offered: boolean }>(null)
  useEffect(() => {
    const before = shown.current
    shown.current = { pocket, stopped, spectator, needsConsent, offered }
    if (!before) return
    // Each of these removes the control the player just used, which drops focus to the body.
    const left = before.pocket && !pocket
    const removed = left || before.stopped !== stopped || (!before.spectator && spectator)
      || (before.needsConsent && !needsConsent) || (before.offered && !offered)
    if (!removed || (document.activeElement && document.activeElement !== document.body)) return
    const target = (left && pocketButton.current) || status.current || heading.current
    target?.focus()
  }, [pocket, stopped, spectator, needsConsent, offered])

  const sharing = !spectator && !stopped
  const edge = edgeInfo({
    center: snapshot.settings.center, current: snapshot.currentZone,
    next: snapshot.nextZone, position: state.position,
  })
  const urgent = edge.state === 'outside' || edge.state === 'uncertain' || edge.state === 'near'

  return <>
    <main className="match" inert={state.pocket}>
      <p className="match__eyebrow">{spectator ? 'Spectating' : 'HomieRun'}</p>
      <h1 ref={heading} tabIndex={-1}>{phaseTitle(snapshot)}</h1>
      {spectator && <div className="match__card" ref={status} tabIndex={-1}>{eliminationText(snapshot)}</div>}
      {!spectator && !state.pocket && <Offer state={state} snapshot={snapshot} controller={controller} />}
      <div className="match__timer">
        <span id="match-timer-label">{timerLabel(snapshot)}</span>
        <strong role="timer" aria-live="off" aria-labelledby="match-timer-label">
          {state.secondsLeft === null ? 'Syncing' : formatSeconds(state.secondsLeft)}
        </strong>
      </div>
      {state.connection === 'lost' && <div className="match__card" role="status">
        <p>{lostText(state)}</p>
        <button type="button" onClick={controller.retryConnection}>Retry now</button>
      </div>}

      {state.awaySeconds !== null && !spectator
        && <p className="match__warning match__warning--urgent" role="status">{awayText(state.awaySeconds)}</p>}

      {(isFirstBreak(snapshot) || state.reveal) && <Reveal snapshot={snapshot} />}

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

      {sharing && <MoveStatus state={state} snapshot={snapshot} />}
      {sharing && <BoxStatus state={state} snapshot={snapshot} />}
      {sharing && <Taunt state={state} snapshot={snapshot} controller={controller} />}

      {sharing && state.needsConsent && <div className="match__card">
        <LocationPermission permission={state.permission} onEnable={controller.shareLocation} />
      </div>}
      {!spectator && stopped && <div className="match__card" ref={status} tabIndex={-1}>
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
          {sharing && boxesLeft(snapshot, state.boxes) && <li className="match__zone-box">Yellow dot: mystery box</li>}
        </ul>
        <ZoneMap ports={ports} snapshot={snapshot} boxes={sharing ? state.boxes : null} position={sharing ? state.position : null} paused={state.pocket} />
      </section>

      {sharing && <section className="match__card" aria-label="Pocket Mode">
        <button type="button" className="match__primary" ref={pocketButton} onClick={controller.enterPocket}>
          Pocket Mode
        </button>
        <p>Keep your phone unlocked and this tab open. Locking the phone or switching apps can stop GPS.</p>
      </section>}
      {!spectator && state.stopped === 'no' && <Alerts state={state} controller={controller} output={output} />}
      <Roster snapshot={snapshot} />

      {!spectator && state.stopped === 'no' && <div className="match__bar">
        <button type="button" className="match__stop" onClick={controller.stopSharing}>Stop sharing</button>
      </div>}
    </main>
    {state.pocket && <PocketMode state={state} snapshot={snapshot} edge={edge} controller={controller} />}
  </>
}

/** Live play and results for one lobby, driven by the phase in the server snapshot. */
export function MatchScreen(props: MatchScreenProps) {
  // A new lobby gets a fresh controller, location watch and sync loop.
  return <Connected key={props.lobbyId} {...props} />
}

const idle = () => () => {}

function Connected({
  lobbyId, ports, watchLobby, onHome, onWaiting, onLive, onEnded, cueOutput, storage,
}: MatchScreenProps) {
  const [options] = useState(() => ({
    lobbyId, ports, watchLobby,
    cueOutput: cueOutput ?? createBrowserCueOutput(),
    storage: storage === undefined ? deviceStore : storage,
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
  const live = isLive(snapshot)

  useEffect(() => {
    if (phase === 'waiting') onWaiting?.(lobbyId)
    if (phase === 'finished' || phase === 'cancelled') onEnded?.(lobbyId)
    // Navigation callbacks fire once per phase, whatever their identity.
  }, [phase, lobbyId])
  useEffect(() => { if (live) onLive?.(lobbyId) }, [live, lobbyId])

  if (!state || !controller) return <main className="match"><p role="status">Loading the match…</p></main>

  const gone = state.connection === 'gone'
  return <>
    <p className="match__sr" aria-live="polite" aria-atomic="true">{state.announcement}</p>
    {gone && (!snapshot || isLive(snapshot)) ? <main className="match">
      <FocusedHeading>This game is no longer available</FocusedHeading>
      <p>It may have expired, or you are no longer in it. Location sharing has stopped.</p>
      {state.results !== 'none' && <div className="match__card">
        <p role="status">{state.results === 'checking' ? 'Checking for finished results…'
          : 'Couldn’t check for finished results.'}</p>
        <button type="button" aria-disabled={state.results === 'checking'} onClick={controller.retryResults}>
          Check for results again
        </button>
      </div>}
      <button type="button" className="match__primary" onClick={onHome}>Back to home</button>
    </main> : !snapshot ? <main className="match">
      <h1>Connecting</h1>
      <p role="status">{state.connection === 'lost'
        ? lostText(state) : 'Loading the match…'}</p>
      <button type="button" onClick={controller.retryConnection}>Retry now</button>
      <button type="button" onClick={onHome}>Back to home</button>
    </main> : isLive(snapshot)
      ? <Live state={state} snapshot={snapshot} controller={controller} ports={options.ports}
        output={options.cueOutput} />
      : snapshot.phase === 'waiting' ? <main className="match">
        <h1>Waiting to start</h1>
        <p>This match has not started yet.</p>
        <button type="button" className="match__primary" onClick={onHome}>Back to home</button>
      </main> : <main className="match"><Ended snapshot={snapshot} onHome={onHome} /></main>}
  </>
}
