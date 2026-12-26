import { expect, test, type Browser, type BrowserContext, type Page, type Request } from '@playwright/test'

/** Synthetic play area on the equator. Positions are metres from its centre. */
export const centre = { lat: 0, lng: 0 }
const metresPerDegree = { lat: 110_574, lng: 111_320 }

interface Gps { live: number, most: number, started: number }
interface Locks { live: number, most: number }
declare global { interface Window { gpsWatches: Gps, screenLocks: Locks } }

interface Recorded { name: string, input: Record<string, unknown>, reply: string, status: number }

/** One phone: its own browser context, guest session and GPS. */
export class Player {
  readonly calls: Recorded[] = []
  /** Every URL and request body this phone sent, to check where an invite went. */
  readonly sent: string[] = []
  readonly errors: string[] = []
  /** Sync requests that ran to the end although a newer one had started. A cancelled one does not count. */
  overlappingSyncs = 0
  private position = { north: 0, east: 0, accuracy: 5 }
  private timer: ReturnType<typeof setInterval>

  private constructor(readonly name: string, readonly context: BrowserContext, readonly page: Page) {
    page.on('pageerror', error => this.errors.push(error.message))
    page.on('request', request => this.sent.push(request.url() + ' ' + (request.postData() ?? '')))
    // True once a newer sync has started.
    const syncs = new Map<Request, boolean>()
    page.on('request', request => {
      if (!request.url().endsWith('/rpc/sync_v1') || request.method() !== 'POST') return
      for (const open of syncs.keys()) syncs.set(open, true)
      syncs.set(request, false)
    })
    page.on('requestfinished', request => {
      if (syncs.get(request)) this.overlappingSyncs++
      syncs.delete(request)
    })
    page.on('requestfailed', request => { syncs.delete(request) })
    page.on('response', async response => {
      const rpc = /\/rpc\/(\w+)$/.exec(response.url())?.[1]
      if (!rpc || response.request().method() !== 'POST') return
      const reply = await response.text().catch(() => '')
      this.calls.push({ name: rpc, input: response.request().postDataJSON().input, reply, status: response.status() })
    })
    // A phone keeps measuring even when it stands still.
    this.timer = setInterval(() => { void this.measure() }, 2_000)
  }

  static async open(browser: Browser, name: string, path = '/') {
    const context = await browser.newContext({ permissions: ['geolocation', 'screen-wake-lock'] })
    // Counts GPS watches from outside the app.
    await context.addInitScript(() => {
      const counts: Gps = window.gpsWatches = { live: 0, most: 0, started: 0 }
      const { geolocation } = navigator
      const watch = geolocation.watchPosition.bind(geolocation)
      const clear = geolocation.clearWatch.bind(geolocation)
      const open = new Set<number>()
      const update = () => { counts.live = open.size; counts.most = Math.max(counts.most, open.size) }
      geolocation.watchPosition = (...args) => {
        const id = watch(...args)
        open.add(id)
        counts.started++
        update()
        return id
      }
      geolocation.clearWatch = id => { clear(id); open.delete(id); update() }

      const locks: Locks = window.screenLocks = { live: 0, most: 0 }
      const { wakeLock } = navigator
      if (!wakeLock) return
      const request = wakeLock.request.bind(wakeLock)
      wakeLock.request = async type => {
        const lock = await request(type)
        locks.most = Math.max(locks.most, ++locks.live)
        lock.addEventListener('release', () => { locks.live-- })
        return lock
      }
    })
    const player = new Player(name, context, await context.newPage())
    await player.measure()
    await player.page.goto(path)
    return player
  }

  private async measure() {
    const { north, east, accuracy } = this.position
    await this.context.setGeolocation({
      latitude: centre.lat + north / metresPerDegree.lat, longitude: centre.lng + east / metresPerDegree.lng, accuracy,
    }).catch(() => {})
  }

  async walkTo(north: number, east = 0, accuracy = 5) {
    this.position = { north, east, accuracy }
    await this.measure()
  }

  async close() {
    clearInterval(this.timer)
    await this.context.close()
  }

  button(name: string | RegExp) { return this.page.getByRole('button', { name, exact: typeof name === 'string' }) }
  heading(name: string | RegExp) { return this.page.getByRole('heading', { name }) }
  /** Screen locks the browser really granted. */
  locks() { return this.page.evaluate(() => window.screenLocks) }
  gps() { return this.page.evaluate(() => window.gpsWatches) }
  /** Replies to one command, oldest first. */
  replies(name: string) {
    return this.calls.filter(call => call.name === name).map(call => ({ ...call, reply: JSON.parse(call.reply || 'null') }))
  }

  /** Guest sessions this phone asked for. */
  signups() { return this.sent.filter(entry => entry.split(' ', 1)[0]!.includes('/auth/v1/signup')).length }

  /** How often this phone has sent one command, answered or not. */
  requests(name: string) { return this.sent.filter(entry => entry.split(' ', 1)[0]!.endsWith('/rpc/' + name)).length }

  async expectGps(live: number) {
    await expect.poll(async () => (await this.gps()).live, { message: `${this.name}: GPS watches` }).toBe(live)
    expect((await this.gps()).most, `${this.name}: GPS watches at once`).toBeLessThanOrEqual(1)
  }

  async ready() {
    const enable = this.button(/^(Enable|Retry) location$/)
    const ready = this.button('I’m ready')
    await expect(enable.or(ready).first()).toBeVisible()
    if (await enable.isVisible()) await enable.click()
    await expect(ready).toBeEnabled()
    await ready.click()
    await expect(this.page.getByText('✓ You’re ready')).toBeVisible()
  }

