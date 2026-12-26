import { useMemo, useRef, useState } from 'react'
import type { GamePorts, Settings } from '../contracts'
import { TrackingStatus } from '../location/status'
import { createCommandRunner } from './commands'
import { errorText, failureText } from './messages'
import { MindGames } from './MindGames'
import { MysteryBoxes } from './MysteryBoxes'
import { ParkOutline } from './ParkOutline'
import { automaticBreaks, removeRound, setRounds, validateDraft, type Draft } from './settingsDraft'
import type { LocationSession } from './useLocationSession'
import { Alert, Field, useCooldown, useFocusReturn } from './ui'
import { ZonePreview, type Preview } from './ZonePreview'

/** Loads a server preview for exactly these settings. */
export function usePreview(ports: GamePorts) {
  const runner = useMemo(() => createCommandRunner(ports.transport), [ports.transport])
  const [result, setResult] = useState<{ key: string, preview: Preview } | null>(null)
  const [problem, setProblem] = useState<{ key: string, text: string } | null>(null)
  const [loading, setLoading] = useState(false)
  const latest = useRef('')
  const flight = useRef('')
  const cooldown = useCooldown()

  async function load(settings: Settings) {
    const key = JSON.stringify(settings)
    latest.current = key
    if (flight.current === key) return
    flight.current = key
    setLoading(true)
    setProblem(null)
    const { reply, failure } = await runner.run(key, 'preview_zones_v1', () => ({ settings }))
    if (flight.current === key) flight.current = ''
    if (latest.current !== key) return
    setLoading(false)
    if (failure) setProblem({ key, text: failureText(failure) })
    else if (!reply.ok) {
      cooldown.start(reply.retryAfterMs)
      setProblem({
        key, text: reply.code === 'INVALID_INPUT'
          ? 'The server can’t build playable zones from these settings. Check the centre, radius, park outline and boxes. A park outline must clip a smaller area each round.'
          : errorText(reply.code, 'preview', reply.retryAfterMs),
      })
    } else if ('preview' in reply) setResult({ key, preview: reply.preview })
  }

  return {
    load,
    loading,
    waiting: cooldown.waiting,
    for: (settings: Settings | null) => settings && result?.key === JSON.stringify(settings) ? result.preview : null,
    // While the server asks us to wait, keep the reason visible even after an edit.
    problem: (settings: Settings | null) =>
      problem && (cooldown.waiting || (settings && problem.key === JSON.stringify(settings))) ? problem.text : '',
  }
}

interface Props {
  ports: GamePorts
  draft: Draft
  onChange: (draft: Draft) => void
  location: LocationSession
  onUseLocation: () => void
  locating: boolean
  confirmLabel: string
  confirmDisabled?: boolean
  onConfirm: (settings: Settings) => void
}

