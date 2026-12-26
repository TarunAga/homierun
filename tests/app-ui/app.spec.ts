import { readFileSync } from 'node:fs'
import { expect, test, type Page, type Route } from '@playwright/test'
import { snapshots } from '../fixtures/snapshots'
import { createFakeServer, waitingLobby } from '../lobby-ui/fakeServer'

const lobby = waitingLobby()
const token = 'ab'.repeat(16)
const session = {
  access_token: 'synthetic-guest', token_type: 'bearer', expires_in: 3600, refresh_token: 'synthetic-refresh',
  expires_at: 4_000_000_000, user: { id: '40000000-0000-4000-8000-000000000001', aud: 'authenticated', is_anonymous: true },
}
// The policy the release really sends.
const policy = /Content-Security-Policy: (.+)/.exec(
  readFileSync(new URL('../../ops/headers.template', import.meta.url), 'utf8'))![1]!
  .replaceAll('{SUPABASE_ORIGIN}', 'https://project.example.test')
const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' }

/** Answers for the hosted project and the human check. Anything else outside the app is recorded and blocked. */
async function hosted(page: Page, { signedIn = false, blocked = false, server = createFakeServer(lobby) } = {}) {
  const seen = { signups: [] as unknown[], checks: 0, unexpected: [] as string[], urls: [] as string[], refused: [] as string[],
    /** While true, nothing reaches the hosted project. */
    down: false, renewals: 0 }
  page.on('console', message => { if (/Content Security Policy/i.test(message.text())) seen.refused.push(message.text()) })
  await page.route('**/*', async route => {
    const request = route.request()
    const url = new URL(request.url())
    seen.urls.push(request.url())
    if (url.hostname === '127.0.0.1') {
      if (request.resourceType() !== 'document') return route.continue()
      const response = await route.fetch()
      return route.fulfill({ response, headers: { ...response.headers(), 'content-security-policy': policy } })
    }
    if (url.hostname === 'api.maptiler.com') {
      return url.pathname.endsWith('style.json')
        ? route.fulfill({ json: { version: 8, sources: {}, layers: [] }, headers: cors })
        : route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg"/>' })
    }
    if (url.hostname === 'project.example.test') {
      if (seen.down) return route.abort()
      if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors })
      if (url.pathname === '/auth/v1/signup') {
        seen.signups.push(request.postDataJSON())
        return route.fulfill({ json: session, headers: cors })
      }
      if (url.pathname === '/auth/v1/token') {
        seen.renewals++
        // Short-lived, so that a test can outlast it.
        const expires_at = Math.floor(Date.now() / 1000) + 8
        return route.fulfill({ json: { ...session, expires_in: 8, expires_at }, headers: cors })
      }
      const name = /^\/rest\/v1\/rpc\/(\w+)$/.exec(url.pathname)?.[1]
      if (name) {
        const reply = await server.transport.call(name as 'sync_v1', request.postDataJSON()).catch(() => null)
        return reply ? route.fulfill({ json: reply, headers: cors }) : route.abort()
      }
    }
    if (url.hostname === 'challenges.cloudflare.com') {
      seen.checks++
      if (blocked) return route.abort()
      return route.fulfill({ contentType: 'text/javascript', body: `window.turnstile = {
        render(element, options) {
          element.textContent = 'Synthetic check for ' + options.sitekey
          // The real widget has these fixed sizes.
          const box = document.createElement('div')
          const [width, height] = options.size === 'compact' ? [150, 140] : [300, 65]
          box.style.cssText = 'margin:0;width:' + width + 'px;height:' + height + 'px'
          element.append(box)
          if (window.check === 'wait') return 'widget'
          setTimeout(() => window.check === 'fail'
            ? options['error-callback']('600010') : options.callback('synthetic-proof'), 300)
          return 'widget'
        },
        remove() {},
      }` })
    }
    seen.unexpected.push(url.origin)
    return route.abort()
  })
  if (signedIn) {
    await page.addInitScript(value => localStorage.setItem('sb-project-auth-token', value), JSON.stringify(session))
  }
  return { server, seen }
}