  async join(code: string) {
    await this.page.getByLabel('Your name').fill(this.name)
    if (code) await this.page.getByLabel('Join code').fill(code)
    await this.button('Join lobby').click()
  }

  async shot(name: string) {
    const folder = process.env.LIVE_SCREENSHOTS
    if (folder) await this.page.screenshot({ path: `${folder}/${name}.png`, fullPage: true })
  }
}

export interface Rules {
  rounds: number[]
  radiusM?: number
  /** Mystery boxes, in metres north of the centre. */
  boxes?: number[]
  /** Snitching and taunts. */
  mindGames?: boolean
}

/** Creates a lobby with the shortest legal timings, through the real form. */
export async function createLobby(leader: Player, { rounds, radiusM = 100, boxes = [], mindGames = false }: Rules) {
  const { page } = leader
  await leader.button('Create a lobby').click()
  await page.getByLabel('Your name').fill(leader.name)
  await leader.button('Use my location as centre').click()
  await expect(page.getByLabel('Centre latitude')).not.toHaveValue('')
  await page.getByLabel('Start radius (m)').fill(String(radiusM))
  await page.getByLabel('Catch distance (m)').fill('15')
  await page.getByLabel('Shrink per round (%)').fill('5')
  await page.getByLabel('Head start (seconds)').fill('15')
  for (let round = 5; round > rounds.length; round--) await leader.button(`Remove round ${round}`).click()
  for (const [i, seconds] of rounds.entries()) await page.getByLabel(`Round ${i + 1} (seconds)`, { exact: true }).fill(String(seconds))
  if (boxes.length) {
    await leader.button('Place mystery boxes').click()
    await page.getByLabel(/^Boxes, one/).fill(boxes.map(north => `${(north / metresPerDegree.lat).toFixed(6)}, 0`).join('\n'))
  }
  if (mindGames) for (const name of ['Snitching', 'Taunts']) await page.getByRole('checkbox', { name }).check()
  await leader.button('Preview schedule and zones').click()
  await expect(page.getByText('Total time')).toBeVisible()
  await leader.shot('create')
  await leader.button('Create lobby').click()
  await page.waitForURL('**/lobby/*')
  const lobbyId = new URL(page.url()).pathname.split('/')[2]!
  // The reporter looks this lobby up when the test fails.
  test.info().annotations.push({ type: 'lobby', description: lobbyId })
  const code = await page.getByTestId('join-code').innerText()
  // The leader's own storage is where the app keeps the material behind the QR code.
  const { inviteToken } = await page.evaluate(id =>
    JSON.parse(sessionStorage.getItem('homierun.invite.' + id)!) as { inviteToken: string }, lobbyId)
  return { lobbyId, code, link: '/join#' + inviteToken, token: inviteToken }
}

export async function start(leader: Player, everyone: Player[]) {
  await leader.button('Start game').click()
  await Promise.all(everyone.map(player => expect(player.heading('Spread out')).toBeVisible()))
}

const secret = /"(role|outcome|eligible|result|reason|tagger|hider|caught|disqualified|survived)"/
const envelope = ['deadline', 'ok', 'revision', 'serverNow', 'snapshot', 'tracking']

/** Checks every reply this phone received before roles came out, whatever the command and with or without a snapshot. */
export function expectSealed(player: Player) {
  const replies = player.calls.map(call => ({ ...call, body: JSON.parse(call.reply || 'null') }))
  const round = replies.find(({ body }) => body?.snapshot?.phase === 'active')?.body.snapshot
  expect(round, `${player.name}: round one`).toMatchObject({ roundIndex: 1 })
  // A phone that was offline for the break first hears of the roles in round two.
  const reveal = replies.findIndex(({ body }) => ['intermission', 'finished'].includes(body?.snapshot?.phase)
    || body?.snapshot?.roundIndex > 1)
  expect(reveal, `${player.name}: reveal`).toBeGreaterThan(0)
  // Replies can be recorded slightly out of order, so go by the server's clock as well.
  const sealed = replies.filter(({ body }, index) =>
    index < reveal || (body?.serverNow && Date.parse(body.serverNow) < Date.parse(round.deadline)))
  expect(sealed.filter(call => secret.test(call.reply)), `${player.name}: sealed replies`).toEqual([])
  // Most heartbeats bring no snapshot. Their fields must be the same for everyone.
  const heartbeats = sealed.filter(({ name, body }) => name === 'sync_v1' && body?.ok && body.snapshot === null)
  expect(heartbeats.length, `${player.name}: heartbeats without a snapshot`).toBeGreaterThan(0)
  for (const { body } of heartbeats) expect(Object.keys(body).filter(key => key !== 'boxes').sort()).toEqual(envelope)
  expect(sealed.filter(({ body }) => body && 'moves' in body), `${player.name}: moves before the reveal`).toEqual([])
  // Whether a box is held is all that a phone may hear about it, and only in a game that has boxes.
  const boxes = sealed.filter(({ body }) => body?.boxes).map(({ body }) => JSON.stringify(body.boxes))
  const allowed = round.settings.mysteryBoxes ? ['none', 'held'].map(state => JSON.stringify({ own: { state } })) : []
  expect(boxes.filter(entry => !allowed.includes(entry)), `${player.name}: sealed boxes`).toEqual([])
}

/** Seconds on the match clock, or 0 while it is syncing. */
export async function secondsLeft(player: Player) {
  const text = await player.page.getByRole('timer').first().innerText()
  const [minutes, seconds] = text.split(':').map(Number)
  return seconds === undefined ? 0 : minutes! * 60 + seconds
}
