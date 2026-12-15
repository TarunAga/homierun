import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'

const emptyMap = {
  version: 8,
  sources: {},
  layers: [{ id: 'park', type: 'background', paint: { 'background-color': '#2a4d41' } }],
}

async function stubMap(page: Page, styleFailed: () => boolean = () => false) {
  await page.route('https://api.maptiler.com/**', async route => {
    if (styleFailed() || !route.request().url().includes('style.json')) {
      await route.abort()
    } else {
      await route.fulfill({ json: emptyMap, headers: { 'Access-Control-Allow-Origin': '*' } })
    }
  })
}

test('renders a zone map locally and resumes it after the Pocket Mode lock is released', async ({ page, context }, info) => {
  await stubMap(page)
  await context.grantPermissions(['geolocation'])
  await context.setGeolocation({ latitude: 37.77, longitude: -122.49, accuracy: 5 })
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'wakeLock', {
      value: {
        async request() {
          const lock = Object.assign(new EventTarget(), { released: false, async release() {
            lock.released = true
            lock.dispatchEvent(new Event('release'))
          } })
          window.addEventListener('synthetic-wake-lock-release', () => { void lock.release() }, { once: true })
          return lock
        },
      },
    })
  })

  await page.goto('/diagnostics/location')
  await expect(page.getByRole('heading', { name: 'Location field diagnostics' })).toBeVisible()
  await page.getByRole('button', { name: 'Enable location' }).click()
  await expect(page.getByText('GPS ready.')).toBeVisible()
  await expect(page.locator('canvas.maplibregl-canvas')).toBeVisible()
  await expect(page.getByText('Loading map…')).toHaveCount(0)
  await expect(page.getByText(/inside the current boundary/)).toBeVisible()
  await expect(page.getByRole('link', { name: /OpenStreetMap contributors/ })).toBeVisible()
  await page.screenshot({ path: info.outputPath('synthetic-map.png') })

  await page.getByRole('button', { name: 'Enter Pocket Mode' }).click()
  await expect(page.getByText('Keeping screen awake.')).toBeVisible()
  await expect(page.locator('canvas.maplibregl-canvas')).toHaveCount(0)
  await page.evaluate(() => window.dispatchEvent(new Event('synthetic-wake-lock-release')))
  await expect(page.getByText(/Screen wake lock was released/)).toBeVisible()
  await page.getByRole('button', { name: 'Retry wake lock' }).click()
  await expect(page.getByText('Keeping screen awake.')).toBeVisible()
  await page.screenshot({ path: info.outputPath('synthetic-pocket.png') })

  await page.getByRole('button', { name: 'Return to map' }).click()
  await expect(page.locator('canvas.maplibregl-canvas')).toBeVisible()
  await expect(page.getByText('GPS ready.')).toBeVisible()
  await expect(page.getByRole('cell', { name: 'Wake lock releases' })).toHaveCount(0)
  await expect(page.getByRole('row', { name: /Wake lock releases/ })).toContainText('1')
  await page.getByRole('button', { name: 'Stop sharing' }).click()
  await expect(page.getByText('Location sharing is off.')).toBeVisible()
  await expect(page.getByText(/Waiting for GPS to estimate/)).toBeVisible()
})

test('keeps the text guidance during a provider outage and can retry loading', async ({ page }) => {
  let failed = true
  await stubMap(page, () => failed)
  await page.goto('/diagnostics/location')
  await expect(page.getByText(/map could not load/i)).toBeVisible()
  await expect(page.getByText(/Current zone · 200 m radius/)).toBeVisible()
  await expect(page.getByText(/Next zone · 170 m radius/)).toBeVisible()
  await expect(page.locator('canvas.maplibregl-canvas')).toHaveCount(0)
  failed = false
  await page.getByRole('button', { name: 'Retry map', exact: true }).click()
  await expect(page.locator('canvas.maplibregl-canvas')).toBeVisible()
  await expect(page.getByText('Loading map…')).toHaveCount(0)
})

test('reports permission denial and remains usable without WebGL', async ({ page }) => {
  await stubMap(page)
  await page.addInitScript(() => {
    Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', { value: () => null })
    Object.defineProperty(navigator, 'geolocation', {
      value: {
        watchPosition(_fix: PositionCallback, denied: PositionErrorCallback) {
          setTimeout(() => denied({ code: 1, message: '', PERMISSION_DENIED: 1, POSITION_UNAVAILABLE: 2, TIMEOUT: 3 }))
          return 1
        },
        clearWatch() {},
      },
    })
  })
  await page.goto('/diagnostics/location')
  await page.getByRole('button', { name: 'Enable location' }).click()
  await expect(page.getByText(/Location permission was denied/)).toBeVisible()
  await expect(page.getByText(/Map rendering is unavailable/)).toBeVisible()
  await expect(page.getByText(/Next zone · 170 m radius/)).toBeVisible()
  await page.getByRole('button', { name: 'Stop sharing' }).click()
  await expect(page.getByText('Location sharing is off.')).toBeVisible()
})
