import { expect, it, vi } from 'vitest'
import { deferred } from './deferred'
import type { WakeLock } from '../../src/contracts'
import { createWakeLockController } from '../../src/location/wakeLock'

class Visibility extends EventTarget {
  visibilityState: DocumentVisibilityState = 'visible'
  set(value: DocumentVisibilityState) {
    this.visibilityState = value
    this.dispatchEvent(new Event('visibilitychange'))
  }
}

function wakeSetup(waitForResume = false) {
  const visibility = new Visibility()
  const requests: Array<ReturnType<typeof deferred<Awaited<ReturnType<WakeLock['request']>>>>> = []
  const releases: Array<() => void> = []
  const wake = createWakeLockController({
    request: vi.fn(onRelease => {
      const request = deferred<Awaited<ReturnType<WakeLock['request']>>>()
      requests.push(request)
      releases.push(onRelease)
      return request.promise
    }),
  }, { visibility, waitForResume })
  return { visibility, requests, releases, wake }
}
async function settle() {
  for (let i = 0; i < 6; i++) await Promise.resolve()
}

it('releases the result of an obsolete request before reacquiring after quick exit and entry', async () => {
  const { wake, requests } = wakeSetup()
  wake.setWanted(true)
  wake.retry()
  wake.setWanted(false)
  wake.setWanted(true)
  expect(requests).toHaveLength(1)
  expect(wake.status).toBe('off')
  const release = vi.fn().mockResolvedValue(undefined)
  requests[0]!.resolve({ release })
  await settle()
  expect(release).toHaveBeenCalledOnce()
  expect(requests).toHaveLength(2)
  const newerRelease = vi.fn().mockResolvedValue(undefined)
  requests[1]!.resolve({ release: newerRelease })
  await settle()
  expect(wake.status).toBe('held')
  wake.destroy()
  expect(wake.status).toBe('off')
  expect(newerRelease).toHaveBeenCalledOnce()
})

it('reports early release, allows retry and waits for explicit foreground resync', async () => {
  const { wake, requests, releases, visibility } = wakeSetup(true)
  wake.setWanted(true)
  releases[0]!()
  requests[0]!.resolve({ release: vi.fn().mockResolvedValue(undefined) })
  await settle()
  expect(wake.status).toBe('released')
  wake.retry()
  requests[1]!.reject(new Error('Request denied'))
  await settle()
  expect(wake.status).toBe('denied')
  wake.retry()
  const release = vi.fn().mockResolvedValue(undefined)
  requests[2]!.resolve({ release })
  await settle()
  expect(wake.status).toBe('held')
  visibility.set('hidden')
  expect(wake.status).toBe('released')
  expect(release).toHaveBeenCalledOnce()
  visibility.set('visible')
  await settle()
  expect(requests).toHaveLength(3)
  wake.confirmResume()
  expect(requests).toHaveLength(4)
  wake.destroy()
  const lateRelease = vi.fn().mockResolvedValue(undefined)
  requests[3]!.resolve({ release: lateRelease })
  await settle()
  expect(lateRelease).toHaveBeenCalledOnce()
})

it('does not reacquire after an unexpected release until requested and distinguishes unsupported', async () => {
  const { wake, requests, releases } = wakeSetup()
  wake.setWanted(true)
  requests[0]!.resolve({ release: vi.fn().mockResolvedValue(undefined) })
  await settle()
  releases[0]!()
  expect(wake.status).toBe('released')
  expect(requests).toHaveLength(1)
  wake.destroy()
  const unsupported = createWakeLockController(null, { visibility: new Visibility() })
  unsupported.setWanted(true)
  expect(unsupported.status).toBe('unsupported')
  unsupported.destroy()
})
