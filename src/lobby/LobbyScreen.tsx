import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import type { GamePorts } from '../contracts'
import { isStopRemembered, rememberStop } from '../location/consent'
import { LocationPermission, TrackingStatus } from '../location/status'
import type { Navigate } from './entry'
import { InvitePanel } from './InvitePanel'
import { createInviteStore } from './invite'
import { createLobbyController, type LobbyController, type LobbyState, type WatchLobby } from './lobbyController'
import { preflight, selfSeat, startBlockers, type Waiting } from './lobbyModel'
import { waitText } from './messages'
import { SettingsEditor, usePreview } from './SettingsEditor'
import { MindGameNotes } from './MindGames'
import { boxRules } from './MysteryBoxes'
import { draftFrom, duration } from './settingsDraft'
import { useCentreRequest, useLocationSession, type LocationSession } from './useLocationSession'
import { Alert, ConfirmButton, Screen, useNow } from './ui'
import { ZoneMap, ZonePreview } from './ZonePreview'

export interface LobbyScreenProps {
  ports: GamePorts
  lobbyId: string
  navigate: Navigate
  /** `createGuestTransport(...).watchLobby` */
  watchLobby: WatchLobby
  /** Origin for the shared /join link. */
  origin?: string
}

export function LobbyScreen(props: LobbyScreenProps) {
  return <Lobby key={props.lobbyId} {...props} />
}

function Lobby({ ports, lobbyId, navigate, watchLobby, origin = window.location.origin }: LobbyScreenProps) {
  // The router may hand us a new navigate function on each render.
  const [go] = useState(() => ({ navigate }))
  useEffect(() => { go.navigate = navigate })
  const controller = useMemo(() => createLobbyController({
    lobbyId, transport: ports.transport, watchLobby, invites: createInviteStore(),
    navigate: (path, options) => go.navigate(path, options),
    rememberStop: stopped => rememberStop(lobbyId, stopped),
    isStopped: () => isStopRemembered(lobbyId),
  }), [lobbyId, ports.transport, watchLobby, go])
  useEffect(() => {
    controller.connect()
    return () => controller.disconnect()
  }, [controller])
  const state = useSyncExternalStore(controller.subscribe, controller.getState)
  const location = useLocationSession(ports.location, controller.offerFix)
  const over = state.ended !== null || state.stopped
  const { stop } = location
  // Also when another tab stops sharing. Only a tap turns GPS on again.
  useEffect(() => { if (over) stop() }, [over, stop])

  const home = <button type="button" className="lobby-primary" onClick={() => navigate('/')}>Back to home</button>
  if (state.ended === 'cancelled') return <Screen title="Lobby cancelled">
    <p role="status">The leader closed this lobby, or it expired. No result was recorded.</p>{home}</Screen>
  if (state.ended === 'left') return <Screen title="You left the lobby">
    <p role="status">Your location is no longer shared with it.</p>{home}</Screen>
  if (state.ended === 'not-member') return <Screen title="Lobby unavailable">
    <p role="status">You’re not in this lobby. It may have expired, or you were removed. You need a current invite to join.</p>
    {home}<button type="button" onClick={() => navigate('/join')}>Join with a code</button></Screen>

  const { snapshot } = state
  return <Screen title="Lobby">
    <Connection connection={state.connection} />
    {snapshot
      ? <Room {...{ ports, origin, state, snapshot, controller, location }} />
      : <>
        <p role="status">Loading the lobby…</p>
        {state.connection !== 'connecting' && home}
      </>}
    <Alert>{state.notice}</Alert>
    <p className="lobby-hidden" role="status">{state.news}</p>
    <div className="lobby-stop">
      <button type="button" onClick={() => { location.stop(); void controller.stopSharing() }}>Stop sharing</button>
      {state.stopUnsent && <p role="status">Stopped on this phone. The server hasn’t confirmed yet; tap again to retry.</p>}
    </div>
  </Screen>
}

function Connection({ connection }: { connection: LobbyState['connection'] }) {
  return <div role="status" className="lobby-connection">
    {connection === 'offline' && <p>Connection lost. Reconnecting… What you see may be out of date.</p>}
    {connection === 'session' && <p>Couldn’t restore your guest session. Retrying… If this is a new browser, join with an invite instead.</p>}
  </div>
}

