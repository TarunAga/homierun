import { expect, test } from '@playwright/test'
import { deal, outcomes, roles } from './database'
import { createLobby, expectSealed, Player, start } from './players'

test('two tabs of one phone share a seat and a stop, and the same phones play again', async ({ browser }) => {
  const ash = await Player.open(browser, 'Ash')
  const first = await createLobby(ash, { rounds: [30] })
  const [beech, clover] = await Promise.all([Player.open(browser, 'Beech', '/join'), Player.open(browser, 'Clover', '/join')])
  const players = [ash, beech, clover]
  try {
    await test.step('two tabs', async () => {
      await Promise.all([beech.join(first.code), clover.join(first.code)])
      await Promise.all(players.map(player => player.ready()))
      await start(ash, players)
      deal(first.lobbyId, ['Clover'])
      await Promise.all([ash.walkTo(60), beech.walkTo(0, 5)])

      const tab = await beech.context.newPage()
      const signups: string[] = []
      tab.on('request', request => { if (request.url().includes('/auth/v1/signup')) signups.push(request.url()) })
      const watches = () => tab.evaluate(() => window.gpsWatches.live)
      await tab.goto('/match/' + first.lobbyId)
      await expect(tab.getByRole('heading', { name: 'Spread out' })).toBeVisible()
      await expect.poll(watches).toBe(1)

      await tab.getByRole('button', { name: 'Stop sharing' }).click()
      await expect(tab.getByText('Location sharing is off.')).toBeVisible()
      await beech.expectGps(0)
      await expect(beech.button('Share location again')).toBeVisible()
      await beech.button('Share location again').click()
      await beech.expectGps(1)
      // The other tab waits for its own tap.
      expect(await watches()).toBe(0)
      await tab.getByRole('button', { name: 'Enable location' }).click({ timeout: 10_000 })
      await expect.poll(watches).toBe(1)

      await expect(beech.heading('Round 1 of 1')).toBeVisible({ timeout: 20_000 })
      await expect(tab.getByRole('heading', { name: 'Round 1 of 1' })).toBeVisible()
      // Two tabs report twice as often and are still caught once.
      await expect.poll(() => [...outcomes(first.lobbyId)], { timeout: 20_000 }).toEqual([['Beech', 'caught']])
      await Promise.all(players.map(player => expect(player.heading('Hiders win')).toBeVisible({ timeout: 45_000 })))
      await expect(tab.getByRole('heading', { name: 'Hiders win' })).toBeVisible()
      await expect.poll(watches).toBe(0)
      expect(signups).toEqual([])
      await tab.close()
    })
    players.forEach(expectSealed)
    const seats = (lobbyId: string) => players.map(player => player.calls.map(call => JSON.parse(call.reply || 'null')?.snapshot)
      .find(snapshot => snapshot?.lobbyId === lobbyId)?.selfSeatId as string)
    const oldSeats = seats(first.lobbyId)

    await test.step('a second game with another leader', async () => {
      await Promise.all(players.map(player => player.button('Back to home').click()))
      await Promise.all(players.map(player => expect(player.button('Create a lobby')).toBeVisible()))
      await Promise.all(players.map(player => player.walkTo(0)))
      const second = await createLobby(beech, { rounds: [30] })
      expect(second.lobbyId).not.toBe(first.lobbyId)
      expect(second.code).not.toBe(first.code)
      for (const player of [ash, clover]) {
        await player.button(/^Join/).first().click()
        await player.join(second.code)
        await expect(player.page).toHaveURL(new RegExp('/lobby/' + second.lobbyId))
      }
      await Promise.all(players.map(player => player.ready()))
      const replies = players.map(player => player.calls.length)
      await start(beech, players)
      deal(second.lobbyId, ['Ash'])
      expect([...roles(second.lobbyId)].filter(([, role]) => role === 'tagger')).toEqual([['Ash', 'tagger']])
      // The stop from the first game is over, and so is its result.
      for (const player of players) {
        await player.expectGps(1)
        await expect(player.page.getByText(/Caught|Survived|You are a/)).toHaveCount(0)
      }
      await Promise.all([beech.walkTo(60), clover.walkTo(-60)])
      await Promise.all(players.map(player => expect(player.heading('Round 1 of 1')).toBeVisible({ timeout: 20_000 })))
      // The first game still has its result on the server. A phone in the second one never hears of it.
      for (const [i, player] of players.entries()) {
        const later = player.calls.slice(replies[i]).map(call => JSON.parse(call.reply || 'null')?.snapshot).filter(Boolean)
        expect(later.length).toBeGreaterThan(0)
        for (const snapshot of later) expect(snapshot.lobbyId).toBe(second.lobbyId)
      }
      await Promise.all(players.map(player => expect(player.heading('Hiders win')).toBeVisible({ timeout: 45_000 })))
      await expect(beech.page.getByText('Your result: Survived')).toBeVisible()
      expect([...outcomes(first.lobbyId)].sort()).toEqual([['Ash', 'survived'], ['Beech', 'caught']])
      expect(new Set([...oldSeats, ...seats(second.lobbyId)]).size).toBe(6)
    })
    // Every phone kept its one guest session.
    expect(players.map(player => player.signups())).toEqual([1, 1, 1])
    expect(players.flatMap(player => player.errors)).toEqual([])
  } finally {
    await Promise.all(players.map(player => player.close()))
  }
})
