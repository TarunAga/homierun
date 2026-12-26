import { useEffect, useState, type ReactNode } from 'react'
import { useNavigate, useParams } from 'react-router'
import { uuidSchema } from '../contracts'
import { createInviteStore, HomeScreen, JoinScreen, lastResult, LobbyScreen } from '../lobby'
import { MatchScreen } from '../match'
import type { Game } from './game'
import { NotFound } from './messages'

function useOnline() {
  const [online, setOnline] = useState(() => navigator.onLine)
  useEffect(() => {
    const update = () => setOnline(navigator.onLine)
    window.addEventListener('online', update)
    window.addEventListener('offline', update)
    return () => {
      window.removeEventListener('online', update)
      window.removeEventListener('offline', update)
    }
  }, [])
  return online
}

/** The lobby and match screens report their own connection. */
function Entry({ children }: { children: ReactNode }) {
  const online = useOnline()
  return <>
    <div role="status" className="offline">
      {!online && <p>You’re offline. Reconnect to create or join a game.</p>}
    </div>
    {children}
  </>
}

function Home({ game }: { game: Game }) {
  return <Entry><HomeScreen ports={game.ports} navigate={useNavigate()} /></Entry>
}

function Join({ game }: { game: Game }) {
  return <Entry><JoinScreen ports={game.ports} navigate={useNavigate()} /></Entry>
}

function useLobbyId() {
  // The server writes IDs in lowercase and the transport compares them exactly.
  const id = uuidSchema.safeParse(useParams().id?.toLowerCase())
  return id.success ? id.data : null
}

function Lobby({ game }: { game: Game }) {
  const id = useLobbyId()
  const navigate = useNavigate()
  if (!id) return <NotFound />
  return <LobbyScreen lobbyId={id} ports={game.ports} watchLobby={game.watchLobby} navigate={navigate} />
}

/** Serves /match and /results alike, so finishing a match keeps the same screen mounted. */
function Match({ game }: { game: Game }) {
  const id = useLobbyId()
  const navigate = useNavigate()
  if (!id) return <NotFound />
  const go = (screen: string) => (lobbyId: string) => { void navigate(`/${screen}/${lobbyId}`, { replace: true }) }
  // Starting the match retired the invite. The lobby screen clears it too, unless a link skipped that screen.
  const started = (screen: string) => (lobbyId: string) => {
    createInviteStore().clear(lobbyId)
    go(screen)(lobbyId)
  }
  return <MatchScreen lobbyId={id} ports={game.ports} watchLobby={game.watchLobby}
    onHome={() => { void navigate('/') }}
    onWaiting={go('lobby')} onLive={started('match')} onEnded={lobbyId => {
      lastResult.save(lobbyId)
      started('results')(lobbyId)
    }} />
}

export function gameScreens(game: Game) {
  const match = <Match game={game} />
  return {
    home: <Home game={game} />, join: <Join game={game} />, lobby: <Lobby game={game} />,
    match, results: match,
  }
}
