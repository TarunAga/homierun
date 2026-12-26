import { useEffect, useMemo, useState } from 'react'
import { nameSchema, type GamePorts, type Settings, type Snapshot } from '../contracts'
import { createCommandRunner } from './commands'
import { createLobby, screenPath, type Navigate } from './entry'
import { createInviteStore } from './invite'
import { SettingsEditor } from './SettingsEditor'
import { defaultDraft } from './settingsDraft'
import { useLocationSession } from './useLocationSession'
import { Alert, Field, Screen } from './ui'

export interface HomeScreenProps {
  ports: GamePorts
  navigate: Navigate
}

export function HomeScreen({ ports, navigate }: HomeScreenProps) {
  const [creating, setCreating] = useState(false)
  const [current, setCurrent] = useState<Snapshot | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    // A new visitor has no guest session yet; that is not an error worth showing.
    void ports.transport.call('resume_v1', { input: { requestId: crypto.randomUUID() } }, controller.signal)
      .then(reply => { if (reply.ok && reply.snapshot && !controller.signal.aborted) setCurrent(reply.snapshot) })
      .catch(() => {})
    return () => controller.abort()
  }, [ports.transport])

  if (creating) return <CreateLobby ports={ports} navigate={navigate} onBack={() => setCreating(false)} />
  return <Screen title="Stay inside. Stay free.">
    <p>Outdoor tag for 3 to 20 players. The play area shrinks every round.</p>
    <div className="lobby-stack">
      {current && current.phase !== 'cancelled' &&
        <button type="button" className="lobby-primary" onClick={() => navigate(screenPath(current))}>
          {current.phase === 'finished' ? 'See your last results' : 'Return to your game'}
        </button>}
      <button type="button" className="lobby-primary" onClick={() => setCreating(true)}>Create a lobby</button>
      <button type="button" onClick={() => navigate('/join')}>Join with a code</button>
    </div>
  </Screen>
}

function CreateLobby({ ports, navigate, onBack }: HomeScreenProps & { onBack: () => void }) {
  const runner = useMemo(() => createCommandRunner(ports.transport), [ports.transport])
  const invites = useMemo(() => createInviteStore(), [])
  const [name, setName] = useState('')
  const [draft, setDraft] = useState(defaultDraft)
  const [locating, setLocating] = useState(false)
  const [problem, setProblem] = useState('')
  const [nameError, setNameError] = useState('')
  const [busy, setBusy] = useState(false)
  // One reading fills in the centre, then sharing stops.
  const location = useLocationSession(ports.location, fix => {
    setDraft(value => ({ ...value, lat: fix.lat.toFixed(6), lng: fix.lng.toFixed(6) }))
    setLocating(false)
    location.stop()
  })

  function useMyLocation() {
    setLocating(true)
    location.enable()
  }

  async function confirm(settings: Settings) {
    const parsed = nameSchema.safeParse(name)
    setNameError(parsed.success ? '' : 'Enter a name of 1 to 24 visible characters.')
    if (!parsed.success) return setProblem('Enter your name at the top of the page.')
    setBusy(true)
    setProblem('')
    const result = await createLobby(runner, invites, parsed.data, settings)
    setBusy(false)
    if (result.ok) {
      location.stop()
      navigate('/lobby/' + result.lobbyId)
    } else setProblem(result.message)
  }

  const searching = locating && location.active
  return <Screen title="Create a lobby">
    <button type="button" onClick={onBack}>Back</button>
    <Field label="Your name" value={name} autoComplete="nickname" error={nameError || undefined}
      onChange={event => setName(event.target.value)} />
    <SettingsEditor ports={ports} draft={draft} onChange={setDraft} location={location}
      onUseLocation={useMyLocation} locating={searching}
      confirmLabel={busy ? 'Creating…' : 'Create lobby'} confirmDisabled={busy}
      onConfirm={settings => { void confirm(settings) }} />
    {location.active && <button type="button" onClick={() => { setLocating(false); location.stop() }}>
      Stop sharing</button>}
    <Alert>{problem}</Alert>
  </Screen>
}
