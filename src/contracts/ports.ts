import type { Fix, RpcName, RpcRequest } from './inputs'
import type { RpcResponse, Snapshot } from './responses'

export interface Transport {
  ensureSession(): Promise<void>
  call<K extends RpcName>(name: K, request: RpcRequest<K>, signal?: AbortSignal): Promise<RpcResponse>
}

export type Availability = 'available' | 'denied' | 'timeout' | 'unavailable'
export interface LocationProvider {
  permission(): Promise<PermissionState | 'unsupported'>
  start(onFix: (fix: Fix) => void, onChange: (state: Availability) => void): void
  stop(): void
}

export interface WakeLock {
  request(onRelease: () => void): Promise<{ release(): Promise<void> }>
}

type Zone = Extract<Snapshot, { phase: 'active' }>['currentZone']
export interface MapView {
  render(view: {
    center: { lat: number, lng: number }
    current: Zone
    next: Zone | null
    position: Pick<Fix, 'lat' | 'lng' | 'accuracyM'> | null
    /** Mystery boxes to mark. */
    boxes?: { lat: number, lng: number }[] | undefined
  }): void
  pause(): void
  resume(): void
  destroy(): void
}

export interface GamePorts {
  transport: Transport
  location: LocationProvider
  /** Null when the browser has no screen wake lock. */
  wakeLock: WakeLock | null
  mountMap(element: HTMLElement): MapView
  nowMs(): number
}
