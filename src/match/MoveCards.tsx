import { useState } from 'react'
import type { TauntSound } from '../contracts'
import type { MatchController, MatchState } from './controller'
import { HoldButton } from './HoldButton'
import { moveStatus, playerName, tauntNames } from './moves'
import { formatSeconds, type LiveSnapshot } from './view'

interface Props { state: MatchState, snapshot: LiveSnapshot }

/** Everything about snitching and taunts that the player only reads. Changes are announced at the top of the screen. */
export function MoveStatus({ state, snapshot }: Props) {
  const lines = moveStatus(snapshot, state.moves)
  if (!lines) return null
  return <section className="match__box match__warning--urgent" aria-label="Mind games">
    {lines.map(line => <p key={line}>{line}</p>)}
  </section>
}

/** The choice of a hider who was just caught. In a pocket, both answers take a steady press. */
export function Offer({ state, snapshot, controller, hold = false }: Props & { controller: MatchController, hold?: boolean }) {
  const offer = state.moves?.offer
  if (!offer) return null
  const busy = state.moving !== null
  return <section className="match__offer" aria-label="You are caught">
    <p><strong>{playerName(snapshot, offer.seatId)} caught you</strong><br />
      {offer.seconds} {offer.seconds === 1 ? 'second' : 'seconds'} to choose</p>
    {hold
      ? <>
        <HoldButton label="Snitch on a teammate" hint="Hold to choose" className="match__snitch" durationMs={700}
          disabled={busy} onComplete={() => { void controller.play('snitch') }} />
        <HoldButton label="Accept the catch" hint="Hold to choose" durationMs={700}
          disabled={busy} onComplete={() => { void controller.play('accept') }} />
      </>
      : <>
        <button type="button" className="match__snitch" disabled={busy}
          onClick={() => { void controller.play('snitch') }}>Snitch on a teammate</button>
        <button type="button" disabled={busy} onClick={() => { void controller.play('accept') }}>Accept the catch</button>
      </>}
    {state.moveProblem && <p role="status">{state.moveProblem}</p>}
  </section>
}

export function Taunt({ state, controller }: { state: MatchState, controller: MatchController }) {
  const [open, setOpen] = useState(false)
  const taunt = state.moves?.taunt
  if (!taunt || state.moves?.offer) return null
  const choosing = open && taunt.ready
  return <section className="match__card" aria-label="Taunt">
    {taunt.shield === 'held' && <p><strong>Shield from a taunt.</strong> It blocks the next catch by itself.</p>}
    {taunt.shield === 'earning' && <p><strong>Shield{taunt.seconds ? ` in ${formatSeconds(taunt.seconds)}` : ''}.</strong> Don’t get caught
      until then.</p>}
    <button type="button" aria-expanded={choosing} disabled={!taunt.ready} onClick={() => setOpen(!open)}>
      {choosing ? 'Cancel' : 'Taunt the taggers'}
    </button>
    <p>{taunt.ready
      ? 'Shows every tagger your name, direction and rough distance for a few seconds.'
      : 'Once per round, up to 10 seconds before it ends.'}</p>
    {choosing && <div className="match__actions" role="group" aria-label="Choose a taunt">
      {(Object.keys(tauntNames) as TauntSound[]).map(sound => <button type="button" key={sound}
        disabled={state.moving !== null}
        onClick={() => { void controller.play('taunt', sound) }}>{tauntNames[sound]}</button>)}
    </div>}
    {state.moveProblem && <p role="status">{state.moveProblem}</p>}
  </section>
}
