import { useState } from 'react'
import { boxReachM } from '../contracts'
import { PointSketch } from './PointSketch'
import { parsePoints, toMeters, type Point } from './settingsDraft'

export const boxRules = `Walk within ${boxReachM} m of a box in round one to collect it. One each, and a box never runs out. `
  + 'At the reveal it opens: taggers get Sonar, hiders get a Shield or Danger sense.'

/** The leader picks every spot, because the game cannot see roads or water. */
export function MysteryBoxes({ center, radiusM, outline, value, error, onChange, position }: {
  center: Point | null, radiusM: number, outline: string, value: string, error?: string | undefined
  onChange: (value: string) => void, position: Point | null
}) {
  const [open, setOpen] = useState(value !== '')
  const park = center ? parsePoints(outline)?.map(point => toMeters(center, point)) ?? [] : []
  return <fieldset>
    <legend>Mystery boxes (optional)</legend>
    <p>{boxRules}</p>
    <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
      {open ? 'Hide box editor' : 'Place mystery boxes'}
    </button>
    {open && <>
      <p className="lobby-note">Place boxes only where people can walk safely, away from roads, water and private ground.</p>
      <PointSketch center={center} radiusM={radiusM} value={value} error={error} onChange={onChange}
        position={position} help="Tap up to 10 spots." noun="box" clearLabel="Remove all boxes"
        sketchLabel={count => `Sketch with ${count} mystery ${count === 1 ? 'box' : 'boxes'}`} textLabel="Boxes">
        {() => park.length > 2 && <polygon className="lobby-shape-current"
          points={park.map(([x, y]) => `${x},${-y}`).join(' ')} />}
      </PointSketch>
    </>}
    {error && <p className="lobby-error">{error}</p>}
  </fieldset>
}
