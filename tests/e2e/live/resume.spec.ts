import { expect, test } from '@playwright/test'
import { random, shuffle } from '../../seed'
import { deal, outcomes, storedFixes } from './database'
import { createLobby, expectSealed, Player, secondsLeft, start } from './players'

test('a reload in every phase, a connection lost across the reveal, and a player who stops and returns', async ({ browser }) => {
  const ash = await Player.open(browser, 'Ash')
  const { lobbyId, code } = await createLobby(ash, { rounds: [30, 30] })
  const others = await Promise.all(['Beech', 'Clover', 'Dale'].map(name => Player.open(browser, name, '/join')))
  const players = [ash, ...others]
  // Who does what does not depend on who leads or tags.
  const next = random('resume')
  const [reloader, traveller, quitter, steady] = shuffle(players, next) as [Player, Player, Player, Player]
  try {
    await Promise.all(others.map(player => player.join(code)))
    await expect(reloader.page.getByText('Players (4 of 20)')).toBeVisible()
    const seat = () => reloader.calls.map(call => JSON.parse(call.reply || 'null')?.snapshot?.selfSeatId).filter(Boolean).at(-1)
    const mine = seat()

    /** Reloads and expects the same seat, one GPS watch and no second guest. */
    async function reload(heading: string | RegExp, gps: number) {
      const before = reloader.calls.length
      await reloader.page.reload()
      await expect(reloader.heading(heading)).toBeVisible()
      await expect.poll(() => reloader.calls.length).toBeGreaterThan(before)
      expect(seat()).toBe(mine)
      expect(reloader.signups()).toBe(1)
      await reloader.expectGps(gps)
    }

    await reloader.page.reload()
    await expect(reloader.page.getByText('Players (4 of 20)')).toBeVisible()
    expect(seat()).toBe(mine)
    await Promise.all(players.map(player => player.ready()))
    await start(ash, players)
    deal(lobbyId, [shuffle(players, next)[0]!.name])

    await test.step('spreading out', async () => {
      await quitter.button('Stop sharing').click()
      await expect(quitter.page.getByText('Location sharing is off.')).toBeVisible()
      await Promise.all(players.map((player, i) => player.walkTo([60, -60, 0, 0][i]!, [0, 0, 60, -60][i]!)))
      await reload('Spread out', 1)
    })

    await test.step('round one', async () => {
      await Promise.all(players.map(player => expect(player.heading('Round 1 of 2')).toBeVisible({ timeout: 20_000 })))
      await expect.poll(() => storedFixes(lobbyId)).toBe(3)
      // Neither the start of a round nor a reload counts as consent.
      await quitter.page.reload()
      await expect(quitter.page.getByText('Location sharing is off.')).toBeVisible()
      expect(await quitter.gps()).toMatchObject({ live: 0, started: 0 })
      await quitter.button('Share location again').click()
      await quitter.expectGps(1)
      await expect.poll(() => storedFixes(lobbyId)).toBe(4)
      await reload('Round 1 of 2', 1)
      await expect.poll(() => secondsLeft(traveller), { timeout: 30_000 }).toBeLessThanOrEqual(5)
      await traveller.context.setOffline(true)
    })

    await test.step('the reveal', async () => {
      const online = players.filter(player => player !== traveller)
      await Promise.all(online.map(player => expect(player.heading('Taggers revealed')).toBeVisible({ timeout: 20_000 })))
      // Without a connection the phone neither guesses the next phase nor shows a role.
      await expect(traveller.page.getByText('Can’t reach the game server. Reconnecting…')).toBeVisible()
      await expect(traveller.heading('Round 1 of 2')).toBeVisible()
      await expect(traveller.page.getByText(/You are a (tagger|hider)/)).toHaveCount(0)
      await reload('Taggers revealed', 1)
      await expect(reloader.heading(/You are a (tagger|hider)/)).toBeVisible()
    })

    await test.step('round two', async () => {
      await expect(steady.heading('Round 2 of 2')).toBeVisible({ timeout: 25_000 })
      await traveller.context.setOffline(false)
      await expect(traveller.heading('Round 2 of 2')).toBeVisible()
      // The player who missed the break still gets told.
      await expect(traveller.heading(/You are a (tagger|hider)/)).toBeVisible()
      await traveller.expectGps(1)
      await reload('Round 2 of 2', 1)
      await expect(reloader.heading(/You are a (tagger|hider)/)).toHaveCount(0)
    })

    await test.step('results', async () => {
      await Promise.all(players.map(player => expect(player.heading('Hiders win')).toBeVisible({ timeout: 45_000 })))
      await reload('Hiders win', 0)
      // Gaps up to 30 seconds cost nobody the win.
      expect([...outcomes(lobbyId).values()]).toEqual(['survived', 'survived', 'survived'])
      players.forEach(expectSealed)
      expect(players.flatMap(player => player.errors)).toEqual([])
    })
  } finally {
    await Promise.all(players.map(player => player.close()))
  }
})