/** Counts GPS watches from outside the app. */
async function countWatches(page: Page) {
  await page.addInitScript(() => {
    const counts = { live: 0, started: 0 }
    Object.assign(window, { gpsCounts: counts })
    const { geolocation } = navigator
    const watch = geolocation.watchPosition.bind(geolocation)
    const clear = geolocation.clearWatch.bind(geolocation)
    const open = new Set<number>()
    geolocation.watchPosition = (...args) => {
      const id = watch(...args)
      open.add(id)
      counts.started++
      counts.live = open.size
      return id
    }
    geolocation.clearWatch = id => { clear(id); open.delete(id); counts.live = open.size }
  })
  return () => page.evaluate(() => (window as unknown as { gpsCounts: { live: number, started: number } }).gpsCounts)
}

async function join(page: Page) {
  await page.getByLabel('Your name').fill('Birch')
  await page.getByRole('button', { name: 'Join lobby' }).click()
}

test('an invite link joins after one human check and leaves no trace of the token', async ({ page }) => {
  const { seen, server } = await hosted(page)
  await page.goto('/join#' + token)
  await expect(page.getByText('Invite link received')).toBeVisible()
  expect(page.url()).toMatch(/\/join$/)
  // Nothing is asked of a visitor who has not decided to play yet.
  expect(seen).toMatchObject({ signups: [], checks: 0 })
  await join(page)
  const dialog = page.getByRole('dialog', { name: 'Checking you’re a person' })
  await expect(dialog).toBeVisible()
  await expect(page).toHaveURL('/lobby/' + lobby.lobbyId)
  await expect(dialog).toHaveCount(0)
  expect(seen.checks).toBe(1)
  expect(seen.signups).toEqual([expect.objectContaining({ gotrue_meta_security: { captcha_token: 'synthetic-proof' } })])
  expect(server.sent('join_lobby_v1')).toMatchObject([{ inviteToken: token }])
  expect(seen.urls.join()).not.toContain(token)
  expect(seen.unexpected).toEqual([])

  await page.goBack()
  await page.goForward()
  expect(page.url()).not.toContain(token)
  // A returning guest is not checked again.
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Lobby', exact: true })).toBeVisible()
  expect(seen.signups).toHaveLength(1)
  expect(seen.refused).toEqual([])
})

test('a failed, blocked or cancelled human check explains itself and can be tried again', async ({ page }) => {
  const { seen } = await hosted(page)
  await page.goto('/join#' + token)
  const behave = (value: string) => page.evaluate(next => { Object.assign(window, { check: next }) }, value)
  await behave('fail')
  await join(page)
  const problem = page.getByText('Couldn’t start or restore your guest session.')
  await expect(problem).toBeVisible()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await behave('wait')
  await join(page)
  await page.getByRole('button', { name: 'Cancel' }).click()
  await expect(problem).toBeVisible()
  expect(seen.signups).toEqual([])
  await behave('pass')
  await join(page)
  await expect(page).toHaveURL('/lobby/' + lobby.lobbyId)
})

test('a blocked check script does not hang the page', async ({ page }) => {
  await hosted(page, { blocked: true })
  await page.goto('/join#' + token)
  await join(page)
  await expect(page.getByText('Couldn’t start or restore your guest session.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Join lobby' })).toBeEnabled()
})

test('unknown and malformed routes lead home, and test screens do not exist', async ({ page }) => {
  await hosted(page)
  for (const path of ['/nowhere', '/lobby/demo', '/match/demo', '/results/1', '/diagnostics/location', '/preview']) {
    await page.goto(path)
    await expect(page.getByRole('heading', { name: 'Page not found' }), path).toBeVisible()
  }
  await page.getByRole('link', { name: 'Back to home' }).click()
  await expect(page.getByRole('button', { name: 'Create a lobby' })).toBeVisible()
  await expect(page.getByText('Explore the rounds')).toHaveCount(0)
})

