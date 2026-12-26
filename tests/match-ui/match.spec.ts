import { expect, test } from '@playwright/test'
import type { Locator, Page, TestInfo } from '@playwright/test'
import { snapshots } from '../fixtures/snapshots'

const counts = (page: Page) => page.evaluate(() => ({ ...window.harness.counts }))
const cues = (page: Page) => page.evaluate(() => [...window.harness.cues])
const pocket = (page: Page) => page.getByRole('dialog', { name: 'Pocket Mode' })
const enterButton = (page: Page) => page.getByRole('button', { name: 'Pocket Mode', exact: true })
const holdButton = (page: Page) => page.getByRole('button', { name: /^Return to map/ })

async function open(page: Page, query: Record<string, string> = {}) {
  await page.goto('/?' + new URLSearchParams(query))
  await expect(page.getByRole('heading', { level: 1 }).first()).not.toHaveText('Connecting')
}

async function enter(page: Page) {
  await expect(page.getByText('GPS ready.')).toBeVisible()
  await enterButton(page).click()
  await expect(pocket(page)).toBeVisible()
}

async function press(page: Page, target: Locator, ms: number) {
  const box = (await target.boundingBox())!
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down()
  await page.waitForTimeout(ms)
  await page.mouse.up()
}

const shot = (page: Page, info: TestInfo, name: string) =>
  page.screenshot({ path: info.outputPath(name + '.png'), fullPage: true })

test('shows the sealed round with timer, edge distance, zones and one watch and loop', async ({ page }, info) => {
  await open(page)
  await expect(page.getByRole('heading', { name: 'Round 1 of 5' })).toBeVisible()
  await expect(page.getByRole('timer')).toHaveText(/03:(20|1\d)/)
  await expect(page.getByText('GPS ready.')).toBeVisible()
  await expect(page.getByText('100 m inside', { exact: true })).toBeVisible()
  await expect(page.getByRole('listitem').filter({ hasText: 'Current zone: 200 m radius' })).toBeVisible()
  await expect(page.getByRole('listitem').filter({ hasText: 'Next zone: 170 m radius' })).toBeVisible()
  await expect(page.getByText(/Background map unavailable/)).toBeVisible()
  await expect(page.locator('#root')).not.toContainText(/tagger|hider|caught|eliminat|spectat/i)
  // StrictMode mounted the screen twice.
  expect(await counts(page)).toMatchObject({ watches: 1, watchesStarted: 1 })
  const before = (await counts(page)).syncs
  await page.waitForTimeout(6_500)
  const added = (await counts(page)).syncs - before
  expect(added).toBeGreaterThanOrEqual(2)
  expect(added).toBeLessThanOrEqual(3)
  await shot(page, info, 'sealed')
})

test('keeps sealed screens and cues identical for two players with the same GPS', async ({ browser }) => {
  async function record(selfSeatId: string) {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } })
    const page = await context.newPage()
    await open(page, { patch: JSON.stringify({ selfSeatId }) })
    await expect(page.getByText('GPS ready.')).toBeVisible()
    await page.getByRole('button', { name: /^Sound/ }).click()
    await page.getByRole('button', { name: /^Vibration/ }).click()
    await page.evaluate(() => { window.harness.gps.meters = 230; window.harness.emit() })
    await expect(page.getByText('30 m outside', { exact: true })).toBeVisible()
    const dom = async () => (await page.locator('#root').innerHTML())
      .replace(/<span class="match__tag">You<\/span>/g, '').replace(/\d\d:\d\d/g, 'mm:ss')
    const map = await dom()
    await enterButton(page).click()
    await expect(page.getByText('Keeping screen awake.')).toBeVisible()
    const result = { map, pocket: await dom(), cues: await cues(page) }
    await context.close()
    return result
  }
  const first = await record(snapshots.sealed.roster[1]!.seatId)
  const second = await record(snapshots.sealed.roster[2]!.seatId)
  expect(first.cues).toContain('vibrate:200,100,200')
  expect(second).toEqual(first)
})

test('renders the same sealed screens when role, outcome and eligibility fields leak in', async ({ browser }) => {
  async function record(query: Record<string, string>) {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } })
    const page = await context.newPage()
    const screens: Record<string, string> = {}
    const save = async (name: string) => {
      screens[name] = (await page.locator('#root').innerHTML()).replace(/\d\d:\d\d/g, 'mm:ss')
    }
    await open(page, { phase: 'dispersal', remaining: '25', ...query })
    await expect(page.getByText('GPS ready.')).toBeVisible()
    await save('dispersal')
    await page.evaluate(() => window.harness.set('sealed'))
    await expect(page.getByRole('heading', { name: 'Round 1 of 5' })).toBeVisible()
    await save('map')
    await page.getByRole('button', { name: /^Vibration/ }).click()
    await enterButton(page).click()
    await expect(page.getByText('Keeping screen awake.')).toBeVisible()
    await save('pocket')
    // The next reply must not end sharing or Pocket Mode either.
    const { syncs } = await counts(page)
    await expect.poll(async () => (await counts(page)).syncs).toBeGreaterThan(syncs)
    await expect(pocket(page).getByText('GPS ready.')).toBeVisible()
    await save('pocket later')
    await page.evaluate(() => { window.harness.visibility('hidden'); window.harness.advance(45_000) })
    await page.evaluate(() => window.harness.visibility('visible'))
    await expect(pocket(page).getByText(/GPS was not shared/)).toBeVisible()
    await expect(pocket(page).getByText('GPS ready.')).toBeVisible()
    await expect(page.getByText('Keeping screen awake.')).toBeVisible()
    await save('after a hidden spell')
    const { watches, locks } = await counts(page)
    const result = { screens, watches, locks, cues: await cues(page) }
    await context.close()
    return result
  }
  const clean = await record({})
  expect(Object.values(clean.screens).join()).not.toMatch(/tagger|hider|caught|You are out/i)
  expect(await record({ leak: '1' })).toEqual(clean)
})

