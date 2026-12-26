import type { MapView } from '../contracts'

type Mount = (element: HTMLElement) => MapView
type View = Parameters<MapView['render']>[0]

/** A map that loads MapLibre only when a screen first shows one. Calls made meanwhile are kept. */
export function createLazyMap(load: () => Promise<Mount>) {
  return function mountMap(element: HTMLElement): MapView {
    let map: MapView | undefined
    let latest: View | undefined
    let paused = false
    let destroyed = false
    const status = element.ownerDocument.createElement('p')
    status.setAttribute('role', 'status')
    const retry = element.ownerDocument.createElement('button')
    retry.type = 'button'
    retry.textContent = 'Retry map'

    function start() {
      retry.remove()
      status.textContent = 'Loading map…'
      element.append(status)
      load().then(mount => {
        if (destroyed) return
        status.remove()
        map = mount(element)
        if (paused) map.pause()
        if (latest) map.render(latest)
      }).catch(() => {
        if (destroyed || map) return
        status.textContent = 'The map didn’t load. You can still play with the zone and distance text.'
        element.append(retry)
      })
    }
    retry.addEventListener('click', start)
    start()

    return {
      render(view) {
        latest = view
        map?.render(view)
      },
      pause() {
        paused = true
        map?.pause()
      },
      resume() {
        paused = false
        map?.resume()
      },
      destroy() {
        destroyed = true
        map?.destroy()
        status.remove()
        retry.remove()
      },
    }
  }
}