test('a deep link without a guest session says so and never signs up by itself', async ({ page }) => {
  const { seen } = await hosted(page)
  for (const screen of ['lobby', 'match', 'results']) {
    await page.goto(`/${screen}/${lobby.lobbyId}`)
    await expect(page.getByText('Couldn’t restore your guest session.')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Back to home' })).toBeVisible()
  }
  expect(seen.signups).toEqual([])
})

test('a stale match link returns to the lobby', async ({ page }) => {
  await hosted(page, { signedIn: true })
  await page.goto('/results/' + lobby.lobbyId.toUpperCase())
  await expect(page).toHaveURL('/lobby/' + lobby.lobbyId)
  await expect(page.getByText('Players (3 of 20)')).toBeVisible()
})

test('the map loads on demand under the release security policy', async ({ page }) => {
  const { seen } = await hosted(page, { signedIn: true })
  await page.goto('/')
  await expect(page.getByRole('button', { name: 'Create a lobby' })).toBeVisible()
  expect(seen.urls.filter(url => /maplibre|maptiler|browser-/.test(url))).toEqual([])
  await page.goto('/lobby/' + lobby.lobbyId)
  await expect(page.locator('canvas.maplibregl-canvas')).toBeVisible()
  await expect(page.getByText('Loading map…')).toHaveCount(0)
  expect(seen.refused).toEqual([])
  expect(seen.unexpected).toEqual([])
})

test('home warns while the phone is offline', async ({ page, context }) => {
  await hosted(page)
  await page.goto('/')
  await expect(page.getByRole('button', { name: 'Create a lobby' })).toBeVisible()
  await context.setOffline(true)
  await expect(page.getByText('You’re offline.')).toBeVisible()
  await context.setOffline(false)
  await expect(page.getByText('You’re offline.')).toHaveCount(0)
})

test('an old browser and an interrupted download get plain explanations', async ({ page }) => {
  await hosted(page)
  await page.addInitScript(() => { delete (Crypto.prototype as { randomUUID?: unknown }).randomUUID })
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Update your browser' })).toBeVisible()

  const other = await page.context().newPage()
  await other.route('**/assets/App-*.js', route => route.abort())
  await other.goto('/join#' + token)
  await expect(other.getByRole('heading', { name: 'HomieRun didn’t load' })).toBeVisible()
  expect(other.url()).toMatch(/\/join$/)
})

test('Stop sharing in one lobby tab stops the others, and GPS waits for a tap even after the start', async ({ context }) => {
  await context.grantPermissions(['geolocation'])
  const place = (east: number) => context.setGeolocation({ latitude: 0, longitude: east / 1e6, accuracy: 5 })
  await place(0)
  const server = createFakeServer(lobby)
  const pages = [await context.newPage(), await context.newPage()] as const
  const counts = [] as Awaited<ReturnType<typeof countWatches>>[]
  for (const page of pages) {
    counts.push(await countWatches(page))
    await hosted(page, { signedIn: true, server })
    await page.goto('/lobby/' + lobby.lobbyId)
    await page.getByRole('button', { name: 'Enable location' }).click()
    await expect(page.getByText('GPS ready.')).toBeVisible()
  }
  const [first, second] = pages
  // The stop reaches the other tab, but not the server.
  server.fail('stop_tracking_v1', ...Array<'NETWORK'>(20).fill('NETWORK'))
  await second.getByRole('button', { name: 'Stop sharing' }).click()
  await expect(first.getByRole('button', { name: 'Enable location' })).toBeVisible()
  for (let i = 1; i <= 5; i++) {
    await place(i)
    await first.waitForTimeout(700)
  }
  const key = 'homierun:stopped:' + lobby.lobbyId
  expect(await first.evaluate(name => localStorage.getItem(name), key)).not.toBeNull()
  for (const count of counts) expect(await count()).toEqual({ live: 0, started: 1 })

  server.lobby = { ...snapshots.dispersal, revision: server.lobby.revision + 1 } as never
  for (const page of pages) {
    await expect(page).toHaveURL('/match/' + lobby.lobbyId)
    await expect(page.getByRole('button', { name: 'Share location again' })).toBeVisible()
  }
  for (const count of counts) expect(await count()).toEqual({ live: 0, started: 1 })
  await first.getByRole('button', { name: 'Share location again' }).click()
  await expect.poll(counts[0]!).toEqual({ live: 1, started: 2 })
  expect(await counts[1]!()).toEqual({ live: 0, started: 1 })
})

test('a stop in the lobby holds in the match when the browser blocks storage', async ({ page, context }) => {
  await context.grantPermissions(['geolocation'])
  await context.setGeolocation({ latitude: 0, longitude: 0, accuracy: 5 })
  const count = await countWatches(page)
  await page.addInitScript(() => {
    Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('blocked', 'SecurityError') } })
  })
  const { server } = await hosted(page)
  await page.goto('/join#' + token)
  await join(page)
  await page.getByRole('button', { name: 'Enable location' }).click()
  await expect(page.getByText('GPS ready.')).toBeVisible()
  server.fail('stop_tracking_v1', ...Array<'NETWORK'>(20).fill('NETWORK'))
  await page.getByRole('button', { name: 'Stop sharing' }).click()
  await expect(page.getByText('Stopped on this phone.')).toBeVisible()
  server.lobby = { ...snapshots.dispersal, revision: server.lobby.revision + 1 } as never
  await expect(page.getByRole('button', { name: 'Share location again' })).toBeVisible()
  await page.waitForTimeout(1_000)
  expect(await count()).toEqual({ live: 0, started: 1 })
})

