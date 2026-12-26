import { useState } from 'react'
import { PointSketch } from './PointSketch'
import type { Point } from './settingsDraft'

/** Tap corners on a north-up sketch around the centre, or type them. */
export function ParkOutline({ center, radiusM, value, error, onChange, position }: {
  center: Point | null, radiusM: number, value: string, error?: string | undefined
  onChange: (value: string) => void, position: Point | null
}) {
  const [open, setOpen] = useState(value !== '')
  return <fieldset>
    <legend>Park outline (optional)</legend>
    <p>For an irregular park. Play stays inside both the outline and the shrinking circle.</p>
    <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
      {open ? 'Hide outline editor' : 'Draw a park outline'}
    </button>
    {open && <PointSketch center={center} radiusM={radiusM} value={value} error={error} onChange={onChange}
      position={position} help="Tap each corner in order around the edge." noun="corner" clearLabel="Clear outline"
      sketchLabel={count => `Outline sketch with ${count} corners`} textLabel="Corners">
      {flat => <>
        {flat.length > 2 && <polygon className="lobby-shape-current"
          points={flat.map(([x, y]) => `${x},${-y}`).join(' ')} />}
        {flat.length === 2 && <line className="lobby-shape-current"
          x1={flat[0]![0]} y1={-flat[0]![1]} x2={flat[1]![0]} y2={-flat[1]![1]} />}
      </>}
    </PointSketch>}
    {error && <p className="lobby-error">{error}</p>}
  </fieldset>
}
