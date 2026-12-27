import { describe, expect, it, vi } from 'vitest'
import type { MapView } from '../../src/contracts'
import { readConfig } from '../../src/app/config'
import { createLazyMap } from '../../src/app/lazyMap'
import { unsupportedReason } from '../../src/app/support'

const local = { VITE_SUPABASE_URL: 'http://127.0.0.1:54421', VITE_SUPABASE_PUBLISHABLE_KEY: 'synthetic' }
const hosted = { ...local, VITE_SUPABASE_URL: 'https://project.example.test' }

describe('public configuration', () => {
  it('needs no human check for a local backend, even when a key is set', () => {
    const expected = { config: { url: local.VITE_SUPABASE_URL, publishableKey: 'synthetic', turnstileSiteKey: null } }
    expect(readConfig(local)).toEqual(expected)
    expect(readConfig({ ...local, VITE_TURNSTILE_SITE_KEY: 'site' })).toEqual(expected)
  })

  it('requires a human check for a hosted backend', () => {
    expect(readConfig(hosted)).toEqual({ missing: ['VITE_TURNSTILE_SITE_KEY'] })
    expect(readConfig({ ...hosted, VITE_TURNSTILE_SITE_KEY: 'site' }))
      .toMatchObject({ config: { turnstileSiteKey: 'site' } })
  })

  it.each(['', 'nonsense', 'http://project.example.test', 'ftp://127.0.0.1'])('refuses the address %j', url => {
    expect(readConfig({ ...local, VITE_SUPABASE_URL: url })).toEqual({ missing: ['VITE_SUPABASE_URL'] })
  })

  const legacy = (role: string) =>
    ['{"alg":"HS256"}', JSON.stringify({ iss: 'supabase', role }), 'x'].map(part => btoa(part).replace(/=+$/, '')).join('.')
  it('refuses a server key, which must never be used in a browser', () => {
    for (const key of ['sb_secret_synthetic', legacy('service_role')]) {
      expect(readConfig({ ...local, VITE_SUPABASE_PUBLISHABLE_KEY: key }))
        .toEqual({ missing: ['VITE_SUPABASE_PUBLISHABLE_KEY'] })
    }
    for (const key of ['sb_publishable_synthetic', legacy('anon'), 'a.b.c']) {
      expect(readConfig({ ...local, VITE_SUPABASE_PUBLISHABLE_KEY: key })).toMatchObject({ config: { publishableKey: key } })
    }
  })

  it('names everything that is missing', () => {
    expect(readConfig({})).toEqual({ missing: ['VITE_SUPABASE_URL', 'VITE_SUPABASE_PUBLISHABLE_KEY'] })
  })
})

describe('browser support', () => {
  const modern = {
    isSecureContext: true, crypto: { randomUUID() {} }, Intl: { Segmenter: function () {} },
    AbortSignal: { any() {}, timeout() {} },
  }
  const reason = (change: object) => unsupportedReason({ ...modern, ...change } as unknown as typeof globalThis)

  it('separates a plain HTTP page from an old browser', () => {
    expect(reason({})).toBeNull()
    expect(reason({ isSecureContext: false, crypto: {} })).toBe('insecure')
    expect(reason({ crypto: {} })).toBe('outdated')
    expect(reason({ Intl: {} })).toBe('outdated')
    expect(reason({ AbortSignal: { timeout() {} } })).toBe('outdated')
  })
})

describe('map loading', () => {
  const view = (radiusM: number) => ({
    center: { lat: 0, lng: 0 }, current: { radiusM, boundary: null }, next: null, position: null,
  })
  function setup() {
    const nodes: { tag: string, textContent: string, click?: () => void, attached: boolean }[] = []
    const element = {
      ownerDocument: { createElement(tag: string) {
        const node = {
          tag, textContent: '', attached: false, setAttribute() {}, remove() { node.attached = false },
          addEventListener(_: string, listener: () => void) { node.click = listener },
          click: undefined as (() => void) | undefined,
        }
        nodes.push(node as never)
        return node
      } },
      append(node: { attached: boolean }) { node.attached = true },
    } as unknown as HTMLElement
    const map = { render: vi.fn(), pause: vi.fn(), resume: vi.fn(), destroy: vi.fn() } satisfies MapView
    return { element, map, shown: () => nodes.filter(node => node.attached) }
  }

  it('replays only the latest view, and nothing after the screen closed', async () => {
    const { element, map, shown } = setup()
    const open = createLazyMap(async () => () => map)(element)
    open.pause()
    open.render(view(200))
    open.render(view(170))
    await vi.waitFor(() => expect(map.render).toHaveBeenCalledExactlyOnceWith(view(170)))
    expect(map.pause).toHaveBeenCalledOnce()
    expect(shown()).toEqual([])
    open.destroy()
    expect(map.destroy).toHaveBeenCalledOnce()

    const mount = vi.fn(() => map)
    createLazyMap(async () => mount)(element).destroy()
    await Promise.resolve()
    expect(mount).not.toHaveBeenCalled()
  })

  it('offers a retry when the download fails', async () => {
    const { element, map, shown } = setup()
    const load = vi.fn<() => Promise<() => MapView>>().mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(() => map)
    createLazyMap(load)(element).render(view(200))
    await vi.waitFor(() => expect(shown().map(node => node.tag)).toEqual(['p', 'button']))
    expect(shown()[0]!.textContent).toContain('still play')
    shown()[1]!.click!()
    await vi.waitFor(() => expect(map.render).toHaveBeenCalledOnce())
    expect(shown()).toEqual([])
  })
})
