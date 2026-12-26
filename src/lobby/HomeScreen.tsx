import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { nameSchema, type GamePorts, type Settings, type Snapshot } from '../contracts'
import { createCommandRunner } from './commands'
import { createLobby, screenPath, type Navigate } from './entry'
import { createInviteStore } from './invite'
import { lastResult } from './lastResult'
import { SettingsEditor } from './SettingsEditor'
import { defaultDraft } from './settingsDraft'
import { useCentreRequest, useLocationSession } from './useLocationSession'
import { Alert, Field, Screen, useCooldown, useMounted } from './ui'

export interface HomeScreenProps {
  ports: GamePorts
  navigate: Navigate
}

export function HomeScreen({ ports, navigate }: HomeScreenProps) {
  const [creating, setCreating] = useState(false)
  const [current, setCurrent] = useState<Snapshot | null>(null)
  const [refused, setRefused] = useState(0)

  // Look again after leaving Create, when the server says we are already in a lobby, and when back online.
  useEffect(() => {
    let controller = new AbortController()
    async function look() {
      controller.abort()
      const { signal } = controller = new AbortController()
      const find = async (input: { lobbyId?: string }) => {
        const reply = await ports.transport.call('resume_v1',
          { input: { ...input, requestId: crypto.randomUUID() } }, signal)
        signal.throwIfAborted()
        return reply
      }
      let reply = await find({})
      const lobbyId = lastResult.load()
      if (lobbyId && !reply.ok && reply.code === 'NOT_MEMBER') {
        reply = await find({ lobbyId })
        if (reply.ok ? reply.snapshot?.phase === 'cancelled' : reply.code === 'NOT_MEMBER') lastResult.clear()
      }
      if (reply.ok) setCurrent(reply.snapshot ?? null)
      else if (reply.code === 'NOT_MEMBER') setCurrent(null)
    }
    // A new visitor has no guest session yet; that is not an error worth showing.
    const start = () => { look().catch(() => {}) }
    start()
    window.addEventListener('online', start)
    return () => {
      window.removeEventListener('online', start)
      controller.abort()
    }
  }, [ports.transport, creating, refused])

  const resume = current && current.phase !== 'cancelled' &&
    <button type="button" className="lobby-primary" onClick={() => navigate(screenPath(current))}>
      {current.phase === 'finished' ? 'See your last results' : 'Return to your game'}
    </button>

  if (creating) {
    return <CreateLobby ports={ports} navigate={navigate} onBack={() => setCreating(false)}
      onRefused={() => setRefused(count => count + 1)} resume={resume} />
  }
  return <Screen title="Stay inside. Stay free.">
    <p>Outdoor tag for 3 to 20 players. The play area shrinks every round.</p>
    <div className="lobby-stack">
      {resume}
      <button type="button" className="lobby-primary" onClick={() => setCreating(true)}>Create a lobby</button>
      <button type="button" onClick={() => navigate('/join')}>Join with a code</button>
    </div>
  </Screen>
}

function CreateLobby({ ports, navigate, onBack, onRefused, resume }: HomeScreenProps & {
  onBack: () => void, onRefused: () => void, resume: ReactNode
}) {
  const runner = useMemo(() => createCommandRunner(ports.transport), [ports.transport])
  const invites = useMemo(() => createInviteStore(), [])
  const [name, setName] = useState('')
  const [draft, setDraft] = useState(defaultDraft)
  const [problem, setProblem] = useState('')
  const [nameError, setNameError] = useState('')
  const [busy, setBusy] = useState(false)
  const mounted = useMounted()
  const cooldown = useCooldown()
  const location = useLocationSession(ports.location)
  // One reading fills in the centre, then sharing stops.
  const centre = useCentreRequest(location, fix =>
    setDraft(value => ({ ...value, lat: fix.lat.toFixed(6), lng: fix.lng.toFixed(6) })))

  async function confirm(settings: Settings) {
    const parsed = nameSchema.safeParse(name)
    setNameError(parsed.success ? '' : 'Enter a name of 1 to 24 visible characters.')
    if (!parsed.success) return setProblem('Enter your name at the top of the page.')
    setBusy(true)
    setProblem('')
    const result = await createLobby(runner, invites, parsed.data, settings)
    if (!mounted.current) return
    setBusy(false)
    if (result.ok) {
      location.stop()
      navigate('/lobby/' + result.lobbyId)
    } else {
      cooldown.start(result.retryAfterMs)
      setProblem(result.message)
      if (result.code === 'FORBIDDEN') onRefused()
    }
  }

  return <Screen title="Create a lobby">
    <button type="button" onClick={onBack}>Back</button>
    <Field label="Your name" value={name} autoComplete="nickname" error={nameError || undefined}
      onChange={event => setName(event.target.value)} />
    <SettingsEditor ports={ports} draft={draft} onChange={setDraft} location={location}
      onUseLocation={centre.start} locating={centre.pending}
      confirmLabel={busy ? 'Creating…' : 'Create lobby'} confirmDisabled={busy || cooldown.waiting}
      onConfirm={settings => { void confirm(settings) }} />
    {location.active && <button type="button" onClick={location.stop}>
      Stop sharing</button>}
    <Alert>{problem}</Alert>
    {problem && resume}
  </Screen>
}
