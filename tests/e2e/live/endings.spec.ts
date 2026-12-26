import { expect, test } from '@playwright/test'
import { deal, outcomes } from './database'
import { createLobby, expectSealed, Player, start } from './players'

// One round without a single usable reading loses that player's coverage for good.
for (const missing of ['hider', 'tagger'] as const) {
  test(`no reading from a ${missing} for a whole round ends without a winner`, async ({ browser }) => {
    const ivy = await Player.open(browser, 'Ivy')
    const { lobbyId, code } = await createLobby(ivy, { rounds: [30] })
    const [jay, kit] = await Promise.all([Player.open(browser, 'Jay', '/join'), Player.open(browser, 'Kit', '/join')])
    const players = [ivy, jay, kit]
    try {
      await Promise.all([jay.join(code), kit.join(code)])
      await Promise.all(players.map(player => player.ready()))
      await start(ivy, players)
      deal(lobbyId, ['Jay'])

      const silent = missing === 'hider' ? kit : jay
      await silent.button('Stop sharing').click()
      await expect(silent.page.getByText('Location sharing is off.')).toBeVisible()
      await silent.expectGps(0)
      // With the tagger silent, both hiders keep sharing and would otherwise win.
      if (missing === 'tagger') await Promise.all([ivy.walkTo(60), kit.walkTo(-60)])

      await Promise.all(players.map(player => expect(player.heading('No winner')).toBeVisible({ timeout: 75_000 })))
      players.forEach(expectSealed)
      expect([...outcomes(lobbyId)].sort()).toEqual(missing === 'hider'
        ? [['Ivy', 'caught'], ['Kit', 'unverified']] : [['Ivy', 'survived'], ['Kit', 'survived']])
      const reason = missing === 'hider' ? 'HIDER_COVERAGE' : 'TAGGER_COVERAGE'
      for (const player of players) {
        const { result } = player.replies('sync_v1').at(-1)!.reply.snapshot
        expect(result).toEqual({ winner: 'incomplete', reason })
        await player.expectGps(0)
      }
      expect(silent.replies('sync_v1').filter(call => call.input.fix && call.reply.snapshot?.phase === 'active')).toEqual([])
      expect(players.flatMap(player => player.errors)).toEqual([])
    } finally {
      await Promise.all(players.map(player => player.close()))
    }
  })
}
