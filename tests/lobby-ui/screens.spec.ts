import { expect, test, type BrowserContext, type Page, type TestInfo } from '@playwright/test'
import { snapshots } from '../fixtures/snapshots'

const lobbyPath = '/lobby/' + snapshots.waiting.lobbyId
const token = '0123456789abcdef0123456789abcdef'

async function allowLocation(context: BrowserContext, accuracy = 5) {
  await context.grantPermissions(['geolocation'])
  await context.setGeolocation({ latitude: 0, longitude: 0, accuracy })
}

/** Screenshots at a phone and a desktop width, plus a sideways-scroll check. */
async function capture(page: Page, info: TestInfo, name: string) {
  for (const [label, width, height] of [['phone', 390, 844], ['desktop', 1280, 800]] as const) {
    await page.setViewportSize({ width, height })
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0)
    await page.screenshot({ path: info.outputPath(`${name}-${label}.png`), fullPage: true })
  }
  await page.setViewportSize({ width: 390, height: 844 })
}

test('opening an invite link replaces its history entry and joins without the token in any URL', async ({ page }, info) => {
  const logs: string[] = []
  page.on('console', message => logs.push(message.text()))
  await page.goto('/')
  await expect(page.getByRole('button', { name: 'Create a lobby' })).toBeVisible()
  await capture(page, info, 'home')
  const before = await page.evaluate(() => history.length)
  await page.goto('/join#' + token)
  await expect(page.getByText('Invite link received.', { exact: false })).toBeVisible()
  expect(new URL(page.url()).hash).toBe('')
  expect(await page.evaluate(() => history.length)).toBe(before + 1)
  await expect(page.getByLabel('Join code')).toHaveCount(0)
  await page.goBack()
  await page.goForward()
  expect(page.url()).not.toContain(token)

  await page.goto('/join#' + token)
  await page.getByLabel('Your name').fill('Birch')
  await capture(page, info, 'join-link')
  await page.getByRole('button', { name: 'Join lobby' }).click()
  await expect(page).toHaveURL(new RegExp(lobbyPath + '$'))
  expect(await page.evaluate(() => window.server.sent('join_lobby_v1')[0]?.inviteToken)).toBe(token)
  expect(logs.join('\n')).not.toContain(token)
})

test('an expired link, a taken name and a full lobby each get a clear message and a code fallback', async ({ page }, info) => {
  await page.goto('/join#' + token)
  await page.evaluate(() => window.server.fail('join_lobby_v1', 'INVITE_UNAVAILABLE', 'NAME_TAKEN', 'CAPACITY_REACHED'))
  await page.getByLabel('Your name').fill('Birch')
  const join = page.getByRole('button', { name: 'Join lobby' })
  await join.click()
  await expect(page.getByRole('alert')).toContainText('This invite isn’t available.')
  await expect(page.getByLabel('Join code')).toBeVisible()
  await capture(page, info, 'join-expired')

  await join.click()
  await expect(page.getByText('Enter the 8-character code.', { exact: false })).toBeVisible()
  await page.getByLabel('Join code').fill('abcd-efgh')
  await join.click()
  await expect(page.getByRole('alert')).toContainText('already uses that name')
  await expect(page.getByLabel('Your name')).toHaveAttribute('aria-invalid', 'true')
  await join.click()
  await expect(page.getByRole('alert')).toContainText('lobby is full')
  expect(await page.evaluate(() => window.server.sent('join_lobby_v1').at(-1)?.joinCode)).toBe('ABCDEFGH')
})