test('keeps Stop sharing in reach in Pocket Mode on a short landscape screen', async ({ page }, info) => {
  await page.setViewportSize({ width: 568, height: 320 })
  await open(page)
  await page.evaluate(() => { window.harness.gps.meters = 230; window.harness.visibility('hidden')
    window.harness.advance(45_000) })
  await page.evaluate(() => window.harness.visibility('visible'))
  await enter(page)
  const stop = pocket(page).getByRole('button', { name: 'Stop sharing' })
  await expect(stop).toBeInViewport({ ratio: 1 })
  await page.screenshot({ path: info.outputPath('landscape-top.png') })
  const end = await pocket(page).evaluate(node => {
    node.scrollTop = node.scrollHeight
    return node.scrollTop
  })
  expect(end).toBeGreaterThan(0)
  await expect(holdButton(page)).toBeInViewport({ ratio: 1 })
  await expect(stop).toBeInViewport({ ratio: 1 })
  await page.screenshot({ path: info.outputPath('landscape-end.png') })
  const body = (await pocket(page).locator('.pocket__body').boundingBox())!
  expect(body.x + body.width).toBeLessThanOrEqual((await stop.boundingBox())!.x)
  await stop.tap()
  await expect(pocket(page)).toHaveCount(0)
  await expect(page.getByText('Location sharing is off.')).toBeVisible()
  expect(await counts(page)).toMatchObject({ watches: 0, stops: 1 })
})

test('counts down to Syncing and announces phases but not seconds', async ({ page }) => {
  await open(page, { phase: 'dispersal', remaining: '2' })
  const announcer = page.locator('[aria-live="polite"][aria-atomic="true"]')
  await expect(announcer).toHaveText('Spread out. Round one starts soon.')
  await expect(page.getByRole('heading', { name: 'Spread out' })).toBeVisible()
  await expect(page.getByRole('timer')).toHaveText('Syncing')
  await expect(page.getByRole('timer')).toHaveAttribute('aria-live', 'off')
  await page.evaluate(() => window.harness.set('sealed', {}, 300))
  await expect(page.getByRole('timer')).toHaveText(/0[45]:\d\d/)
  await expect(announcer).toHaveText('Round 1 of 5 started.')
  await page.waitForTimeout(1_500)
  await expect(announcer).toHaveText('Round 1 of 5 started.')
})

test('enters Pocket Mode, ignores taps and early release, and exits on a full hold', async ({ page }, info) => {
  await open(page, { map: '1' })
  await page.route('https://api.maptiler.com/**', route => route.request().url().includes('style.json')
    ? route.fulfill({ headers: { 'Access-Control-Allow-Origin': '*' }, json: { version: 8, sources: {},
      layers: [{ id: 'park', type: 'background', paint: { 'background-color': '#2a4d41' } }] } })
    : route.abort())
  await page.reload()
  await expect(page.locator('canvas.maplibregl-canvas')).toBeVisible()
  await expect(page.getByText('Keep your phone unlocked and this tab open. Locking')).toBeVisible()
  await page.waitForTimeout(1_500)
  await page.screenshot({ path: info.outputPath('sealed-map.png') })
  await enter(page)
  await expect(page.getByText('Keeping screen awake.')).toBeVisible()
  await expect(page.locator('canvas.maplibregl-canvas')).toHaveCount(0)
  await page.screenshot({ path: info.outputPath('pocket.png') })
  expect(await page.evaluate(() => document.documentElement.style.overflow)).toBe('hidden')

  for (const [x, y] of [[40, 200], [195, 420], [350, 600], [20, 830]] as const) {
    await page.touchscreen.tap(x, y)
  }
  await holdButton(page).tap()
  await holdButton(page).click()
  await press(page, holdButton(page), 900)
  await expect(pocket(page)).toBeVisible()
  await page.waitForTimeout(900)
  await expect(pocket(page)).toBeVisible()

  for (const interrupt of ['pointercancel', 'blur', 'hidden']) {
    const box = (await holdButton(page).boundingBox())!
    await page.mouse.move(box.x + 30, box.y + 30)
    await page.mouse.down()
    await expect(page.getByText('Keep holding…')).toBeVisible()
    if (interrupt === 'pointercancel') {
      await holdButton(page).dispatchEvent('pointercancel', { pointerId: 1 })
    } else if (interrupt === 'blur') {
      await page.evaluate(() => window.dispatchEvent(new Event('blur')))
    } else {
      await page.evaluate(() => window.harness.visibility('hidden'))
    }
    await expect(page.getByText('Hold for 1.5 seconds')).toBeVisible()
    await page.waitForTimeout(1_700)
    await page.mouse.up()
    await expect(pocket(page)).toBeVisible()
    if (interrupt === 'hidden') await page.evaluate(() => window.harness.visibility('visible'))
  }

  await press(page, holdButton(page), 1_800)
  await expect(pocket(page)).toHaveCount(0)
  await expect(page.locator('canvas.maplibregl-canvas')).toBeVisible()
  await expect(enterButton(page)).toBeFocused()
  expect(await page.evaluate(() => document.documentElement.style.overflow)).toBe('')
  expect(await counts(page)).toMatchObject({ locks: 0, watches: 1 })
})

