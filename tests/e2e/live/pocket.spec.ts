import { expect, test } from '@playwright/test'
import { deal, outcomes } from './database'
import { createLobby, expectSealed, Player, start } from './players'

const pocketOf = (player: Player) => player.page.getByRole('dialog', { name: 'Pocket Mode' })
const enter = async (player: Player) => {
  await player.button('Pocket Mode').click()
  await expect(pocketOf(player)).toBeVisible()
}

test('Pocket Mode keeps playing through a round, hides a catch and lets go of the screen', async ({ browser }) => {
  const ash = await Player.open(browser, 'Ash')
  const { lobbyId, code } = await createLobby(ash, { rounds: [30] })
  const [beech, clover] = await Promise.all([Player.open(browser, 'Beech', '/join'), Player.open(browser, 'Clover', '/join')])
  const players = [ash, beech, clover]
  // The leader is caught in a pocket, next to a tagger who also has the phone in a pocket.
  const [caught, tagger, free] = [ash, beech, clover]
  try {
    await Promise.all([beech.join(code), clover.join(code)])
    await Promise.all(players.map(player => player.ready()))
    await start(ash, players)
    deal(lobbyId, [tagger.name])
    await Promise.all([caught.walkTo(0, 5), free.walkTo(60)])

    // Before the round begins, and without leaving Pocket Mode when it does.
    await Promise.all([caught, tagger].map(enter))
    for (const player of [caught, tagger]) {
      await expect(pocketOf(player).getByText('Keeping screen awake.')).toBeVisible()
      expect(await player.locks()).toEqual({ live: 1, most: 1 })
    }
    await Promise.all([caught, tagger].map(player => expect(pocketOf(player).getByText('Round 1 of 1')).toBeVisible({ timeout: 20_000 })))

    // Taps and a short press do nothing.
    for (const [x, y] of [[40, 200], [195, 420], [350, 600]] as const) await caught.page.mouse.click(x, y)
    const hold = (await pocketOf(caught).getByRole('button', { name: /Return to map/ }).boundingBox())!
    await caught.page.mouse.move(hold.x + 20, hold.y + 20)
    await caught.page.mouse.down()
    await caught.page.waitForTimeout(700)
    await caught.page.mouse.up()
    await caught.page.waitForTimeout(1_200)
    await expect(pocketOf(caught)).toBeVisible()

    // Positions still flow from the pocket, or nobody could be caught there.
    await expect.poll(() => outcomes(lobbyId).get(caught.name), { timeout: 20_000 }).toBe('caught')
    const before = caught.replies('sync_v1').length
    await expect.poll(() => caught.replies('sync_v1').slice(before).filter(call => call.input.fix).length).toBeGreaterThan(1)
    await expect(async () => {
      const [out, tagging] = await Promise.all([caught, tagger].map(player => pocketOf(player).ariaSnapshot()))
      expect(out!.replace(/\d+/g, '#')).toBe(tagging!.replace(/\d+/g, '#'))
    }).toPass({ timeout: 8_000, intervals: [250] })
    await caught.expectGps(1)

    // One tap stops sharing from the pocket. The screen may sleep again.
    await enter(free)
    await pocketOf(free).getByRole('button', { name: 'Stop sharing' }).click()
    await expect(pocketOf(free)).toHaveCount(0)
    await expect(free.page.getByText('Location sharing is off.')).toBeVisible()
    await free.expectGps(0)
    await expect.poll(async () => (await free.locks()).live).toBe(0)
    await free.button('Share location again').click()
    await free.expectGps(1)
    await enter(free)
    await free.page.keyboard.press('Escape')
    await expect(pocketOf(free)).toHaveCount(0)
    await expect.poll(async () => (await free.locks()).live).toBe(0)

    // The end of the match opens the pocket by itself.
    await Promise.all(players.map(player => expect(player.heading('Hiders win')).toBeVisible({ timeout: 45_000 })))
    for (const player of players) {
      await expect(pocketOf(player)).toHaveCount(0)
      await player.expectGps(0)
      await expect.poll(async () => (await player.locks()).live).toBe(0)
      expect((await player.locks()).most).toBe(1)
    }
    players.forEach(expectSealed)
    expect(players.flatMap(player => player.errors)).toEqual([])
  } finally {
    await Promise.all(players.map(player => player.close()))
  }
})
