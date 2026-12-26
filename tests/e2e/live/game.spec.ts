import { expect, test } from '@playwright/test'
import { outcomes, roles, storedFixes } from './database'
import { createLobby, expectSealed, Player, secondsLeft, start } from './players'

test('a full game: join, ready, hidden catch, reveal, spectate and results', async ({ browser }) => {
  const aster = await Player.open(browser, 'Aster')
  const { lobbyId, code, link, token } = await createLobby(aster, { rounds: [30, 30] })
  // The centre came from one reading, and that watch is gone.
  await aster.expectGps(0)

  const [birch, cedar, dune, elm] = await Promise.all([
    Player.open(browser, 'Birch', link), Player.open(browser, 'Cedar', '/join'), Player.open(browser, 'Dune', '/join'),
    Player.open(browser, 'Elm', '/join'),
  ])
  const players = [aster, birch, cedar, dune]
  const everyone = [...players, elm]
  try {
    await test.step('join by link and by code', async () => {
      await expect(birch.page.getByText('Invite link received')).toBeVisible()
      expect(birch.page.url()).toMatch(/\/join$/)
      expect(await birch.page.evaluate(() => history.length)).toBeLessThanOrEqual(2)
      expect(birch.sent.join('\n')).not.toContain(token)
      await Promise.all([birch.join(''), cedar.join(code), dune.join(code.toLowerCase()), elm.join(code)])
      for (const player of [birch, cedar, dune, elm]) {
        await expect(player.page).toHaveURL(new RegExp('/lobby/' + lobbyId))
      }
      // Only the join command itself ever carried the token.
      expect(birch.sent.filter(entry => entry.includes(token)).every(entry => entry.includes('/rpc/join_lobby_v1'))).toBe(true)
      await expect(aster.page.getByText('Players (5 of 20)')).toBeVisible()
    })

    await test.step('removal stops the removed phone and retires the invite', async () => {
      await elm.ready()
      await elm.expectGps(1)
      const row = aster.page.getByRole('listitem').filter({ hasText: 'Elm' })
      await row.getByRole('button', { name: 'Remove' }).click()
      await aster.button('Remove player').click()
      await expect(elm.heading('Lobby unavailable')).toBeVisible()
      await elm.expectGps(0)
      // Stay on this screen for longer than one heartbeat, because leaving it would stop the syncs anyway.
      const syncs = elm.requests('sync_v1')
      expect(syncs).toBeGreaterThan(0)
      await elm.page.waitForTimeout(4_500)
      await expect(elm.heading('Lobby unavailable')).toBeVisible()
      expect(elm.requests('sync_v1')).toBe(syncs)
      await expect(aster.button('Create new invite')).toBeVisible()
      await elm.button('Join with a code').click()
      await elm.join(code)
      await expect(elm.page.getByText('This invite isn’t available.')).toBeVisible()
      expect(elm.requests('sync_v1')).toBe(syncs)
    })

    await test.step('preview, Stop sharing in the lobby, and readiness', async () => {
      await birch.button('Show every round’s zone and timing').click()
      await expect(birch.page.getByRole('cell', { name: '95 m' })).toBeVisible()
      await Promise.all(players.map(player => player.ready()))
      await birch.button('Stop sharing').click()
      await birch.expectGps(0)
      await expect(birch.page.getByText('○ You’re not ready')).toBeVisible()
      await expect(aster.page.getByText('Waiting for 1 to be ready: Birch.')).toBeVisible()
      await expect(aster.button('Start game')).toBeDisabled()
      await birch.ready()
      await Promise.all(players.map(player => player.expectGps(1)))
      await aster.shot('lobby-leader')
      await birch.shot('lobby-member')
    })

    await test.step('a full server asks the leader to wait and keeps everyone ready', async () => {
      await aster.page.route('**/rpc/start_match_v1', route => route.fulfill({
        json: { ok: false, code: 'CAPACITY_REACHED', retryAfterMs: 4000 },
      }), { times: 1 })
      await expect(aster.button('Start game')).toBeEnabled()
      await aster.button('Start game').click()
      await expect(aster.page.getByText('Too many games are running right now. Try again in 4 seconds.')).toBeVisible()
      await expect(aster.button('Start game')).toBeDisabled()
      await aster.shot('lobby-full-server')
      await expect(aster.button('Start game')).toBeEnabled()
      await expect(aster.page.getByText('✓ Ready')).toHaveCount(4)
    })

    await start(aster, players)
    const role = roles(lobbyId)
    const tagger = players.find(player => role.get(player.name) === 'tagger')!
    const [caught, stopper, reloader] = players.filter(player => player !== tagger) as [Player, Player, Player]

    await test.step('nobody scores while spreading out', async () => {
      // Everyone still stands together.
      await Promise.all(players.map(player => expect(player.page).toHaveURL(new RegExp('/match/' + lobbyId))))
      await Promise.all(players.map(player => player.expectGps(1)))
      await aster.shot('dispersal')
      await expect.poll(() => secondsLeft(aster), { intervals: [200] }).toBeLessThanOrEqual(5)
      expect(storedFixes(lobbyId)).toBe(0)
      await Promise.all([caught.walkTo(0, 5), stopper.walkTo(60), reloader.walkTo(-60)])
    })

    await test.step('a catch in round one stays hidden', async () => {
      await Promise.all(players.map(player => expect(player.heading('Round 1 of 2')).toBeVisible()))
      expect(outcomes(lobbyId).size).toBe(0)
      await expect.poll(() => outcomes(lobbyId).get(caught.name), { timeout: 20_000 }).toBe('caught')
      const revisions = new Set(players.map(player => player.replies('sync_v1').at(-1)!.reply.revision))
      expect(revisions.size).toBe(1)

      await stopper.button('Stop sharing').click()
      await expect(stopper.page.getByText('Location sharing is off.')).toBeVisible()
      await stopper.expectGps(0)
      expect(storedFixes(lobbyId)).toBe(3)
      const [,, before] = await Promise.all([
        stopper.button('Share location again').click(),
        // The same seat comes back after a reload, and sharing goes on.
        reloader.page.reload(),
        caught.replies('sync_v1').length,
      ])
      await expect(reloader.heading('Round 1 of 2')).toBeVisible()
      await Promise.all(players.map(player => player.expectGps(1)))
      await expect.poll(() => storedFixes(lobbyId)).toBe(4)
      // The caught phone cannot tell: same screen, and it still sends its position.
      await expect.poll(() => caught.replies('sync_v1').slice(before).some(call => call.input.fix)).toBe(true)
      await expect(caught.page.getByText('GPS ready.')).toBeVisible()
      for (const player of players) {
        const text = await player.page.locator('body').innerText()
        expect(text).not.toMatch(/caught|you are (out|a )|spectat|hider/i)
        await expect(player.button('Pocket Mode')).toBeVisible()
      }
      // One phone may show a passing state, such as a reading on its way. A difference caused by the catch would stay.
      await expect(async () => {
        const [out, tagging] = await Promise.all([caught, tagger].map(player =>
          player.page.locator('main').ariaSnapshot().then(tidy)))
        expect(out).toBe(tagging)
      }).toPass({ timeout: 8_000, intervals: [250] })
      await caught.shot('round-one-caught-player')
    })

    await test.step('the reveal reaches everyone at the first deadline', async () => {
      await Promise.all(players.map(player => expect(player.heading('Taggers revealed')).toBeVisible({ timeout: 35_000 })))
      players.forEach(expectSealed)
      await expect(tagger.heading('You are a tagger')).toBeVisible()
      await expect(stopper.heading('You are a hider')).toBeVisible()
      await expect(caught.page.getByRole('main').getByText('You are out: caught.')).toBeVisible()
      await expect(caught.page.getByText('Spectating')).toBeVisible()
      await caught.expectGps(0)
      await Promise.all([tagger.shot('reveal-tagger'), caught.shot('reveal-caught')])
    })

    await test.step('round two: spectate, Pocket Mode and a dropped connection', async () => {
      await Promise.all(players.map(player => expect(player.heading('Round 2 of 2')).toBeVisible({ timeout: 25_000 })))
      const spectated = caught.replies('sync_v1').length
      await reloader.context.setOffline(true)
      await stopper.button('Pocket Mode').click()
      const pocket = stopper.page.getByRole('dialog', { name: 'Pocket Mode' })
      await expect(pocket.getByText('Inside the boundary.')).toBeVisible()
      await stopper.shot('pocket-mode')
      const hold = await pocket.getByRole('button', { name: /Return to map/ }).boundingBox()
      await stopper.page.mouse.move(hold!.x + 20, hold!.y + 20)
      await stopper.page.mouse.down()
      await stopper.page.waitForTimeout(1_800)
      await stopper.page.mouse.up()
      await expect(pocket).toHaveCount(0)
      await stopper.expectGps(1)
      await expect(reloader.page.getByText('Can’t reach the game server. Reconnecting…')).toBeVisible()
      await reloader.shot('connection-lost')
      await reloader.context.setOffline(false)
      await expect(reloader.page.getByText('Can’t reach the game server. Reconnecting…')).toHaveCount(0)
      await reloader.expectGps(1)
      await caught.shot('spectator')
      const later = caught.replies('sync_v1').slice(spectated)
      expect(later.length).toBeGreaterThan(0)
      expect(later.filter(call => call.input.fix)).toEqual([])
    })

    await test.step('results, and everything stops', async () => {
      await Promise.all(players.map(player => expect(player.heading('Hiders win')).toBeVisible({ timeout: 40_000 })))
      for (const player of players) {
        await expect(player.page).toHaveURL(new RegExp('/results/' + lobbyId))
        await player.expectGps(0)
      }
      await expect(caught.page.getByText('Your result: Caught')).toBeVisible()
      await expect(stopper.page.getByText('Your result: Survived')).toBeVisible()
      await caught.shot('results')
      const syncs = players.map(player => player.replies('sync_v1').length)
      await aster.page.waitForTimeout(4_000)
      expect(players.map(player => player.replies('sync_v1').length)).toEqual(syncs)
      expect(storedFixes(lobbyId)).toBe(0)
    })

    await test.step('stale links follow the server, and strangers see nothing', async () => {
      await aster.page.goto('/lobby/' + lobbyId)
      await expect(aster.page).toHaveURL(new RegExp('/results/' + lobbyId))
      await birch.page.goto('/match/' + lobbyId.toUpperCase())
      await expect(birch.page).toHaveURL(new RegExp('/results/' + lobbyId))
      await expect(birch.heading('Hiders win')).toBeVisible()
      await elm.page.goto('/results/' + lobbyId)
      await expect(elm.heading('This game is no longer available')).toBeVisible()
      await elm.page.goto('/lobby/' + lobbyId)
      await expect(elm.heading('Lobby unavailable')).toBeVisible()
      await aster.button('Back to home').click()
      await expect(aster.button('Create a lobby')).toBeVisible()
      await aster.button('See your last results').click()
      await expect(aster.heading('Hiders win')).toBeVisible()
    })

    expect(everyone.map(player => player.overlappingSyncs)).toEqual([0, 0, 0, 0, 0])
    expect(everyone.flatMap(player => player.errors)).toEqual([])
    expect(everyone.flatMap(player => player.calls.filter(call => call.status >= 400))).toEqual([])
  } finally {
    await Promise.all(everyone.map(player => player.close()))
  }
})

/** Names, times and distances differ between phones. Structure and wording must not. */
function tidy(tree: string) {
  return tree.replace(/\d+/g, '#').replace(/(Aster|Birch|Cedar|Dune)( You)?/g, 'player').replace(/You/g, '')
    .split('\n').map(line => line.trimEnd()).join('\n')
}