test('offers keyboard and screen-reader exits', async ({ page }) => {
  await open(page)
  await enter(page)
  await expect(page.getByRole('heading', { name: 'Pocket Mode' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(pocket(page)).toHaveCount(0)

  await enterButton(page).press('Enter')
  const alternative = page.getByRole('button', { name: 'Exit Pocket Mode without holding' })
  await alternative.focus()
  await expect(alternative).toBeInViewport()
  await alternative.press('Enter')
  await expect(pocket(page)).toHaveCount(0)

  await enterButton(page).press('Enter')
  await holdButton(page).focus()
  await page.keyboard.down('Enter')
  await page.waitForTimeout(1_800)
  await page.keyboard.up('Enter')
  await expect(pocket(page)).toHaveCount(0)
})

test('stops sharing from Pocket Mode in one tap and stays stopped after reload', async ({ page }) => {
  await open(page)
  await enter(page)
  await expect(page.getByText('Keeping screen awake.')).toBeVisible()
  await pocket(page).getByRole('button', { name: 'Stop sharing' }).tap()
  await expect(pocket(page)).toHaveCount(0)
  await expect(page.getByText('Location sharing is off.')).toBeVisible()
  expect(await counts(page)).toMatchObject({ watches: 0, locks: 0, stops: 1 })
  await expect(enterButton(page)).toHaveCount(0)
  await page.reload()
  await expect(page.getByRole('button', { name: 'Share location again' })).toBeVisible()
  expect(await counts(page)).toMatchObject({ watchesStarted: 0 })
  await page.getByRole('button', { name: 'Share location again' }).click()
  await expect(page.getByText('GPS ready.')).toBeVisible()
})

test('keeps the Stop sharing choice in a new tab and tells a tab that is already open', async ({ page, context }) => {
  const other = await context.newPage()
  for (const tab of [page, other]) {
    await open(tab)
    await expect(tab.getByText('GPS ready.')).toBeVisible()
  }
  await page.getByRole('button', { name: 'Stop sharing' }).click()
  await expect(other.getByRole('button', { name: 'Share location again' })).toBeVisible()
  expect(await counts(other)).toMatchObject({ watches: 0 })
  await page.close()

  const reopened = await context.newPage()
  await open(reopened)
  await expect(reopened.getByRole('button', { name: 'Share location again' })).toBeVisible()
  expect(await counts(reopened)).toMatchObject({ watchesStarted: 0 })
  await reopened.getByRole('button', { name: 'Share location again' }).click()
  await expect(reopened.getByText('GPS ready.')).toBeVisible()
  await expect(other.getByRole('button', { name: 'Enable location' })).toBeVisible()
  expect(await counts(other)).toMatchObject({ watches: 0 })
})

const endings: [string, (page: Page) => Promise<unknown>][] = [
  ['Stop sharing', page => page.getByRole('button', { name: 'Stop sharing' }).click()],
  ['visible elimination', page => page.evaluate(() => window.harness.set('active', { eligible: false }))],
  ['cancellation', page => page.evaluate(() => window.harness.set('cancelled'))],
  ['finish', page => page.evaluate(() => window.harness.set('finished'))],
  ['unmount', page => page.evaluate(() => window.harness.unmount())],
]
for (const [name, end] of endings) {
  test(`clears the GPS watch on ${name} and never restarts it`, async ({ page }) => {
    await open(page)
    await expect(page.getByText('GPS ready.')).toBeVisible()
    // Exactly one live watchPosition, with no clearWatch outstanding.
    expect(await counts(page)).toMatchObject({ watchesStarted: 1, watchesCleared: 0, watches: 1 })
    await end(page)
    await expect.poll(() => counts(page)).toMatchObject({ watchesStarted: 1, watchesCleared: 1, watches: 0 })
    // Longer than a heartbeat and the provider's refresh timer.
    await page.waitForTimeout(4_000)
    expect(await counts(page)).toMatchObject({ watchesStarted: 1, watchesCleared: 1, watches: 0 })
  })
}

test('handles denied, unsupported and revoked wake locks', async ({ page }) => {
  await open(page, { lock: 'deny' })
  await enter(page)
  await expect(page.getByText(/did not allow a screen wake lock. Your screen may sleep/)).toBeVisible()
  await expect(page.getByText('Keeping screen awake.')).toHaveCount(0)
  await page.evaluate(() => window.harness.lockMode('grant'))
  await page.getByRole('button', { name: 'Retry wake lock' }).click()
  await expect(page.getByText('Keeping screen awake.')).toBeVisible()
  await page.evaluate(() => window.harness.revokeLock())
  await expect(page.getByText(/wake lock was released/)).toBeVisible()
  await expect(page.getByText('Keeping screen awake.')).toHaveCount(0)

  await open(page, { lock: 'unsupported' })
  await enter(page)
  await expect(page.getByText(/cannot keep the screen awake/)).toBeVisible()
})

test('explains the wait instead of offering a wake-lock retry that cannot work yet', async ({ page }) => {
  await open(page)
  await enter(page)
  await expect(page.getByText('Keeping screen awake.')).toBeVisible()
  await page.evaluate(() => { window.harness.offline(true); window.harness.visibility('hidden') })
  await page.evaluate(() => window.harness.visibility('visible'))
  await expect(page.getByText(/wake lock was released.*as soon as the game reconnects/)).toBeVisible()
  await expect(page.getByRole('button', { name: 'Retry wake lock' })).toHaveCount(0)
  await page.evaluate(() => { window.harness.lockMode('deny'); window.harness.offline(false) })
  await expect(page.getByRole('button', { name: 'Retry wake lock' })).toBeVisible()
})

test('moves focus to the status card or heading when the focused control disappears', async ({ page }) => {
  const stopped = page.locator('.match__card').filter({ hasText: 'Share location again' })
  await open(page, { permission: 'prompt' })
  await page.getByRole('button', { name: 'Enable location' }).click()
  await expect(page.getByRole('heading', { level: 1 })).toBeFocused()
  await expect(page.getByText('GPS ready.')).toBeVisible()

  await page.getByRole('button', { name: 'Stop sharing' }).press('Enter')
  await expect(stopped).toBeFocused()
  await page.getByRole('button', { name: 'Share location again' }).press('Enter')
  await expect(page.getByRole('heading', { level: 1 })).toBeFocused()

  await enter(page)
  await pocket(page).getByRole('button', { name: 'Stop sharing' }).tap()
  await expect(stopped).toBeFocused()
  await page.getByRole('button', { name: 'Share location again' }).click()

  await page.evaluate(() => window.harness.set('active'))
  await enter(page)
  await page.evaluate(() => window.harness.set('active', { eligible: false }))
  await expect(page.locator('.match__card').filter({ hasText: 'You are out' })).toBeFocused()
})

test('leaves focus alone while the first screen settles', async ({ page }) => {
  await open(page, { permission: 'prompt' })
  await expect(page.getByRole('button', { name: 'Enable location' })).toBeVisible()
  await expect(page.locator('body')).toBeFocused()
})

test('releases a wake lock that resolves after exit', async ({ page }) => {
  await open(page, { lock: 'hold' })
  await enter(page)
  await expect(page.getByText(/Requesting a screen wake lock/)).toBeVisible()
  await page.keyboard.press('Escape')
  await page.evaluate(() => window.harness.settleLock())
  await expect.poll(() => counts(page)).toMatchObject({ lockRequests: 1, locks: 0 })
})

test('recovers from a hidden tab without a second watch, loop or lock', async ({ page }) => {
  await open(page)
  await enter(page)
  await expect(page.getByText('Keeping screen awake.')).toBeVisible()
  await page.evaluate(() => window.harness.visibility('hidden'))
  await expect(pocket(page).getByRole('timer')).toHaveText('Syncing')
  expect(await counts(page)).toMatchObject({ watches: 0, locks: 0 })
  await page.evaluate(() => window.harness.visibility('visible'))
  await expect(page.getByText('Keeping screen awake.')).toBeVisible()
  await expect(pocket(page).getByText('GPS ready.')).toBeVisible()
  await expect(pocket(page).getByRole('timer')).toHaveText(/\d\d:\d\d/)
  expect(await counts(page)).toMatchObject({ watches: 1, locks: 1, lockRequests: 2 })
})

test('tells a returning player that a long hidden spell cost GPS coverage', async ({ page }) => {
  await open(page)
  await expect(page.getByText('GPS ready.')).toBeVisible()
  await page.evaluate(() => { window.harness.visibility('hidden'); window.harness.advance(45_000) })
  await page.evaluate(() => window.harness.visibility('visible'))
  const notice = page.getByText(/GPS was not shared for about 45 seconds.*estimate/)
  await expect(notice).toBeVisible()
  await page.evaluate(() => window.harness.set('intermission', {}, 25))
  await expect(page.getByRole('heading', { name: 'Taggers revealed' })).toBeVisible()
  await expect(notice).toBeVisible()
  await enter(page)
  await expect(pocket(page).getByText(/GPS was not shared for about 45 seconds/)).toBeVisible()
})

test('reports weak, stale and denied GPS and a lost connection', async ({ page }) => {
  await open(page)
  await expect(page.getByText('GPS ready.')).toBeVisible()
  await page.evaluate(() => { window.harness.gps.accuracy = 40; window.harness.emit() })
  await expect(page.getByText(/GPS accuracy is low/)).toBeVisible()
  await page.evaluate(() => { window.harness.gps.silent = true })
  await expect(page.getByText(/GPS timed out|out of date/)).toBeVisible({ timeout: 20_000 })
  await expect(page.getByText('Distance to the edge needs a GPS reading.')).toBeVisible()
  await page.evaluate(() => window.harness.offline(true))
  await expect(page.getByText('Can’t reach the game server. Reconnecting…')).toBeVisible()
  await page.evaluate(() => window.harness.offline(false))
  await page.getByRole('button', { name: 'Retry now' }).click()
  await expect(page.getByText('Can’t reach the game server. Reconnecting…')).toHaveCount(0)

  await open(page)
  await page.evaluate(() => window.harness.visibility('hidden'))
  await page.evaluate(() => { window.harness.gps.denied = true; window.harness.visibility('visible') })
  await expect(page.getByText(/Location permission was denied/)).toBeVisible()
  await expect(page.getByRole('button', { name: 'Retry location' })).toBeVisible()
})

test('asks for consent before the first location request', async ({ page }) => {
  await open(page, { permission: 'prompt' })
  await expect(page.getByRole('button', { name: 'Enable location' })).toBeVisible()
  expect(await counts(page)).toMatchObject({ watchesStarted: 0 })
  await page.getByRole('button', { name: 'Enable location' }).click()
  await expect(page.getByText('GPS ready.')).toBeVisible()
})

test('reveals roles together and turns an eliminated player into a spectator', async ({ page }, info) => {
  await open(page, { phase: 'intermission', remaining: '25' })
  await expect(page.getByRole('heading', { name: 'Taggers revealed' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'You are a hider' })).toBeVisible()
  await expect(page.getByText('New zone: 170 m radius')).toBeVisible()
  await expect(page.getByRole('listitem').filter({ hasText: 'Cedar' })).toContainText('Hider · Caught')
  await shot(page, info, 'reveal')
  await page.evaluate(() => window.harness.set('active'))
  await expect(page.getByRole('heading', { name: 'Round 2 of 5' })).toBeVisible()
  await enter(page)
  const eligible = { eligible: false, roster: snapshots.active.roster.map(member =>
    member.name === 'Birch' ? { ...member, outcome: 'disqualified' } : member) }
  await page.evaluate(patch => window.harness.set('active', patch), eligible)
  await expect(page.locator('main').getByText(/You are out: left the zone/)).toBeVisible()
  await expect(page.locator('[aria-live="polite"][aria-atomic="true"]')).toHaveText(/^You are out: left the zone/)
  await expect(pocket(page)).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Stop sharing' })).toHaveCount(0)
  await expect(enterButton(page)).toHaveCount(0)
  await expect.poll(() => counts(page)).toMatchObject({ watches: 0, locks: 0 })
  await shot(page, info, 'spectator')
})

test('shows the reveal once to a player who missed the first break', async ({ page }) => {
  await open(page)
  await expect(page.getByText('GPS ready.')).toBeVisible()
  await page.evaluate(() => window.harness.visibility('hidden'))
  await page.evaluate(() => { window.harness.set('active'); window.harness.visibility('visible') })
  await expect(page.getByRole('heading', { name: 'Round 2 of 5' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'You are a hider' })).toBeVisible()
  await expect(page.getByText('Tagger: Aster')).toBeVisible()
  await page.reload()
  await page.evaluate(() => window.harness.set('active'))
  await expect(page.getByRole('heading', { name: 'Round 2 of 5' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'You are a hider' })).toHaveCount(0)
})

test('shows one-round, incomplete and cancelled endings', async ({ page }, info) => {
  const oneRound = { phase: 'sealed', patch: JSON.stringify({
    settings: { ...snapshots.sealed.settings, roundSeconds: [120], breakSeconds: [] }, nextZone: null,
  }) }
  await open(page, oneRound)
  await expect(page.getByRole('heading', { name: 'Round 1 of 1' })).toBeVisible()
  await expect(page.getByText('Final round: no next zone')).toBeVisible()
  await page.evaluate(() => window.harness.set('finished'))
  await expect(page.getByRole('heading', { name: 'Hiders win' })).toBeFocused()
  await expect(page.getByText('Your result: Survived')).toBeVisible()
  expect(await counts(page)).toMatchObject({ watches: 0, locks: 0 })
  await shot(page, info, 'finished')

  const roster = snapshots.finished.roster.map(member =>
    member.name === 'Birch' ? { ...member, outcome: 'unverified' } : member)
  await open(page, { phase: 'finished', patch: JSON.stringify({
    roster, result: { winner: 'incomplete', reason: 'HIDER_COVERAGE' },
  }) })
  await expect(page.getByRole('heading', { name: 'No winner: result incomplete' })).toBeVisible()
  await expect(page.getByText('Your result: Unverified (GPS gap)')).toBeVisible()

  await open(page)
  await expect(page.getByText('GPS ready.')).toBeVisible()
  await page.evaluate(() => window.harness.set('cancelled'))
  await expect(page.getByRole('heading', { name: 'Match cancelled' })).toBeVisible()
  await expect(page.locator('#root')).not.toContainText(/tagger|hider/i)
  expect(await counts(page)).toMatchObject({ watches: 0, locks: 0 })
  await shot(page, info, 'cancelled')
  await page.getByRole('button', { name: 'Back to home' }).click()
  await expect(page.locator('body')).toHaveAttribute('data-home', 'yes')
})

test('renders long and markup-like names as wrapped plain text', async ({ page }, info) => {
  const names = ['W'.repeat(24), '<img src=x onerror=1>', '👩‍👩‍👧‍👦'.repeat(24)]
  const roster = snapshots.intermission.roster.map((member, i) => ({ ...member, name: names[i] }))
  await open(page, { phase: 'intermission', patch: JSON.stringify({ roster }) })
  await expect(page.getByRole('listitem').filter({ hasText: names[1]! })).toBeVisible()
  await expect(page.locator('#root img[onerror]')).toHaveCount(0)
  await page.setViewportSize({ width: 320, height: 700 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320)
  await shot(page, info, 'long-names')
})

test('plays opted-in cues with a confirmation pulse, and says when vibration is missing', async ({ page }) => {
  await open(page)
  await expect(page.getByText('GPS ready.')).toBeVisible()
  await page.evaluate(() => { window.harness.gps.meters = 230; window.harness.emit() })
  await expect(page.getByText('30 m outside', { exact: true })).toBeVisible()
  expect(await cues(page)).toEqual([])
  await page.getByRole('button', { name: /^Vibration/ }).click()
  await expect.poll(() => cues(page)).toEqual(['vibrate:100', 'vibrate:200,100,200'])
  await page.waitForTimeout(3_000)
  expect(await cues(page)).toHaveLength(2)
  await page.getByRole('button', { name: /^Sound/ }).click()
  await expect(page.getByRole('button', { name: 'Sound: on' })).toBeVisible()

  await open(page, { vibration: '0' })
  await expect(page.getByRole('button', { name: /^Vibration/ })).toBeDisabled()
  await expect(page.getByText('This browser does not support vibration.')).toBeVisible()
})

test('shows an unavailable game and stops sharing', async ({ page }) => {
  await open(page)
  await expect(page.getByText('GPS ready.')).toBeVisible()
  await page.evaluate(() => window.harness.error('NOT_MEMBER'))
  await expect(page.getByRole('heading', { name: 'This game is no longer available' })).toBeVisible()
  expect(await counts(page)).toMatchObject({ watches: 0 })
  await expect(page.getByRole('button', { name: 'Check for results again' })).toHaveCount(0)
})

test('checks for results again after the connection drops during the lookup', async ({ page }) => {
  await open(page)
  await expect(page.getByText('GPS ready.')).toBeVisible()
  await page.evaluate(() => { window.harness.error('NOT_MEMBER'); window.harness.resultsOffline(true) })
  await expect(page.getByRole('heading', { name: 'This game is no longer available' })).toBeFocused()
  const retry = page.getByRole('button', { name: 'Check for results again' })
  await retry.click()
  await expect(retry).toBeVisible()
  await page.evaluate(() => {
    window.harness.set('finished')
    window.harness.resultsOffline(false)
    window.harness.error(null)
  })
  await retry.click()
  await expect(page.getByRole('heading', { name: 'Hiders win' })).toBeFocused()
})

test('lays out on a desktop width', async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await open(page, { phase: 'intermission' })
  await expect(page.getByText('GPS ready.')).toBeVisible()
  await shot(page, info, 'desktop-reveal')
  await enter(page)
  await page.screenshot({ path: info.outputPath('desktop-pocket.png') })
})

const boxed = (settings: object) => JSON.stringify({ settings: { ...settings, mysteryBoxes: [{ lat: 0.0014, lng: 0 }] } })

test('a mystery box: find it, hold it, and the shield it held', async ({ page }, info) => {
  await open(page, { patch: boxed(snapshots.sealed.settings), boxes: '{"own":{"state":"none"}}' })
  const card = page.getByRole('region', { name: 'Mystery box' })
  await expect(card).toContainText('The nearest is 56 m away')
  await expect(page.getByText('Yellow dot: mystery box')).toBeVisible()
  await page.getByRole('button', { name: /^Vibration/ }).click()
  await shot(page, info, 'box-sealed')
  await page.evaluate(() => { window.harness.boxes({ own: { state: 'held' } }) })
  await expect(card).toContainText('You have a mystery box')
  await expect(page.getByText('You collected a mystery box. It opens at the reveal.')).toBeAttached()
  await expect(page.getByText('Yellow dot: mystery box')).toBeHidden()
  expect(await cues(page)).toContain('vibrate:100,100,100')
  await expect(page.locator('#root')).not.toContainText(/shield|sonar|danger sense|hider/i)

  await page.evaluate(settings => {
    window.harness.boxes({ own: { state: 'open', power: 'shield', usedOn: null, safeUntil: null } })
    window.harness.set('active', JSON.parse(settings) as object)
  }, boxed(snapshots.active.settings))
  await expect(card).toContainText('It blocks the first catch by itself')
  await enter(page)
  await page.evaluate(({ usedOn, deadline }) => {
    // The harness clock starts 200 seconds before the deadline.
    const safeUntil = new Date(Date.parse(deadline) - 170_000).toISOString()
    window.harness.boxes({ own: { state: 'open', power: 'shield', usedOn, safeUntil } })
  }, { usedOn: snapshots.active.leaderSeatId, deadline: snapshots.active.deadline })
  const pocketCard = pocket(page).getByRole('region', { name: 'Mystery box' })
  await expect(pocketCard).toContainText(/Get away from Aster\. You cannot be caught for \d+ seconds/)
  expect(await cues(page)).toContain('vibrate:500,100,200')
  await shot(page, info, 'box-shield-pocket')
})

test('danger sense and sonar speak up in Pocket Mode', async ({ page }, info) => {
  await open(page, { phase: 'active', patch: boxed(snapshots.active.settings),
    boxes: '{"own":{"state":"open","power":"danger","near":false}}' })
  await page.getByRole('button', { name: /^Vibration/ }).click()
  await enter(page)
  const card = pocket(page).getByRole('region', { name: 'Mystery box' })
  await expect(card).toContainText('Quiet right now')
  await page.evaluate(() => {
    window.harness.boxes({ own: { state: 'open', power: 'danger', near: false } }, 'weak')
  })
  await expect(card).toContainText('It needs a good GPS reading')
  await page.evaluate(() => { window.harness.offline(true) })
  await expect(card).toContainText('Not working without a connection')
  await page.evaluate(() => { window.harness.offline(false) })
  await page.evaluate(() => { window.harness.boxes({ own: { state: 'open', power: 'danger', near: true } }) })
  await expect(card).toContainText('A tagger is near')
  expect(await cues(page)).toContain('vibrate:300,100,300,100,300')
  await shot(page, info, 'box-danger-pocket')
  await page.evaluate(() => { window.harness.boxes({ own: { state: 'open', power: 'sonar', pulse: 40, withinM: 50 } }) })
  await expect(card).toContainText('The nearest hider is within 50 m')
  await page.evaluate(() => { window.harness.boxes({ own: { state: 'open', power: 'sonar', pulse: 41, withinM: null } }) })
  await expect(card).toContainText('No hider found within 200 m')
  expect(await cues(page)).toContain('vibrate:80,80,80,80,80,80,80')
})

test('marks mystery boxes on the map until one is held', async ({ page }, info) => {
  await page.route('https://api.maptiler.com/**', route => route.request().url().includes('style.json')
    ? route.fulfill({ headers: { 'Access-Control-Allow-Origin': '*' }, json: { version: 8, sources: {},
      layers: [{ id: 'park', type: 'background', paint: { 'background-color': '#2a4d41' } }] } })
    : route.abort())
  await open(page, { map: '1', patch: boxed(snapshots.sealed.settings), boxes: '{"own":{"state":"none"}}' })
  const canvas = page.locator('canvas.maplibregl-canvas')
  await expect(canvas).toBeVisible()
  /** Pixels in the colour of a box marker. */
  const yellow = async () => {
    const png = (await canvas.screenshot()).toString('base64')
    return page.evaluate(async data => {
      const image = await createImageBitmap(await (await fetch('data:image/png;base64,' + data)).blob())
      const context = new OffscreenCanvas(image.width, image.height).getContext('2d')!
      context.drawImage(image, 0, 0)
      const { data: pixels } = context.getImageData(0, 0, image.width, image.height)
      let count = 0
      for (let i = 0; i < pixels.length; i += 4) {
        if (Math.abs(pixels[i]! - 255) + Math.abs(pixels[i + 1]! - 212) + Math.abs(pixels[i + 2]! - 92) < 12) count++
      }
      return count
    }, png)
  }
  // A dot with a radius of 9 pixels covers about 254.
  await expect.poll(yellow, { timeout: 20_000 }).toBeGreaterThan(150)
  await canvas.screenshot({ path: info.outputPath('box-map.png') })
  await page.evaluate(() => { window.harness.boxes({ own: { state: 'held' } }) })
  await expect.poll(yellow).toBe(0)
})

const mindGames = JSON.stringify({ settings: { ...snapshots.active.settings, snitch: true, taunt: true } })
/** The harness clock starts 200 seconds before the deadline. */
const inSeconds = (seconds: number) => new Date(Date.parse(snapshots.active.deadline) - (200 - seconds) * 1000).toISOString()
const [aster, , cedar] = snapshots.active.roster.map(member => member.seatId) as [string, string, string]
const offer = { offer: { seatId: aster, until: inSeconds(40) } }
const headStart = { safe: { seatId: aster, until: inSeconds(60) } }
const setMoves = (page: Page, next: object, answer?: unknown) => page.evaluate(([a, b]) => {
  window.harness.moves(a as never, b as never)
}, [next, answer] as const)
const plays = (page: Page) => page.evaluate(() => [...window.harness.plays])

test('a caught hider can snitch on the map view, also after scrolling down', async ({ page }, info) => {
  await open(page, { phase: 'active', patch: mindGames, moves: '{}' })
  await page.getByRole('button', { name: /^Vibration/ }).click()
  await setMoves(page, offer, 'PHASE_CHANGED')
  const card = page.getByRole('region', { name: 'You are caught' })
  await expect(card).toContainText(/Aster caught you\s*\d+ seconds to choose/)
  await expect(page.getByText('Aster caught you. Snitch on a teammate, or accept the catch.')).toBeAttached()
  await expect.poll(() => cues(page)).toContain('vibrate:150,80,150,80,150,80,150,80,150')
  await shot(page, info, 'offer-map')
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight))
  const snitch = card.getByRole('button', { name: 'Snitch on a teammate' })
  await expect(snitch).toBeInViewport({ ratio: 1 })
  await page.screenshot({ path: info.outputPath('offer-scrolled.png') })
  await snitch.click()
  await expect(card).toContainText('Too late to choose.')
  await setMoves(page, offer, headStart)
  await snitch.click()
  await expect(card).toBeHidden()
  await expect(page.getByRole('region', { name: 'Mind games' })).toContainText(/Get away from Aster\. You cannot be caught for \d+ seconds/)
  expect(await plays(page)).toEqual(['snitch', 'snitch'])
})

test('in Pocket Mode both answers take a steady press', async ({ page }, info) => {
  await open(page, { phase: 'active', patch: mindGames, moves: '{}' })
  await enter(page)
  await setMoves(page, offer, headStart)
  const card = pocket(page).getByRole('region', { name: 'You are caught' })
  const snitch = card.getByRole('button', { name: /^Snitch on a teammate/ })
  await expect(snitch).toBeInViewport({ ratio: 1 })
  await expect(card.getByRole('button', { name: /^Accept the catch/ })).toBeInViewport({ ratio: 1 })
  await shot(page, info, 'offer-pocket')
  await press(page, snitch, 200)
  await page.waitForTimeout(700)
  expect(await plays(page)).toEqual([])
  await press(page, snitch, 1_000)
  await expect(card).toBeHidden()
  expect(await plays(page)).toEqual(['snitch'])
  await expect(pocket(page).getByRole('region', { name: 'Mind games' })).toContainText('You cannot be caught')
  await setMoves(page, { snitchedOn: { until: inSeconds(100) } })
  await expect(pocket(page)).toContainText('Someone snitched on you')
  await expect(pocket(page)).not.toContainText(/Cedar|Aster/)
})

for (const viewport of [{ width: 568, height: 320 }, { width: 320, height: 568 }]) {
  test(`an offer leaves Stop sharing within reach at ${viewport.width}x${viewport.height}`, async ({ page }, info) => {
    await page.setViewportSize(viewport)
    await open(page, { phase: 'active', patch: mindGames, moves: '{}' })
    const reachable = (target: Locator) => target.evaluate(node => {
      const box = node.getBoundingClientRect()
      return node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
    })
    const snitch = page.getByRole('button', { name: /^Snitch on a teammate/ })
    await enter(page)
    // Scrolled down when the offer arrives, and scrolled down again with it.
    const bottom = () => pocket(page).evaluate(node => { node.scrollTo(0, node.scrollHeight) })
    await bottom()
    await setMoves(page, offer, headStart)
    await expect(snitch).toBeInViewport({ ratio: 0.9 })
    const stop = pocket(page).getByRole('button', { name: 'Stop sharing' })
    expect(await reachable(stop)).toBe(true)
    await bottom()
    expect(await reachable(stop)).toBe(true)
    await page.screenshot({ path: info.outputPath('offer-small-pocket.png') })
    await page.keyboard.press('Escape')
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight))
    expect(await reachable(page.getByRole('button', { name: 'Stop sharing' }))).toBe(true)
    expect(await reachable(snitch)).toBe(true)
    await page.screenshot({ path: info.outputPath('offer-small-map.png') })
  })
}