interface RoomProps {
  ports: GamePorts
  origin: string
  state: LobbyState
  snapshot: Waiting
  controller: LobbyController
  location: LocationSession
}

function Room({ ports, origin, state, snapshot, controller, location }: RoomProps) {
  const [editing, setEditing] = useState<{ version: number, draft: ReturnType<typeof draftFrom> } | null>(null)
  const now = useNow(state.cooldownUntil > 0)
  const preview = usePreview(ports)
  const self = selfSeat(snapshot)
  const leader = snapshot.leaderSeatId === snapshot.selfSeatId
  const centre = useCentreRequest(location, fix => setEditing(value => value && {
    ...value, draft: { ...value.draft, lat: fix.lat.toFixed(6), lng: fix.lng.toFixed(6) },
  }))
  // Handing over leadership closes the editor, so its request goes too.
  useEffect(() => { if (!leader && centre.pending) centre.cancel() })
  const { settings } = snapshot
  const offline = state.connection !== 'online'
  const cooling = now < state.cooldownUntil
  const blocked = state.busy !== null || cooling || offline
  const health = location.health(settings.catchM)
  const reused = location.fix !== null && Date.parse(location.fix.capturedAt) <= state.readyAfter
  const hint = reused ? 'Waiting for a new location reading.' : preflight(settings, location.fix, health)
  const reasons = [
    ...startBlockers(snapshot),
    ...(offline ? ['Reconnect to the server first.'] : []),
    ...(cooling ? [waitText(state.cooldownUntil - now)] : []),
  ]
  const shown = preview.for(settings)
  // Only the server can clip the circle to a park, so never draw the raw outline as the play area.
  const park = settings.parkOutline !== null
  const startZone = useMemo(() => park
    ? null : { radiusM: settings.startRadiusM, boundary: null }, [park, settings.startRadiusM])
  const zoneView = useMemo(() => startZone && {
    center: settings.center, current: startZone, next: null, position: location.fix,
  }, [settings.center, startZone, location.fix])
  useEffect(() => {
    if (park && !offline && !shown) void preview.load(settings)
  }, [park, offline, snapshot.settingsVersion])
  const stale = editing !== null && editing.version !== snapshot.settingsVersion

  if (leader && editing) {
    return <section aria-labelledby="lobby-edit">
      <h2 id="lobby-edit">Edit settings</h2>
      <p>Saving clears everyone’s readiness.</p>
      <button type="button" onClick={() => { centre.cancel(); setEditing(null) }}>Discard changes</button>
      {stale && <div role="alert" className="lobby-alert">
        <p>The settings changed while you were editing. Load the latest before saving.</p>
        <button type="button" onClick={() => {
          centre.cancel()
          setEditing({ version: snapshot.settingsVersion, draft: draftFrom(settings) })
        }}>Load latest settings</button>
      </div>}
      <SettingsEditor ports={ports} draft={editing.draft} location={location}
        onChange={draft => setEditing({ ...editing, draft })}
        locating={centre.pending}
        onUseLocation={centre.start}
        confirmLabel={state.busy === 'settings' ? 'Saving…' : 'Save settings'}
        confirmDisabled={blocked || stale}
        onConfirm={next => {
          centre.cancel()
          void controller.replaceSettings(next, editing.version).then(saved => { if (saved) setEditing(null) })
        }} />
    </section>
  }

  return <>
    {leader && <InvitePanel invite={state.invite} origin={origin} disabled={blocked}
      onRotate={() => { void controller.rotateInvite() }} />}

    <section aria-labelledby="lobby-ready">
      <h2 id="lobby-ready">Your readiness</h2>
      <p className="lobby-state">{self.ready ? '✓ You’re ready' : '○ You’re not ready'}</p>
      {!location.active
        ? <>
          {self.ready && <p>Turn location back on to stay ready. Starting needs a fresh reading.</p>}
          {health === 'denied' && <TrackingStatus health="denied" />}
          <LocationPermission permission={location.permission} onEnable={() => {
            controller.shareAgain()
            location.enable()
          }} />
        </>
        : <TrackingStatus health={health} />}
      {location.active && !self.ready && hint && <p className="lobby-note">{hint}</p>}
      {location.active && health === 'weak' &&
        <p>Accuracy must be within {Math.min(15, settings.catchM / 2)} m.</p>}
      {self.ready
        ? <button type="button" disabled={blocked} onClick={() => { void controller.unready() }}>Not ready</button>
        : <button type="button" className="lobby-primary" disabled={blocked || hint !== null}
          onClick={() => { if (location.fix) void controller.ready(location.fix) }}>I’m ready</button>}
    </section>

    <section aria-labelledby="lobby-roster">
      <h2 id="lobby-roster">Players ({snapshot.roster.length} of 20)</h2>
      <ul className="lobby-roster">{snapshot.roster.map(member => <li key={member.seatId}>
        <div className="lobby-member">
          <span className="lobby-name"><bdi>{member.name}</bdi></span>
          <span className="lobby-tags">
            {member.seatId === snapshot.selfSeatId && <span>You</span>}
            {member.seatId === snapshot.leaderSeatId && <span>Leader</span>}
            <span data-ready={member.ready}>{member.ready ? '✓ Ready' : '○ Not ready'}</span>
          </span>
        </div>
        {leader && member.seatId !== snapshot.selfSeatId && <div className="lobby-row">
          <ConfirmButton label="Make leader" question={`Hand the lobby to ${member.name}?`} confirm="Transfer"
            disabled={blocked} onConfirm={() => { void controller.transferLeader(member.seatId) }} />
          <ConfirmButton label="Remove" question={`Remove ${member.name}?`} confirm="Remove player"
            disabled={blocked} onConfirm={() => { void controller.removeMember(member.seatId) }} />
        </div>}
      </li>)}</ul>
    </section>

    <section aria-labelledby="lobby-game">
      <h2 id="lobby-game">Game</h2>
      <p>{settings.taggerCount} {settings.taggerCount === 1 ? 'tagger' : 'taggers'} · {settings.startRadiusM} m
        start radius{settings.parkOutline ? ' inside a park outline' : ''} · catch within {settings.catchM} m ·{' '}
        {settings.roundSeconds.map(duration).join(', ')}{settings.mysteryBoxes && ` · ${settings.mysteryBoxes.length} mystery ${
          settings.mysteryBoxes.length === 1 ? 'box' : 'boxes'}`}</p>
      {settings.mysteryBoxes && <p className="lobby-note">{boxRules} Look out for traffic on the way.</p>}
      <MindGameNotes settings={settings} />
      {shown
        ? <ZonePreview settings={settings} preview={shown} mountMap={ports.mountMap} position={location.fix} />
        : <>
          {zoneView
            ? <ZoneMap mountMap={ports.mountMap} view={zoneView} />
            : <p role="status">{preview.loading ? 'Loading the playable zone…' : 'The playable zone isn’t loaded yet.'}</p>}
          <button type="button" disabled={preview.loading || preview.waiting || offline}
            onClick={() => { void preview.load(settings) }}>
            {park ? 'Load the playable zone again' : 'Show every round’s zone and timing'}</button>
        </>}
      <Alert>{preview.problem(settings)}</Alert>
      {leader && <button type="button" disabled={blocked}
        onClick={() => setEditing({ version: snapshot.settingsVersion, draft: draftFrom(settings) })}>Edit settings</button>}
    </section>

    <section aria-labelledby="lobby-next">
      <h2 id="lobby-next">{leader ? 'Start' : 'Waiting for the leader'}</h2>
      {leader
        ? <>
          {reasons.length > 0 && <ul id="lobby-reasons" className="lobby-reasons">
            {reasons.map(reason => <li key={reason}>{reason}</li>)}</ul>}
          <button type="button" className="lobby-primary" aria-describedby={reasons.length ? 'lobby-reasons' : undefined}
            disabled={reasons.length > 0 || state.busy !== null} onClick={() => { void controller.start() }}>
            {state.busy === 'start' ? 'Starting…' : 'Start game'}</button>
          <ConfirmButton label="Cancel lobby" question="Close this lobby for everyone?" confirm="Cancel the lobby"
            disabled={blocked} onConfirm={() => { void controller.cancel() }} />
        </>
        : <>
          <p>The game starts when everyone is ready and the leader taps Start.</p>
          <ConfirmButton label="Leave lobby" question="Leave this lobby?" confirm="Leave" disabled={blocked}
            onConfirm={() => { void controller.leave() }} />
        </>}
    </section>
  </>
}