test('create: location denied, invalid zone, park outline, preview and then the invite', async ({ page }, info) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'Create a lobby' }).click()
  await page.getByRole('button', { name: 'Use my location as centre' }).click()
  await expect(page.getByText(/Location permission was denied/)).toBeVisible()
  await expect(page.getByText(/You can still type the centre/)).toBeVisible()

  await page.getByLabel('Your name').fill('Aster')
  await page.getByLabel('Centre latitude').fill('0')
  await page.getByLabel('Centre longitude').fill('0')
  await page.getByLabel('Start radius (m)', { exact: true }).fill('99')
  await page.getByRole('button', { name: 'Preview schedule and zones' }).click()
  await expect(page.getByLabel('Start radius (m)', { exact: true })).toHaveAccessibleDescription(/100 to 3,000 m/)
  await expect(page.getByRole('alert').filter({ hasText: 'Fix the highlighted settings' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Create lobby' })).toHaveCount(0)
  await capture(page, info, 'create-invalid')
  await page.getByLabel('Start radius (m)', { exact: true }).fill('200')

  await page.getByRole('button', { name: 'Draw a park outline' }).click()
  const sketch = page.getByRole('img', { name: /Outline sketch/ })
  await sketch.scrollIntoViewIfNeeded()
  const box = (await sketch.boundingBox())!
  // A bow tie first: the order of taps makes two edges cross.
  for (const [x, y] of [[0.2, 0.2], [0.8, 0.8], [0.8, 0.2], [0.2, 0.8]] as const) {
    await sketch.click({ position: { x: box.width * x, y: box.height * y } })
  }
  await expect(page.getByText(/crosses or touches itself/)).toBeVisible()
  await page.getByRole('button', { name: 'Clear outline' }).click()
  for (const [x, y] of [[0.2, 0.2], [0.8, 0.25], [0.75, 0.8], [0.25, 0.75]] as const) {
    await sketch.click({ position: { x: box.width * x, y: box.height * y } })
  }
  await expect(page.getByRole('img', { name: 'Outline sketch with 4 corners' })).toBeVisible()
  await expect(page.getByLabel(/Corners, one/)).toHaveValue(/^0\.\d+, -0\.\d+\n/)

  await page.getByRole('button', { name: 'Preview schedule and zones' }).click()
  await expect(page.getByText('17 min 7 s')).toBeVisible()
  await expect(page.getByRole('img', { name: /Round 1 playable zone/ })).toBeVisible()
  await page.getByRole('button', { name: 'Show round 5 zone' }).click()
  await expect(page.getByRole('img', { name: /Round 5 playable zone/ })).toBeVisible()
  await capture(page, info, 'create-preview')

  // Editing after a preview requires a new one.
  await page.getByLabel('Catch distance (m)').fill('20')
  await expect(page.getByRole('button', { name: 'Create lobby' })).toHaveCount(0)
  await page.getByRole('button', { name: 'Preview schedule and zones' }).click()
  await page.getByRole('button', { name: 'Create lobby' }).click()
  await expect(page.getByRole('img', { name: /QR code/ })).toBeVisible()
  const code = await page.getByTestId('join-code').innerText()
  expect(code).toMatch(/^[A-HJ-NP-Z2-9]{8}$/)
  const sent = await page.evaluate(() => window.server.sent('create_lobby_v1')[0]!)
  expect(sent.joinCode).toBe(code)
  expect(page.url()).not.toContain(sent.inviteToken as string)
  expect(await page.evaluate(() => localStorage.length)).toBe(0)
})

test('member view: no leader controls, long names stay plain text, full roster fits', async ({ page }, info) => {
  await page.goto(lobbyPath + '?long&full')
  await expect(page.getByRole('heading', { name: 'Players (20 of 20)' })).toBeVisible()
  await expect(page.getByText('<b>Maximiliana</b> 🌲🌲🌲')).toBeVisible()
  for (const name of ['Start game', 'Cancel lobby', 'Edit settings', 'Remove', 'Make leader', 'Replace invite']) {
    await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0)
  }
  await expect(page.getByRole('heading', { name: 'Invite players' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Stop sharing' })).toBeInViewport()
  await capture(page, info, 'lobby-member')

  await page.getByRole('button', { name: 'Leave lobby' }).click()
  await page.getByRole('button', { name: 'Leave', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'You left the lobby' })).toBeVisible()
})

test('member: missing permission, then preflight, ready and Stop sharing', async ({ page, context }, info) => {
  await page.goto(lobbyPath + '?notready')
  const ready = page.getByRole('button', { name: 'I’m ready' })
  await expect(ready).toBeDisabled()
  await page.getByRole('button', { name: 'Enable location' }).click()
  await expect(page.getByText(/Location permission was denied/)).toBeVisible()
  await expect(ready).toBeDisabled()
  await capture(page, info, 'lobby-permission-denied')

  await allowLocation(context, 40)
  await page.getByRole('button', { name: 'Retry location' }).click()
  await expect(page.getByText(/GPS accuracy is low/)).toBeVisible()
  await expect(ready).toBeDisabled()
  await context.setGeolocation({ latitude: 0, longitude: 0, accuracy: 5 })
  await expect(page.getByText('GPS ready.')).toBeVisible()
  await ready.click()
  await expect(page.getByText('✓ You’re ready')).toBeVisible()
  await page.getByRole('button', { name: 'Stop sharing' }).click()
  await expect(page.getByText('○ You’re not ready')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Enable location' })).toBeVisible()
  expect(await page.evaluate(() => window.server.sent('stop_tracking_v1').length)).toBe(1)
})

test('leader view: disabled Start explains why, lost invite is rotated, then the game starts', async ({ page, context }, info) => {
  await allowLocation(context)
  await page.goto(lobbyPath + '?as=leader&notready')
  const start = page.getByRole('button', { name: 'Start game' })
  await expect(start).toBeDisabled()
  await expect(start).toHaveAccessibleDescription(/Waiting for 3 to be ready: you, Birch, Cedar/)
  await expect(page.getByText(/no longer has the invite/)).toBeVisible()
  await page.getByRole('button', { name: 'Create new invite' }).click()
  await expect(page.getByRole('img', { name: /QR code/ })).toBeVisible()
  await page.getByRole('button', { name: 'Show every round’s zone and timing' }).click()
  await expect(page.getByText('17 min 7 s')).toBeVisible()
  await capture(page, info, 'lobby-leader')

  await page.getByRole('button', { name: 'Enable location' }).click()
  await page.getByRole('button', { name: 'I’m ready' }).click()
  await page.evaluate(() => window.server.change({
    roster: window.server.lobby.roster.map(member => ({ ...member, ready: true })),
  }))
  await expect(start).toBeEnabled()
  await start.click()
  await expect(page).toHaveURL(new RegExp('/match/' + snapshots.waiting.lobbyId + '$'))
  expect(await page.evaluate(() => sessionStorage.length)).toBe(0)
})

test('leader: stale settings are not overwritten, and lost connections are announced', async ({ page }, info) => {
  await page.goto(lobbyPath + '?as=leader')
  await page.getByRole('button', { name: 'Edit settings' }).click()
  await page.getByLabel('Catch distance (m)').fill('30')
  await page.getByRole('button', { name: 'Preview schedule and zones' }).click()
  const save = page.getByRole('button', { name: 'Save settings' })
  await expect(save).toBeEnabled()

  // The server rejects a version the screen has not seen change yet.
  await page.evaluate(() => window.server.fail('replace_settings', 'STALE_VERSION'))
  await save.click()
  await expect(page.getByRole('alert').filter({ hasText: 'changed before that was saved' })).toBeVisible()

  // The heartbeat then reveals a newer version made elsewhere.
  await page.evaluate(() => window.server.change({ settingsVersion: 2 }))
  await expect(page.getByText(/changed while you were editing/)).toBeVisible()
  await expect(save).toBeDisabled()
  await capture(page, info, 'lobby-stale-settings')
  await page.getByRole('button', { name: 'Load latest settings' }).click()
  await expect(page.getByLabel('Catch distance (m)')).toHaveValue('25')
  await page.getByRole('button', { name: 'Preview schedule and zones' }).click()
  await save.click()
  await expect(page.getByRole('button', { name: 'Edit settings' })).toBeVisible()

  await page.evaluate(() => { window.server.offline = true })
  await expect(page.getByText(/Connection lost. Reconnecting/)).toBeVisible()
  await expect(page.getByRole('button', { name: 'Start game' })).toBeDisabled()
  await capture(page, info, 'lobby-offline')
  await page.evaluate(() => { window.server.offline = false })
  await expect(page.getByText(/Connection lost/)).toHaveCount(0)

  await page.getByRole('button', { name: 'Cancel lobby' }).click()
  await page.getByRole('button', { name: 'Cancel the lobby' }).click()
  await expect(page.getByRole('heading', { name: 'Lobby cancelled' })).toBeVisible()
})

test('keyboard focus is visible and a removed player sees a neutral message', async ({ page }) => {
  await page.goto(lobbyPath)
  await expect(page.getByRole('heading', { name: /Players/ })).toBeVisible()
  await page.keyboard.press('Tab')
  expect(await page.evaluate(() => getComputedStyle(document.activeElement!).outlineStyle)).toBe('solid')
  await page.evaluate(() => { window.server.member = false })
  await expect(page.getByRole('heading', { name: 'Lobby unavailable' })).toBeVisible()
})

declare global {
  interface Window {
    gps: { watches: Map<number, PositionCallback>, emit(lat: number, lng: number): void }
    release: () => void
  }
}

/** A geolocation the test drives: readings arrive only when emitted, and live watches are countable. */
async function manualGps(page: Page) {
  await page.addInitScript(() => {
    let next = 1
    const watches = new Map<number, PositionCallback>()
    window.gps = {
      watches,
      emit(latitude, longitude) {
        for (const report of watches.values()) {
          report({ timestamp: Date.now(), coords: { latitude, longitude, accuracy: 5 } } as GeolocationPosition)
        }
      },
    }
    Object.defineProperty(navigator, 'geolocation', { value: {
      watchPosition(report: PositionCallback) { watches.set(next, report); return next++ },
      clearWatch(id: number) { watches.delete(id) },
      getCurrentPosition() {},
    } })
  })
}
const watching = (page: Page) => page.evaluate(() => window.gps.watches.size)
const emit = (page: Page, lat: number, lng: number) =>
  page.evaluate(([a, b]) => window.gps.emit(a!, b!), [lat, lng])

test('a pending "use my location" never overwrites the centre later', async ({ page }) => {
  await manualGps(page)
  await page.goto(lobbyPath + '?as=leader&notready')
  const edit = page.getByRole('button', { name: 'Edit settings' })
  const use = page.getByRole('button', { name: 'Use my location as centre' })
  const latitude = page.getByLabel('Centre latitude')

  await edit.click()
  await use.click()
  expect(await watching(page)).toBe(1)
  await page.getByRole('button', { name: 'Discard changes' }).click()
  await expect.poll(() => watching(page)).toBe(0)

  await edit.click()
  await use.click()
  await page.getByRole('button', { name: 'Stop sharing' }).click()
  await expect(use).toBeEnabled()

  await use.click()
  await page.getByRole('button', { name: 'Preview schedule and zones' }).click()
  await page.getByRole('button', { name: 'Save settings' }).click()
  await expect(edit).toBeVisible()
  await expect.poll(() => watching(page)).toBe(0)

  // A watch this button did not start keeps running, and an older reading is not used.
  await page.getByRole('button', { name: 'Enable location' }).click()
  await emit(page, 0.0005, 0.0005)
  await expect(page.getByText('GPS ready.')).toBeVisible()
  await edit.click()
  await use.click()
  await expect(latitude).toHaveValue('0')
  await page.waitForTimeout(20)
  await emit(page, 0.001, 0.001)
  await expect(latitude).toHaveValue('0.001000')
  expect(await watching(page)).toBe(1)
})

test('a park outline is only ever shown as the server clips it', async ({ page }, info) => {
  await page.goto(lobbyPath + '?park&holdpreview')
  await expect(page.getByText('Loading the playable zone')).toBeVisible()
  await expect(page.getByText(/Current zone ·/)).toHaveCount(0)
  await page.evaluate(() => {
    window.server.fail('preview_zones_v1', 'NETWORK')
    window.releasePreview!()
  })
  await expect(page.getByRole('alert').filter({ hasText: 'Can’t reach the server' })).toBeVisible()
  await expect(page.getByText(/Current zone ·/)).toHaveCount(0)
  await page.getByRole('button', { name: 'Load the playable zone again' }).click()
  await expect(page.getByText('Current zone · 200 m radius with park boundary')).toBeVisible()
  await expect(page.getByText(/Current zone ·/)).toHaveCount(1)

  await page.evaluate(() => window.server.change({
    settingsVersion: 2, settings: { ...window.server.lobby.settings, startRadiusM: 300 },
  }))
  await expect(page.getByText('Current zone · 300 m radius with park boundary')).toBeVisible()
  await capture(page, info, 'lobby-park')
})

test('a late join or create reply does not pull the player back', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'Join with a code' }).click()
  await page.evaluate(() => { window.release = window.server.hold('join_lobby_v1') })
  await page.getByLabel('Your name').fill('Birch')
  await page.getByLabel('Join code').fill('ABCDEFGH')
  await page.getByRole('button', { name: 'Join lobby' }).click()
  await page.getByRole('button', { name: 'Back to home' }).click()
  await expect(page.getByRole('button', { name: 'Create a lobby' })).toBeVisible()
  await page.evaluate(() => window.release())
  await page.waitForTimeout(300)
  expect(new URL(page.url()).pathname).toBe('/')

  await page.getByRole('button', { name: 'Create a lobby' }).click()
  await page.getByLabel('Your name').fill('Aster')
  await page.getByLabel('Centre latitude').fill('0')
  await page.getByLabel('Centre longitude').fill('0')
  await page.getByRole('button', { name: 'Preview schedule and zones' }).click()
  await page.evaluate(() => { window.release = window.server.hold('create_lobby_v1') })
  await page.getByRole('button', { name: 'Create lobby' }).click()
  await page.getByRole('button', { name: 'Back', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Create a lobby' })).toBeVisible()
  await page.evaluate(() => window.release())
  await page.waitForTimeout(300)
  expect(new URL(page.url()).pathname).toBe('/')
})

test('the way back to a current game appears after Create and after FORBIDDEN', async ({ page }) => {
  await page.goto('/')
  const back = page.getByRole('button', { name: 'Return to your game' })
  await page.getByRole('button', { name: 'Create a lobby' }).click()
  await page.evaluate(() => { window.server.current = true })
  await page.getByRole('button', { name: 'Back', exact: true }).click()
  await expect(back).toBeVisible()

  await page.getByRole('button', { name: 'Create a lobby' }).click()
  await page.getByLabel('Your name').fill('Aster')
  await page.getByLabel('Centre latitude').fill('0')
  await page.getByLabel('Centre longitude').fill('0')
  await page.getByRole('button', { name: 'Preview schedule and zones' }).click()
  await page.evaluate(() => window.server.fail('create_lobby_v1', 'FORBIDDEN'))
  await page.getByRole('button', { name: 'Create lobby' }).click()
  await back.click()
  await expect(page).toHaveURL(new RegExp(lobbyPath + '$'))
})

test('join, create and preview wait out retryAfterMs and say why', async ({ page }) => {
  await page.goto('/join')
  const limit = (name: string) => page.evaluate(command => {
    window.server.retryAfterMs = 2500
    window.server.fail(command, 'RATE_LIMITED')
  }, name)
  await limit('join_lobby_v1')
  await page.getByLabel('Your name').fill('Birch')
  await page.getByLabel('Join code').fill('ABCDEFGH')
  const join = page.getByRole('button', { name: 'Join lobby' })
  await join.click()
  await expect(page.getByRole('alert')).toContainText('Too many attempts. Try again in 3 seconds.')
  await expect(join).toBeDisabled()
  await expect(join).toBeEnabled()

  await page.goto('/')
  await page.getByRole('button', { name: 'Create a lobby' }).click()
  await page.getByLabel('Your name').fill('Aster')
  await page.getByLabel('Centre latitude').fill('0')
  await page.getByLabel('Centre longitude').fill('0')
  const preview = page.getByRole('button', { name: 'Preview schedule and zones' })
  await limit('preview_zones_v1')
  await preview.click()
  await page.getByLabel('Catch distance (m)').fill('20')
  await expect(preview).toBeDisabled()
  await expect(page.getByRole('alert').filter({ hasText: 'Too many attempts' })).toBeVisible()
  await expect(preview).toBeEnabled()
  await preview.click()

  await limit('create_lobby_v1')
  const create = page.getByRole('button', { name: 'Create lobby' })
  await create.click()
  await expect(page.getByRole('alert').filter({ hasText: 'Too many attempts' })).toBeVisible()
  await expect(create).toBeDisabled()
  await expect(create).toBeEnabled()
})

for (const [how, query] of [['Stop sharing', ''], ['leave', ''], ['cancel', '?as=leader'], ['unmount', '']] as const) {
  test(`the GPS watch really stops on ${how}`, async ({ page }) => {
    await manualGps(page)
    await page.goto(lobbyPath + query)
    await page.getByRole('button', { name: 'Enable location' }).click()
    expect(await watching(page)).toBe(1)
    if (how === 'Stop sharing') await page.getByRole('button', { name: 'Stop sharing' }).click()
    if (how === 'leave') {
      await page.getByRole('button', { name: 'Leave lobby' }).click()
      await page.getByRole('button', { name: 'Leave', exact: true }).click()
    }
    if (how === 'cancel') {
      await page.getByRole('button', { name: 'Cancel lobby' }).click()
      await page.getByRole('button', { name: 'Cancel the lobby' }).click()
    }
    if (how === 'unmount') {
      await page.evaluate(() => {
        history.pushState(null, '', '/')
        dispatchEvent(new PopStateEvent('popstate'))
      })
    }
    await expect.poll(() => watching(page)).toBe(0)
  })
}

test('the leader places mystery boxes, and the lobby explains them', async ({ page }, info) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'Create a lobby' }).click()
  await page.getByLabel('Your name').fill('Aster')
  await page.getByLabel('Centre latitude').fill('0')
  await page.getByLabel('Centre longitude').fill('0')
  await page.getByRole('button', { name: 'Place mystery boxes' }).click()
  await expect(page.getByText(/away from roads, water and private ground/)).toBeVisible()
  const sketch = page.getByRole('img', { name: /Sketch with/ })
  const size = (await sketch.boundingBox())!
  await sketch.click({ position: { x: size.width * 0.65, y: size.height * 0.5 } })
  await sketch.click({ position: { x: size.width * 0.95, y: size.height * 0.5 } })
  await expect(page.getByText(/Box 2 is too close to the edge/)).toBeVisible()
  await page.getByRole('button', { name: 'Undo box' }).click()
  await expect(page.getByRole('img', { name: 'Sketch with 1 mystery box' })).toBeVisible()
  await page.screenshot({ path: info.outputPath('boxes-editor.png'), fullPage: true })
  await page.getByRole('button', { name: 'Preview schedule and zones' }).click()
  await expect(page.getByText(/Yellow dots: mystery boxes/)).toBeVisible()
  await page.getByRole('button', { name: 'Show round 2 zone' }).click()
  await expect(page.getByText(/Yellow dots: mystery boxes/)).toBeHidden()
  await page.getByRole('button', { name: /^Create/ }).last().click()
  await expect(page.getByText(/1 mystery box$/)).toBeVisible()
  await expect(page.getByText(/taggers get Sonar, hiders get a Shield or Danger sense/)).toBeVisible()
  await page.screenshot({ path: info.outputPath('boxes-lobby.png'), fullPage: true })
})

test('the leader turns on snitching and taunts, and the lobby warns everyone', async ({ page }, info) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'Create a lobby' }).click()
  await page.getByLabel('Your name').fill('Aster')
  await page.getByLabel('Centre latitude').fill('0')
  await page.getByLabel('Centre longitude').fill('0')
  await expect(page.getByRole('checkbox', { name: 'Snitching' })).not.toBeChecked()
  await page.getByRole('checkbox', { name: 'Snitching' }).check()
  await page.getByRole('checkbox', { name: 'Taunts' }).check()
  await page.screenshot({ path: info.outputPath('mind-games-editor.png'), fullPage: true })
  await page.getByRole('button', { name: 'Preview schedule and zones' }).click()
  await page.getByRole('button', { name: /^Create/ }).last().click()
  await expect(page.getByText(/a random teammate’s name, direction and rough distance/)).toBeVisible()
  await expect(page.getByText(/Every tagger then sees their name, direction and rough distance/)).toBeVisible()
  await page.screenshot({ path: info.outputPath('mind-games-lobby.png'), fullPage: true })
  await page.getByRole('button', { name: 'Edit settings' }).click()
  await expect(page.getByRole('checkbox', { name: 'Taunts' })).toBeChecked()
})