test('answering an offer keeps the keyboard on the screen', async ({ page }) => {
  await open(page, { phase: 'active', patch: mindGames, moves: '{}' })
  await setMoves(page, offer, headStart)
  await page.getByRole('button', { name: 'Snitch on a teammate' }).press('Enter')
  await expect(page.getByRole('heading', { level: 1 })).toBeFocused()
  await enter(page)
  await setMoves(page, offer, headStart)
  const snitch = pocket(page).getByRole('button', { name: /^Snitch on a teammate/ })
  await snitch.focus()
  await page.keyboard.down('Enter')
  await expect(snitch).toBeHidden()
  await page.keyboard.up('Enter')
  await page.keyboard.press('Escape')
  await expect(pocket(page)).toBeHidden()
})

test('a hider picks a taunt and sees the shield coming', async ({ page }, info) => {
  const taunt = (ready: boolean, shield: string, shieldAt: string | null = null) => ({ taunt: { ready, shield, shieldAt } })
  await open(page, { phase: 'active', patch: mindGames, moves: JSON.stringify(taunt(true, 'none')) })
  const card = page.getByRole('region', { name: 'Taunt' })
  await expect(card).toContainText('Shows every tagger your name, direction and rough distance')
  await setMoves(page, taunt(true, 'none'), 'NOT_READY')
  await card.getByRole('button', { name: 'Taunt the taggers' }).click()
  await shot(page, info, 'taunt-choice')
  await card.getByRole('button', { name: 'Chicken' }).click()
  await expect(card).toContainText('A taunt needs a good GPS reading')
  await setMoves(page, taunt(true, 'none'), taunt(false, 'earning', inSeconds(70)))
  await card.getByRole('button', { name: 'Too slow!' }).click()
  await expect(card).toContainText(/Shield in 0(1|0):\d\d/)
  await expect(card.getByRole('button', { name: 'Taunt the taggers' })).toBeDisabled()
  expect(await plays(page)).toEqual(['taunt chicken', 'taunt slow'])
  // Ready again in the next round, with the choice closed.
  await page.evaluate(patch => { window.harness.set('active', { ...JSON.parse(patch) as object, roundIndex: 3 }) }, mindGames)
  await setMoves(page, taunt(true, 'none'))
  await expect(card.getByRole('button', { name: 'Taunt the taggers' })).toBeEnabled()
  await expect(card.getByRole('button', { name: 'Chicken' })).toBeHidden()
  await setMoves(page, taunt(false, 'held'))
  await expect(card).toContainText('It blocks the next catch by itself')
  await enter(page)
  await expect(pocket(page).getByRole('button', { name: /Taunt/ })).toHaveCount(0)
})

