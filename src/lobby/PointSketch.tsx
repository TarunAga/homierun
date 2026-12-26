import { useId, type MouseEvent, type ReactNode } from 'react'
import { circleRing } from '../map/geometry'
import { formatPoints, fromMeters, parsePoints, toMeters, type Point } from './settingsDraft'

/** Points on a north-up sketch around the centre: tap them, type them, or stand on them. */
export function PointSketch({ center, radiusM, value, error, onChange, position, help, sketchLabel, noun, clearLabel,
  textLabel, children }: {
  center: Point | null, radiusM: number, value: string, error?: string | undefined
  onChange: (value: string) => void, position: Point | null
  help: string
  sketchLabel: (count: number) => string
  /** One point, in the buttons. */
  noun: string
  clearLabel: string
  textLabel: string
  /** Shapes under the points, in metres with y pointing down. */
  children?: (flat: ReturnType<typeof toMeters>[]) => ReactNode
}) {
  const id = useId()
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

  return <>
    {center
      ? <>
        <p>{help} The dot is the centre, the dashed circle is the
          start radius and north is up. The sketch spans {Math.round(extent * 2)} m.</p>
        {/* The text box below is the keyboard and screen-reader equivalent. */}
        <svg className="lobby-draw" viewBox={`${-extent} ${-extent} ${2 * extent} ${2 * extent}`}
          onClick={tap} role="img" aria-label={sketchLabel(flat.length)}>
          <polygon className="lobby-shape-next" points={circleRing(center, radius).map(([lng, lat]) => {
            const [x, y] = toMeters(center, { lat, lng })
            return `${x},${-y}`
          }).join(' ')} />
          {children?.(flat)}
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
        onClick={() => onChange(formatPoints(points!.slice(0, -1)))}>Undo {noun}</button>
      <button type="button" disabled={!value} onClick={() => onChange('')}>{clearLabel}</button>
      {position && <button type="button" onClick={() => add(position)}>Add {noun} where I stand</button>}
    </div>
    <label htmlFor={id}>{textLabel}, one “latitude, longitude” per line</label>
    <textarea id={id} rows={5} value={value} spellCheck={false}
      aria-invalid={error ? true : undefined} onChange={event => onChange(event.target.value)} />
  </>
}
