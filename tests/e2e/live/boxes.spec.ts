import { expect, test } from '@playwright/test'
import { fillBox, outcomes, roles } from './database'
import { createLobby, expectSealed, Player, start } from './players'

test('mystery boxes: everyone collects one, then sonar, a shield and danger sense work', async ({ browser }) => {
  const ivy = await Player.open(browser, 'Ivy')
  const { lobbyId, code } = await createLobby(ivy, { rounds: [30, 75], boxes: [-60, 0, 60] })
  const [juno, kit] = await Promise.all([Player.open(browser, 'Juno', '/join'), Player.open(browser, 'Kit', '/join')])
  const players = [ivy, juno, kit]
  const box = (player: Player) => player.page.getByRole('region', { name: 'Mystery box' })
  try {
    await Promise.all([juno.join(code), kit.join(code)])
    await expect(juno.page.getByText(/3 mystery boxes/)).toBeVisible()
    await Promise.all(players.map(player => player.ready()))
    await start(ivy, players)
    const role = roles(lobbyId)
    const tagger = players.find(player => role.get(player.name) === 'tagger')!
    const [shielded, wary] = players.filter(player => player !== tagger) as [Player, Player]

    // Too far for a box and from each other.
    await Promise.all([tagger.walkTo(30), shielded.walkTo(-30), wary.walkTo(0, 45)])
    await expect(tagger.heading('Round 1 of 2')).toBeVisible({ timeout: 20_000 })
    for (const player of players) await expect(box(player)).toContainText('Walk to a box in round one')
    await tagger.shot('box-round-one')
    await Promise.all([tagger.walkTo(60), shielded.walkTo(-60), wary.walkTo(0)])
    for (const player of players) await expect(box(player)).toContainText('You have a mystery box')
    fillBox(lobbyId, shielded.name, 'shield')
    fillBox(lobbyId, wary.name, 'danger')

    // The reveal opens them, each on its own phone.
    await expect(tagger.heading('Round 2 of 2')).toBeVisible({ timeout: 90_000 })
    players.forEach(expectSealed)
    await expect(box(tagger)).toContainText('Sonar')
    await expect(box(shielded)).toContainText('It blocks the first catch by itself.')
    await expect(box(wary)).toContainText('A tagger is near')
    await wary.walkTo(80, 0)
    await tagger.walkTo(-55)
    await expect(box(wary)).toContainText('Quiet right now.')

    // Close enough to catch, but the shield goes first. The second catch counts.
    await expect(box(shielded)).toContainText(`Get away from ${tagger.name}. You cannot be caught for`)
    await expect(box(tagger)).toContainText(`${shielded.name} cannot be caught for`)
    expect([...outcomes(lobbyId)]).toEqual([])
    await Promise.all([shielded.shot('box-shield'), tagger.shot('box-blocked')])
    await expect(box(tagger)).toContainText('The nearest hider is within 50 m.', { timeout: 45_000 })
    await expect.poll(() => [...outcomes(lobbyId)], { timeout: 30_000 }).toEqual([[shielded.name, 'caught']])

    for (const player of players) await expect(player.heading('Hiders win')).toBeVisible({ timeout: 60_000 })
    for (const player of players) await player.expectGps(0)
    expect(players.flatMap(player => player.errors)).toEqual([])
  } finally {
    await Promise.all(players.map(player => player.close()))
  }
})