test('a tagger hears a taunt and reads who was given away', async ({ page }, info) => {
  await open(page, { phase: 'active', patch: mindGames, moves: '{}' })
  await page.getByRole('button', { name: /^Sound/ }).click()
  await enter(page)
  const before = (await cues(page)).length
  const clue = { seatId: cedar, direction: 'north', aboutM: 80, until: inSeconds(60) }
  await setMoves(page, { clues: [{ ...clue, kind: 'taunt', sound: 'laugh' }] })
  const card = pocket(page).getByRole('region', { name: 'Mind games' })
  await expect(card).toContainText('Cedar is taunting you: north, about 80 m away.')
  // Five notes of laughter.
  expect((await cues(page)).length).toBe(before + 5)
  await setMoves(page, { caught: [{ seatId: aster, until: inSeconds(60) }] })
  await expect(card).toContainText(/Aster is caught and has \d+ seconds to snitch/)
  await setMoves(page, { blocked: [{ seatId: aster, until: inSeconds(60), by: 'snitch' }], clues: [{ ...clue, kind: 'snitch', sound: null }] })
  await expect(card).toContainText('Cedar was given away: north, about 80 m away.')
  await expect(card).toContainText(/Aster cannot be caught for \d+ seconds/)
  await shot(page, info, 'clue-pocket')
})
