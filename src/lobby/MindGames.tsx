import type { Settings } from '../contracts'
import type { Draft, Errors } from './settingsDraft'

const rules = {
  snitch: { label: 'Snitching',
    text: 'After the reveal, a caught hider can snitch once instead of being out, as long as two uncaught teammates remain. The tagger then sees a random '
      + 'teammate’s name, direction and rough distance. That teammate is warned, but not told who did it.' },
  taunt: { label: 'Taunts',
    text: 'After the reveal, a hider can taunt once per round. Every tagger then sees their name, direction and '
      + 'rough distance for a few seconds. Lasting another minute earns a Shield that blocks one catch.' },
} as const
const names = ['snitch', 'taunt'] as const

export function MindGames({ draft, errors, onChange }: {
  draft: Draft, errors: Errors, onChange: (change: Partial<Draft>) => void
}) {
  return <fieldset>
    <legend>Mind games (optional)</legend>
    {names.map(name => <div key={name}>
      <label className="lobby-check">
        <input type="checkbox" checked={draft[name]} aria-describedby={`rule-${name}`}
          onChange={event => onChange({ [name]: event.target.checked })} />
        {rules[name].label}
      </label>
      <p id={`rule-${name}`}>{rules[name].text}</p>
      {errors[name] && <p className="lobby-error" role="alert">{errors[name]}</p>}
    </div>)}
  </fieldset>
}

/** Everybody reads this in the lobby, because these rules show a player's rough position to taggers. */
export function MindGameNotes({ settings }: { settings: Settings }) {
  return names.filter(name => settings[name]).map(name => <p className="lobby-note" key={name}>
    <strong>{rules[name].label}.</strong> {rules[name].text}</p>)
}