export function SettingsEditor({
  ports, draft, onChange, location, onUseLocation, locating, confirmLabel, confirmDisabled, onConfirm,
}: Props) {
  const { settings, errors } = validateDraft(draft)
  const [showAll, setShowAll] = useState(false)
  const preview = usePreview(ports)
  const shown = preview.for(settings)
  const previewWaiting = preview.loading || preview.waiting
  const previewButton = useFocusReturn(previewWaiting)
  const confirmButton = useFocusReturn(confirmDisabled ?? false)
  const breaks = automaticBreaks(draft)
  const set = (change: Partial<Draft>) => onChange({ ...draft, ...change })
  // Do not flag an untouched, empty centre until the leader asks for a preview.
  const visible = (key: string, value: string) => showAll || value !== '' ? errors[key] : undefined
  const center = draft.lat && draft.lng && !errors['center.lat'] && !errors['center.lng']
    ? { lat: Number(draft.lat), lng: Number(draft.lng) } : null
  const numeric = (key: 'startRadiusM' | 'catchM' | 'taggerCount' | 'shrinkPct' | 'dispersalSeconds',
    label: string, min: number, max: number, hint?: string) =>
    <Field label={label} type="number" inputMode="numeric" min={min} max={max} value={draft[key]} hint={hint}
      error={errors[key]} onChange={event => set({ [key]: event.target.value })} />

  return <form noValidate onSubmit={event => {
    event.preventDefault()
    setShowAll(true)
    if (settings) void preview.load(settings)
  }}>
    <fieldset>
      <legend>Play area</legend>
      <button type="button" onClick={onUseLocation} disabled={locating}>
        {locating ? 'Finding your position…' : 'Use my location as centre'}
      </button>
      {(locating || location.health(100) === 'denied') && <>
        <TrackingStatus health={location.health(100)} />
        {location.health(100) === 'denied' &&
          <p>You can still type the centre, or allow location in your browser settings.</p>}
      </>}
      {!center && location.permission !== 'granted' &&
        <p>Your position is used once to fill in the centre. Or type coordinates from any map.</p>}
      <div className="lobby-grid">
        <Field label="Centre latitude" inputMode="text" value={draft.lat}
          error={visible('center.lat', draft.lat)} onChange={event => set({ lat: event.target.value })} />
        <Field label="Centre longitude" inputMode="text" value={draft.lng}
          error={visible('center.lng', draft.lng)} onChange={event => set({ lng: event.target.value })} />
      </div>
      {numeric('startRadiusM', 'Start radius (m)', 100, 3000, '100 to 3,000 m')}
      <input type="range" aria-label="Start radius slider" min={100} max={3000} step={50}
        value={Number(draft.startRadiusM) || 100} onChange={event => set({ startRadiusM: event.target.value })} />
    </fieldset>

    <fieldset>
      <legend>Rules</legend>
      <div className="lobby-grid">
        {numeric('catchM', 'Catch distance (m)', 15, 100)}
        {numeric('taggerCount', 'Taggers', 1, 19)}
        {numeric('shrinkPct', 'Shrink per round (%)', 5, 30)}
        {numeric('dispersalSeconds', 'Head start (seconds)', 15, 900)}
      </div>
    </fieldset>

    <fieldset>
      <legend>Rounds</legend>
      <ol className="lobby-rounds">{draft.roundSeconds.map((value, i) => <li key={i}>
        <div className="lobby-round">
          <Field label={`Round ${i + 1} (seconds)`} type="number" inputMode="numeric" min={30} max={900}
            value={value} error={errors[`roundSeconds.${i}`]}
            onChange={event => set({ roundSeconds: draft.roundSeconds.map((old, at) => at === i ? event.target.value : old) })} />
          {draft.roundSeconds.length > 1 &&
            <button type="button" aria-label={`Remove round ${i + 1}`}
              onClick={() => onChange(removeRound(draft, i))}>Remove</button>}
        </div>
        {i < draft.roundSeconds.length - 1 &&
          <Field label={`Break after round ${i + 1} (seconds)`} type="number" inputMode="numeric"
            value={draft.breakSeconds[i] ?? ''} error={errors[`breakSeconds.${i}`]}
            placeholder={breaks[i] ? `Automatic: ${breaks[i]}` : 'Automatic'}
            onChange={event => set({ breakSeconds: draft.breakSeconds.map((old, at) => at === i ? event.target.value : old) })} />}
      </li>)}</ol>
      {errors.roundSeconds && <p className="lobby-error">{errors.roundSeconds}</p>}
      <button type="button" disabled={draft.roundSeconds.length >= 10}
        onClick={() => onChange(setRounds(draft, [...draft.roundSeconds, '60']))}>Add round</button>
    </fieldset>

    <ParkOutline center={center} radiusM={Number(draft.startRadiusM)} value={draft.outline}
      error={errors.parkOutline} onChange={outline => set({ outline })} position={location.fix} />

    <MysteryBoxes center={center} radiusM={Number(draft.startRadiusM)} outline={draft.outline} value={draft.boxes}
      error={errors.mysteryBoxes} onChange={boxes => set({ boxes })} position={location.fix} />

    <MindGames draft={draft} errors={errors} onChange={set} />

    <button type="submit" ref={previewButton} disabled={previewWaiting}>
      {preview.loading ? 'Loading preview…' : 'Preview schedule and zones'}
    </button>
    <Alert>{showAll && !settings
      ? 'Fix the highlighted settings first.' : preview.problem(settings)}</Alert>
    {settings && shown
      ? <>
        <ZonePreview settings={settings} preview={shown} mountMap={ports.mountMap} />
        <button type="button" className="lobby-primary" ref={confirmButton} disabled={confirmDisabled}
          onClick={() => onConfirm(settings)}>{confirmLabel}</button>
      </>
      : <p>Preview the schedule and zones to continue.</p>}
  </form>
}
