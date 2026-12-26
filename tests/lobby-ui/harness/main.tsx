// Test harness: the real screens and router against a synthetic in-memory lobby.
// It has its own Vite config and is never part of the production build.
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter, useNavigate, useParams } from 'react-router'
import { AppRoutes } from '../../../src/app/routes'
import '../../../src/app/style.css'
import type { GamePorts } from '../../../src/contracts'
import { createBrowserLocationProvider } from '../../../src/location/browser'
import { HomeScreen, JoinScreen, LobbyScreen } from '../../../src/lobby'
import { mountMap } from '../../../src/map/browser'
import { createMonitor } from '../../../src/transport/monitor'
import { createFakeServer, ids, waitingLobby } from '../fakeServer'

const query = new URLSearchParams(window.location.search)
const lobby = waitingLobby()
if (query.get('as') === 'leader') lobby.selfSeatId = ids[0]!
if (query.has('notready')) lobby.roster = lobby.roster.map(member => ({ ...member, ready: false }))
if (query.has('full')) {
  lobby.roster = [...lobby.roster, ...Array.from({ length: 17 }, (_, i) => ({
    seatId: `30000000-0000-4000-8000-${String(i).padStart(12, '0')}`, name: `Player ${i + 4}`, ready: true,
  }))]
}
if (query.has('long')) {
  lobby.roster[2] = { ...lobby.roster[2]!, name: 'Wwwwwwwwwwwwwwwwwwwwwwww' }
  lobby.roster[1] = { ...lobby.roster[1]!, name: '<b>Maximiliana</b> 🌲🌲🌲' }
}

if (query.has('park')) {
  const ring: [number, number][] = [[-0.002, -0.002], [0.002, -0.002], [0.002, 0.002], [-0.002, 0.002], [-0.002, -0.002]]
  lobby.settings.parkOutline = { type: 'Polygon', coordinates: [ring] }
}

const server = createFakeServer(lobby)
declare global { interface Window { server: typeof server, releasePreview?: () => void } }
window.server = server
if (query.has('holdpreview')) window.releasePreview = server.hold('preview_zones_v1')

const ports: GamePorts = {
  transport: server.transport,
  location: createBrowserLocationProvider(),
  wakeLock: { async request() { return { async release() {} } } },
  // No map key: the map shows its own text fallback and requests nothing.
  mountMap: element => mountMap(element, ''),
  nowMs: Date.now,
}
const watchLobby = createMonitor(server.transport, ports.nowMs)

function Home() {
  return <HomeScreen ports={ports} navigate={useNavigate()} />
}
function Join() {
  return <JoinScreen ports={ports} navigate={useNavigate()} />
}
function Lobby() {
  const { id = '' } = useParams()
  return <LobbyScreen ports={ports} lobbyId={id} navigate={useNavigate()} watchLobby={watchLobby} />
}

createRoot(document.getElementById('root')!).render(<StrictMode><BrowserRouter>
  <AppRoutes screens={{ home: <Home />, join: <Join />, lobby: <Lobby /> }} />
</BrowserRouter></StrictMode>)
