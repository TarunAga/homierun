import { expect, test } from '@playwright/test'
import { outcomes, query, roles } from './database'
import { createLobby, expectSealed, Player, start } from './players'

test('snitching and taunts: a snitch, a catch without an answer, and a shield from a taunt', async ({ browser }) => {
  test.setTimeout(300_000)
  const lea = await Player.open(browser, 'Lea')
  const { lobbyId, code } = await createLobby(lea, { rounds: [30, 110], mindGames: true })
  const guests = await Promise.all(['Max', 'Nia', 'Oli', 'Pia'].map(name => Player.open(browser, name, '/join')))
  const players = [lea, ...guests]
  const status = (player: Player) => player.page.getByRole('region', { name: 'Mind games' })
  const offer = (player: Player) => player.page.getByRole('region', { name: 'You are caught' })
  const taunt = (player: Player) => player.page.getByRole('region', { name: 'Taunt' })
  try {
    await Promise.all(guests.map(guest => guest.join(code)))
    for (const guest of guests) await expect(guest.page.getByText(/a random teammate’s name, direction and rough distance/)).toBeVisible()
    await Promise.all(players.map(player => player.ready()))
    await start(lea, players)
    const role = roles(lobbyId)
    const tagger = players.find(player => role.get(player.name) === 'tagger')!
    const [snitch, silent, cocky, last] = players.filter(player => player !== tagger) as [Player, Player, Player, Player]
    await Promise.all([tagger.walkTo(0), snitch.walkTo(-60), silent.walkTo(60), cocky.walkTo(0, 80), last.walkTo(0, -80)])
    await expect(tagger.heading('Round 1 of 2')).toBeVisible({ timeout: 20_000 })
    for (const player of players) await expect(taunt(player)).toHaveCount(0)

    await expect(tagger.heading('Round 2 of 2')).toBeVisible({ timeout: 90_000 })
    players.forEach(expectSealed)
    await expect(taunt(tagger)).toHaveCount(0)

    // The taunt shows where it came from.
    await expect(taunt(cocky).getByRole('button', { name: 'Taunt the taggers' })).toBeEnabled()
    await cocky.page.waitForTimeout(3_000)
    await taunt(cocky).getByRole('button', { name: 'Taunt the taggers' }).click()
    await taunt(cocky).getByRole('button', { name: 'Chicken' }).click()
    await expect(taunt(cocky)).toContainText('Shield in 0')
    await expect(status(tagger)).toContainText(`${cocky.name} is taunting you: east, about 80 m away.`)
    await expect(status(last)).toHaveCount(0)

    // Caught, and somebody else is given away.
    await tagger.walkTo(-55)
    await expect(offer(snitch)).toContainText(`${tagger.name} caught you`)
    await expect(status(tagger)).toContainText(`${snitch.name} is caught and has`)
    await Promise.all([snitch.shot('offer'), tagger.shot('offer-tagger')])
    expect([...outcomes(lobbyId)]).toEqual([])
    await offer(snitch).getByRole('button', { name: 'Snitch on a teammate' }).click()
    await expect(status(snitch)).toContainText(`Get away from ${tagger.name}. You cannot be caught for`)
    const target = query(`select m.nickname from game.snitches s join game.members m on m.seat_id = s.target_seat_id
      where m.lobby_id = '${lobbyId}'`)[0]![0]!
    const given = players.find(player => player.name === target)!
    await expect(status(tagger)).toContainText(new RegExp(`${target} was given away: \\w+, about \\d+ m away`))
    await expect(status(tagger)).toContainText(`${snitch.name} cannot be caught for`)
    await expect(status(given)).toContainText('Someone snitched on you.')
    for (const player of [silent, cocky, last]) if (player !== given) await expect(status(player)).toHaveCount(0)
    // Nobody but the snitch and the tagger can work out who it was.
    const others = [silent, cocky, last].flatMap(player => player.replies('sync_v1')).map(({ reply }) => JSON.stringify(reply?.moves ?? {}))
    const seat = snitch.replies('sync_v1').find(({ reply }) => reply?.snapshot)!.reply.snapshot.selfSeatId as string
    expect(others.filter(text => text.includes(seat))).toEqual([])
    await Promise.all([tagger.shot('clue'), given.shot('snitched-on')])

    // No answer means caught.
    await tagger.walkTo(55)
    await expect(offer(silent)).toBeVisible()
    await expect.poll(() => [...outcomes(lobbyId)], { timeout: 25_000 }).toEqual([[silent.name, 'caught']])
    await expect(silent.page.getByText('Spectating')).toBeVisible()

    // The taunt paid off a minute later, and its shield takes the catch.
    await expect(taunt(cocky)).toContainText('It blocks the next catch by itself', { timeout: 60_000 })
    await tagger.walkTo(0, 75)
    await expect(status(cocky)).toContainText(`Get away from ${tagger.name}. You cannot be caught for`)
    expect([...outcomes(lobbyId)]).toEqual([[silent.name, 'caught']])
    await cocky.walkTo(-20, 0)

    for (const player of players) await expect(player.heading('Hiders win')).toBeVisible({ timeout: 90_000 })
    for (const player of players) await player.expectGps(0)
    expect(players.flatMap(player => player.errors)).toEqual([])
    expect(query(`select count(*) from game.clues c join game.matches g on g.id = c.match_id where g.lobby_id = '${lobbyId}'`)).toEqual([['0']])
  } finally {
    await Promise.all(players.map(player => player.close()))
  }
})