for (const [how, answer] of [
  ['does not arrive', (route: Route) => route.abort()],
  ['cannot be parsed', (route: Route) => route.fulfill({ contentType: 'text/javascript', body: 'let a = ;' })],
] as const) {
  test(`the page explains itself and hides the invite when the app script ${how}`, async ({ page }) => {
    const logs: string[] = []
    page.on('console', message => logs.push(message.text()))
    const { seen } = await hosted(page)
    await page.route('**/assets/index-*.js', answer)
    await page.goto('/join#' + token)
    await expect(page.getByText('Loading HomieRun…')).toBeVisible()
    await expect(page.getByText('If you came from an invite, open it again.')).toBeVisible()
    expect(page.url()).toMatch(/\/join$/)
    expect(await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, history.state])))
      .not.toContain(token)
    expect(logs.join()).not.toContain(token)
    expect(seen.urls.join()).not.toContain(token)
    expect(seen.refused).toEqual([])
  })
}

test('the invite leaves the address bar before the app arrives, and still joins', async ({ page }) => {
  const { server } = await hosted(page)
  let release = () => {}
  const held = new Promise<void>(resolve => { release = resolve })
  await page.route('**/assets/index-*.js', async route => { await held; await route.fallback() })
  await page.goto('/join#' + token, { waitUntil: 'commit' })
  await expect(page).toHaveURL('/join')
  await expect(page.getByText('Loading HomieRun…')).toBeVisible()
  // Help appears only when loading takes long.
  await expect(page.getByText('check your connection and reload')).toBeHidden()
  release()
  await expect(page.getByText('Invite link received')).toBeVisible()
  expect(await page.evaluate(secret => Object.values(window as object).includes(secret), token)).toBe(false)
  await join(page)
  await expect(page).toHaveURL('/lobby/' + lobby.lobbyId)
  expect(server.sent('join_lobby_v1')).toMatchObject([{ inviteToken: token }])
})

test('an invite still works when only the small first script is missing', async ({ page }) => {
  await hosted(page)
  await page.route('**/start.js', route => route.abort())
  await page.goto('/join#' + token)
  await expect(page.getByText('Invite link received')).toBeVisible()
  expect(page.url()).toMatch(/\/join$/)
})

test('a browser without JavaScript is told what is missing', async ({ browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false })
  const page = await context.newPage()
  await page.goto('/')
  // Text locators skip noscript.
  await expect(page.locator('noscript p')).toBeVisible()
  await expect(page.locator('noscript p')).toHaveText(/HomieRun needs JavaScript/)
  await context.close()
})

test('a session that expires without signal is a lost connection, and play resumes with the signal', async ({ page }) => {
  const { seen, server } = await hosted(page)
  await page.addInitScript(value => { localStorage['sb-project-auth-token'] ??= value },
    JSON.stringify({ ...session, expires_at: 1 }))
  server.lobby = { ...snapshots.dispersal } as never
  await page.goto('/match/' + lobby.lobbyId)
  await expect(page.getByRole('heading', { name: 'Spread out' })).toBeVisible()
  expect(seen.renewals).toBeGreaterThan(0)
  seen.down = true
  const lost = page.getByText('Can’t reach the game server. Reconnecting…')
  await expect(lost).toBeVisible({ timeout: 6_000 })
  // Long enough for the session to run out.
  for (let i = 0; i < 24; i++) {
    await page.waitForTimeout(500)
    await expect(page.getByText('Couldn’t restore your guest session.')).toHaveCount(0)
    await expect(lost).toBeVisible()
  }
  seen.down = false
  await expect(lost).toHaveCount(0, { timeout: 5_000 })
  expect(seen.signups).toEqual([])
})

