import { useEffect, useRef, useState } from 'react'
import type { MapView, RpcResponse, Settings } from '../contracts'
import { zoneRing } from '../map/geometry'
import { duration, toMeters } from './settingsDraft'

export type Preview = Extract<RpcResponse, { preview: unknown }>['preview']

export function ZoneMap({ mountMap, view }: {
  mountMap: (element: HTMLElement) => MapView
  view: Parameters<MapView['render']>[0]
}) {
  const node = useRef<HTMLDivElement>(null)
  const map = useRef<MapView>(null)
  useEffect(() => {
    const mounted = mountMap(node.current!)
    map.current = mounted
    return () => {
      map.current = null
      mounted.destroy()
    }
  }, [mountMap])
  useEffect(() => { map.current?.render(view) }, [mountMap, view])
  return <div ref={node} className={view.position ? 'lobby-map' : 'lobby-map lobby-map--plan'} />
}

/** The server's playable shape for the chosen round, and the next one. Works without a map. */
export function ZonePreview({ settings, preview, mountMap, position = null }: {
  settings: Settings, preview: Preview, mountMap: (element: HTMLElement) => MapView
  /** Shown against the first zone, the one that matters before the game starts. */
  position?: Parameters<MapView['render']>[0]['position']
}) {
  const [chosen, choose] = useState(0)
  const index = Math.min(chosen, preview.rounds.length - 1)
  const round = preview.rounds[index]!
  const next = preview.rounds[index + 1]
  const extent = settings.startRadiusM * 1.1
  // They can only be collected in the first round.
  const boxes = index === 0 ? settings.mysteryBoxes : undefined
  const path = (zone: typeof round.zone) => zoneRing(settings.center, zone).map(([lng, lat]) => {
    const [x, y] = toMeters(settings.center, { lat, lng })
    return `${x.toFixed(1)},${(-y).toFixed(1)}`
  }).join(' ')

  return <div className="lobby-preview">
    <p className="lobby-total">Total time <strong>{duration(preview.totalSeconds)}</strong></p>
    <p>Includes a {duration(settings.dispersalSeconds)} head start and every break.</p>
    <table>
      <thead><tr>
        <th scope="col">Round</th><th scope="col">Radius</th><th scope="col">Play</th><th scope="col">Break after</th>
      </tr></thead>
      <tbody>{preview.rounds.map((item, i) => <tr key={i} data-chosen={i === index || undefined}>
        <th scope="row"><button type="button" aria-pressed={i === index} aria-label={`Show round ${i + 1} zone`}
          onClick={() => choose(i)}>{i + 1}</button></th>
        <td>{Math.round(item.zone.radiusM)} m{item.zone.boundary ? ', park edge' : ''}</td>
        <td>{duration(settings.roundSeconds[i]!)}</td>
        <td>{i === preview.rounds.length - 1 ? 'Finish' : duration(item.breakSeconds)}</td>
      </tr>)}</tbody>
    </table>
    <svg className="lobby-shape" viewBox={`${-extent} ${-extent} ${2 * extent} ${2 * extent}`} role="img"
      aria-label={`Round ${index + 1} playable zone, solid line${next ? '. Next zone, dashed line' : ''}. North is up.`}>
      <polygon points={path(round.zone)} className="lobby-shape-current" />
      {next && <polygon points={path(next.zone)} className="lobby-shape-next" />}
      {boxes?.map((box, i) => {
        const [x, y] = toMeters(settings.center, box)
        return <circle key={i} className="lobby-box" cx={x} cy={-y} r={extent / 30} />
      })}
      <circle r={extent / 60} />
    </svg>
    <p>Solid line: round {index + 1}. {next ? 'Dashed line: the following zone. ' : ''}{boxes
      ? 'Yellow dots: mystery boxes. ' : ''}North is up.</p>
    <ZoneMap mountMap={mountMap}
      view={{
        center: settings.center, current: round.zone, next: next?.zone ?? null,
        position: index === 0 ? position : null, boxes,
      }} />
  </div>
}
