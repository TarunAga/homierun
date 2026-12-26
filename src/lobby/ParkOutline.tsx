import { useId, useState, type MouseEvent } from 'react'
import { circleRing } from '../map/geometry'
import { formatPoints, fromMeters, parsePoints, toMeters, type Point } from './settingsDraft'

/** Tap corners on a north-up sketch around the centre, or type them. */
export function ParkOutline({ center, radiusM, value, error, onChange, position }: {
  center: Point | null, radiusM: number, value: string, error?: string | undefined
  onChange: (value: string) => void, position: Point | null
}) {
  const id = useId()
  const [open, setOpen] = useState(value !== '')
  const points = parsePoints(value)
  const radius = radiusM >= 100 && radiusM <= 3000 ? radiusM : 200
  const extent = radius * 1.5
  const flat = center && points ? points.map(point => toMeters(center, point)) : []
  const add = (point: Point) => onChange([value.trim(), formatPoints([point])].filter(Boolean).join('\n'))

  function tap(event: MouseEvent<SVGSVGElement>) {
    const box = event.currentTarget.getBoundingClientRect()
    if (!center || !points || !box.width) return
    add(fromMeters(center, [
      ((event.clientX - box.left) / box.width * 2 - 1) * extent,
      (1 - (event.clientY - box.top) / box.height * 2) * extent,
    ]))
  }

  return <fieldset>
    <legend>Park outline (optional)</legend>
    <p>For an irregular park. Play stays inside both the outline and the shrinking circle.</p>
    <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
      {open ? 'Hide outline editor' : 'Draw a park outline'}
    </button>
    {open && <>
      {center
        ? <>
          <p>Tap each corner in order around the edge. The dot is the centre, the dashed circle is the
            start radius and north is up. The sketch spans {Math.round(extent * 2)} m.</p>
          {/* The text box below is the keyboard and screen-reader equivalent. */}
          <svg className="lobby-draw" viewBox={`${-extent} ${-extent} ${2 * extent} ${2 * extent}`}
            onClick={tap} role="img" aria-label={`Outline sketch with ${flat.length} corners`}>
            <polygon className="lobby-shape-next" points={circleRing(center, radius).map(([lng, lat]) => {
              const [x, y] = toMeters(center, { lat, lng })
              return `${x},${-y}`
            }).join(' ')} />
            {flat.length > 2 && <polygon className="lobby-shape-current"
              points={flat.map(([x, y]) => `${x},${-y}`).join(' ')} />}
            {flat.length === 2 && <line className="lobby-shape-current"
              x1={flat[0]![0]} y1={-flat[0]![1]} x2={flat[1]![0]} y2={-flat[1]![1]} />}
            {flat.map(([x, y], i) => <g key={i}>
              <circle className="lobby-corner" cx={x} cy={-y} r={extent / 45} />
              <text x={x + extent / 30} y={-y - extent / 30} fontSize={extent / 14}>{i + 1}</text>
            </g>)}
            <circle r={extent / 60} />
          </svg>
        </>
        : <p>Set the centre first to sketch on screen.</p>}
      <div className="lobby-row">
        <button type="button" disabled={!points?.length}
          onClick={() => onChange(formatPoints(points!.slice(0, -1)))}>Undo corner</button>
        <button type="button" disabled={!value} onClick={() => onChange('')}>Clear outline</button>
        {position && <button type="button" onClick={() => add(position)}>Add corner where I stand</button>}
      </div>
      <label htmlFor={id}>Corners, one “latitude, longitude” per line</label>
      <textarea id={id} rows={5} value={value} spellCheck={false}
        aria-invalid={error ? true : undefined} onChange={event => onChange(event.target.value)} />
    </>}
    {error && <p className="lobby-error">{error}</p>}
  </fieldset>
}