test('Back during the human check closes it, and nobody joins', async ({ page }) => {
  const { seen, server } = await hosted(page)
  await page.goto('/')
  await page.evaluate(() => { Object.assign(window, { check: 'wait' }) })
  await page.getByRole('button', { name: 'Join with a code' }).click()
  await page.getByLabel('Join code').fill('ABCDEFGH')
  await join(page)
  await expect(page.getByText('Synthetic check')).toBeVisible()
  await page.goBack()
  await expect(page.getByRole('button', { name: 'Create a lobby' })).toBeVisible()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  // The next check starts afresh, and this one passes after Back.
  await page.evaluate(() => { Object.assign(window, { check: 'pass' }) })
  await page.getByRole('button', { name: 'Join with a code' }).click()
  await page.getByLabel('Join code').fill('ABCDEFGH')
  await join(page)
  await expect(page.getByText('Synthetic check')).toBeVisible()
  await page.goBack()
  await page.waitForTimeout(1_000)
  await expect(page.getByRole('dialog')).toHaveCount(0)
  expect(seen.signups).toEqual([])
  expect(server.sent('join_lobby_v1')).toEqual([])
})

for (const width of [320, 390]) {
  test(`the human check fits a ${width} px screen and gives focus back when cancelled`, async ({ page }) => {
    await page.setViewportSize({ width, height: 568 })
    await hosted(page)
    await page.goto('/join#' + token)
    await page.evaluate(() => { Object.assign(window, { check: 'wait' }) })
    await join(page)
    const dialog = page.getByRole('dialog')
    await expect(dialog.getByText('Synthetic check')).toBeVisible()
    expect(await dialog.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await expect(page.getByRole('button', { name: 'Join lobby' })).toBeFocused()
  })
}

test('home offers the results of the match this tab last saw end', async ({ page }) => {
  const { server } = await hosted(page, { signedIn: true })
  const results = page.getByRole('button', { name: 'See your last results' })
  const asked = () => server.sent('resume_v1').map(input => input.lobbyId ?? null)
  await page.goto('/')
  await expect.poll(asked).toEqual([null])
  server.lobby = { ...snapshots.finished } as never
  await page.goto('/results/' + lobby.lobbyId)
  await page.getByRole('button', { name: 'Back to home' }).click()
  await results.click()
  await expect(page).toHaveURL('/results/' + lobby.lobbyId)

  // Only the lobby ID is kept, and only until this tab closes.
  const stored = () => page.evaluate(() => JSON.stringify([{ ...sessionStorage }, Object.keys(localStorage)]))
  expect(await stored()).toBe(JSON.stringify([{ 'homierun:last-result': lobby.lobbyId }, ['sb-project-auth-token']]))
  const other = await page.context().newPage()
  await hosted(other, { signedIn: true, server })
  await other.goto('/')
  await expect(other.getByRole('button', { name: 'Create a lobby' })).toBeVisible()
  await other.waitForTimeout(300)
  await expect(other.getByRole('button', { name: 'See your last results' })).toHaveCount(0)

  // Expired results are forgotten.
  server.fail('resume_v1', 'NOT_MEMBER', 'NOT_MEMBER')
  await page.goto('/')
  await expect.poll(stored).toBe(JSON.stringify([{}, ['sb-project-auth-token']]))
  await expect(results).toHaveCount(0)
})

test('home looks for the current game again when the phone is back online', async ({ page }) => {
  const { server, seen } = await hosted(page, { signedIn: true })
  server.current = true
  seen.down = true
  await page.goto('/')
  await expect(page.getByRole('button', { name: 'Create a lobby' })).toBeVisible()
  // Let every retry of the first lookup fail.
  await page.waitForTimeout(3_000)
  const back = page.getByRole('button', { name: 'Return to your game' })
  await expect(back).toHaveCount(0)
  seen.down = false
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect(back).toBeVisible()
})

test('the invite kept for the leader is gone once the match is open, however it was opened', async ({ page }) => {
  const key = 'homierun.invite.' + lobby.lobbyId
  const { server } = await hosted(page, { signedIn: true })
  await page.goto('/')
  for (const [snapshot, screen] of [[snapshots.dispersal, 'match'], [snapshots.finished, 'results']] as const) {
    await page.evaluate(([name, value]) => sessionStorage.setItem(name!, value!),
      [key, JSON.stringify({ inviteToken: token, joinCode: 'ABCDEFGH' })])
    server.lobby = { ...snapshot } as never
    // Never through the lobby screen, which clears it by itself.
    await page.goto('/match/' + lobby.lobbyId)
    await expect(page).toHaveURL(`/${screen}/${lobby.lobbyId}`)
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
    await expect.poll(() => page.evaluate(name => sessionStorage.getItem(name), key)).toBeNull()
  }
})
