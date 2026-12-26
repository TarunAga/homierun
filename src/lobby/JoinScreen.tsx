import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { nameSchema, type GamePorts } from '../contracts'
import { createCommandRunner } from './commands'
import { joinLobby, type Navigate } from './entry'
import { captureInvite, codePattern, forgetInvite, normalizeCode, type LinkInvite } from './invite'
import { inviteUnavailable } from './messages'
import { Alert, Field, Screen, useCooldown, useFocusReturn, useMounted } from './ui'

export interface JoinScreenProps {
  ports: GamePorts
  navigate: Navigate
}

export function JoinScreen({ ports, navigate }: JoinScreenProps) {
  const runner = useMemo(() => createCommandRunner(ports.transport), [ports.transport])
  const [link, setLink] = useState<LinkInvite>(() => captureInvite())
  const [name, setName] = useState('')
  const [code, setCode] = useState('')
  const [problem, setProblem] = useState(link && 'invalid' in link ? inviteUnavailable : '')
  const [errors, setErrors] = useState<{ name?: string, code?: string }>({})
  const [busy, setBusy] = useState(false)
  const mounted = useMounted()
  const cooldown = useCooldown()
  const waiting = busy || cooldown.waiting
  const button = useFocusReturn(waiting)
  const token = link && 'token' in link ? link.token : null

  useEffect(() => {
    // Opening another invite link in this tab only changes the fragment.
    function changed() {
      const next = captureInvite()
      setLink(next)
      setProblem(next && 'invalid' in next ? inviteUnavailable : '')
    }
    window.addEventListener('hashchange', changed)
    return () => window.removeEventListener('hashchange', changed)
  }, [])

  function useCode() {
    forgetInvite()
    setLink(null)
    setProblem('')
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (cooldown.waiting) return
    const parsed = nameSchema.safeParse(name)
    const joinCode = normalizeCode(code)
    const next = {
      ...(parsed.success ? {} : { name: 'Enter a name of 1 to 24 visible characters.' }),
      ...(token || codePattern.test(joinCode) ? {} : { code: 'Enter the 8-character code. It never uses I, O, 0 or 1.' }),
    }
    setErrors(next)
    if (!parsed.success || next.code) return
    setBusy(true)
    setProblem('')
    const result = await joinLobby(runner, parsed.data, token ? { inviteToken: token } : { joinCode })
    if (!result.ok && !mounted.current) return
    setBusy(false)
    if (result.ok) {
      forgetInvite()
      if (mounted.current) navigate('/lobby/' + result.lobbyId, { replace: true })
      return
    }
    if (result.code === 'INVITE_UNAVAILABLE' && token) {
      forgetInvite()
      setLink({ invalid: true })
    }
    if (result.code === 'NAME_TAKEN') setErrors({ name: 'That name is taken here.' })
    cooldown.start(result.retryAfterMs)
    setProblem(result.message)
  }

  return <Screen title="Join a lobby">
    <form noValidate onSubmit={event => { void submit(event) }}>
      {token && <p className="lobby-note">Invite link received. Choose your name to join.</p>}
      <Field label="Your name" value={name} autoComplete="nickname" error={errors.name}
        onChange={event => setName(event.target.value)} />
      {!token && <Field label="Join code" value={code} error={errors.code} className="lobby-code-input"
        autoCapitalize="characters" autoComplete="off" spellCheck={false} maxLength={12}
        hint="8 characters, from the leader’s screen" onChange={event => setCode(event.target.value)} />}
      <Alert>{problem}</Alert>
      <button type="submit" className="lobby-primary" ref={button} disabled={waiting}>{busy ? 'Joining…' : 'Join lobby'}</button>
    </form>
    <div className="lobby-stack">
      {token && <button type="button" onClick={useCode}>Enter a code instead</button>}
      <button type="button" onClick={() => { forgetInvite(); navigate('/') }}>Back to home</button>
    </div>
  </Screen>
}
