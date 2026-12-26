import { expect, test } from '@playwright/test'
import { expire, outcomes, roles, storedFixes } from './database'
import { createLobby, expectSealed, Player, start } from './players'

test('one round: a catch, a boundary exit and a stop the server never heard', async ({ browser }) => {
  const ash = await Player.open(browser, 'Ash')
  const { lobbyId, code } = await createLobby(ash, { rounds: [30] })
  const [beech, clover] = await Promise.all([
    Player.open(browser, 'Beech', '/join'), Player.open(browser, 'Clover', '/join'),
  ])
  const players = [ash, beech, clover]
  try {
    await Promise.all([beech.join(code), clover.join(code)])
    await Promise.all(players.map(player => player.ready()))

    // Clover stops sharing just as the leader starts, and the request is lost.
    await clover.page.route('**/rpc/stop_tracking_v1', route => route.abort())
    await clover.button('Stop sharing').click()
    await clover.expectGps(0)
    await start(ash, players)
    const { started } = await clover.gps()
    await expect(clover.page.getByText('Sharing stopped on this phone.').first()).toBeVisible()
    await clover.shot('match-stop-unconfirmed')
    await clover.page.waitForTimeout(3_500)
    expect(await clover.gps()).toMatchObject({ live: 0, started })
    await clover.page.unroute('**/rpc/stop_tracking_v1')
    await expect(clover.page.getByText('Location sharing is off.')).toBeVisible()
    await clover.button('Share location again').click()
    await clover.expectGps(1)

    const role = roles(lobbyId)
    const tagger = players.find(player => role.get(player.name) === 'tagger')!
    const [caught, runaway] = players.filter(player => player !== tagger) as [Player, Player]
    // 106 m or more from the centre is outside a 100 m zone with 5 m accuracy.
    await Promise.all([caught.walkTo(0, 8), runaway.walkTo(60)])
    await expect(runaway.heading('Round 1 of 1')).toBeVisible({ timeout: 20_000 })
    await runaway.walkTo(130)
    await expect(runaway.page.getByText('Outside the boundary. Move inward now.')).toBeVisible()
    await runaway.shot('outside')
    await expect.poll(() => [...outcomes(lobbyId)].sort(), { timeout: 25_000 })
      .toEqual([[caught.name, 'caught'], [runaway.name, 'disqualified']].sort())

    // Everyone is out, yet nothing shows and the round runs to its deadline.
    await expect(tagger.heading('Round 1 of 1')).toBeVisible()
    await expect(runaway.heading('Round 1 of 1')).toBeVisible()
    for (const player of players) await player.expectGps(1)

    await Promise.all(players.map(player => expect(player.heading('Taggers win')).toBeVisible({ timeout: 40_000 })))
    players.forEach(expectSealed)
    await expect(runaway.page.getByText('Your result: Left the zone')).toBeVisible()
    await tagger.shot('results-taggers-win')
    for (const player of players) await player.expectGps(0)
    expect(storedFixes(lobbyId)).toBe(0)
    expect(players.flatMap(player => player.errors)).toEqual([])
  } finally {
    await Promise.all(players.map(player => player.close()))
  }
})

test('waiting room: settings, leadership, replaced invites, leaving and cancelling', async ({ browser }) => {
  const oak = await Player.open(browser, 'Oak')
  const { lobbyId, code, link } = await createLobby(oak, { rounds: [30, 30] })
  const [pine, rowan] = await Promise.all([Player.open(browser, 'Pine', link), Player.open(browser, 'Rowan', '/join')])
  const players = [oak, pine, rowan]
  try {
    await rowan.join(code)
    await expect(rowan.page).toHaveURL(new RegExp('/lobby/' + lobbyId))

    // A reload before joining forgets the link, so the code still has to work.
    await pine.page.reload()
    await expect(pine.page.getByLabel('Join code')).toBeVisible()
    await pine.page.getByLabel('Your name').fill('rowan')
    await pine.page.getByLabel('Join code').fill(code)
    await pine.button('Join lobby').click()
    await expect(pine.page.getByText('Someone in this lobby already uses that name.')).toBeVisible()
    await pine.join(code)
    await expect(pine.page).toHaveURL(new RegExp('/lobby/' + lobbyId))

    // New settings clear readiness.
    await pine.ready()
    await expect(oak.page.getByText('✓ Ready')).toHaveCount(1)
    await oak.button('Edit settings').click()
    await oak.page.getByLabel('Head start (seconds)').fill('20')
    await oak.button('Preview schedule and zones').click()
    await oak.button('Save settings').click()
    await expect(oak.page.getByText('✓ Ready')).toHaveCount(0)
    await expect(pine.page.getByText('○ You’re not ready')).toBeVisible()

    // Reload and reconnect keep the seat. Home offers the way back.
    await rowan.page.reload()
    await expect(rowan.page.getByText('Players (3 of 20)')).toBeVisible()
    await rowan.page.goto('/')
    await rowan.button('Return to your game').click()
    await expect(rowan.page).toHaveURL(new RegExp('/lobby/' + lobbyId))
    await rowan.context.setOffline(true)
    await expect(rowan.page.getByText('Connection lost. Reconnecting…')).toBeVisible()
    await rowan.context.setOffline(false)
    await expect(rowan.page.getByText('Connection lost. Reconnecting…')).toHaveCount(0)

    // A match link for a lobby still waiting goes back to the lobby.
    await rowan.page.goto('/results/' + lobbyId)
    await expect(rowan.page).toHaveURL(new RegExp('/lobby/' + lobbyId))

    // The old code dies with the old invite, and again when leadership moves.
    await oak.button('Replace invite').click()
    await expect(oak.page.getByTestId('join-code')).not.toHaveText(code)
    await oak.page.getByRole('listitem').filter({ hasText: 'Pine' }).getByRole('button', { name: 'Make leader' }).click()
    await oak.button('Transfer').click()
    await expect(pine.button('Create new invite')).toBeVisible()
    await expect(oak.page.getByTestId('join-code')).toHaveCount(0)

    // Refusing location keeps the seat, explains itself and recovers.
    await rowan.context.clearPermissions()
    await rowan.page.reload()
    await rowan.button(/^(Enable|Retry) location$/).click()
    await expect(rowan.page.getByText('Location permission was denied.')).toBeVisible()
    await rowan.expectGps(0)
    await rowan.shot('permission-denied')
    await rowan.context.grantPermissions(['geolocation'])
    await rowan.ready()
    await rowan.expectGps(1)
    await rowan.button('Leave lobby').click()
    await rowan.button('Leave').click()
    await expect(rowan.heading('You left the lobby')).toBeVisible()
    await rowan.expectGps(0)

    await oak.ready()
    await pine.button('Cancel lobby').click()
    await pine.button('Cancel the lobby').click()
    await Promise.all([oak, pine].map(player => expect(player.heading('Lobby cancelled')).toBeVisible()))
    await oak.expectGps(0)
    await oak.shot('lobby-cancelled')
    await rowan.page.goto('/join')
    await rowan.join(code)
    await expect(rowan.page.getByText('This invite isn’t available.')).toBeVisible()

    // Another browser has no session for this seat.
    const stranger = await Player.open(browser, 'Stranger', '/match/' + lobbyId)
    players.push(stranger)
    await expect(stranger.page.getByText('Couldn’t restore your guest session.')).toBeVisible()
    await stranger.shot('no-session')
    expect(players.flatMap(player => player.errors)).toEqual([])
  } finally {
    await Promise.all(players.map(player => player.close()))
  }
})

// The commands answer an expired lobby differently: PHASE_CHANGED from Ready, NOT_MEMBER from Start.
for (const [action, code] of [['ready', 'PHASE_CHANGED'], ['start', 'NOT_MEMBER']] as const) {
  test(`an expired lobby closes for everyone when ${action} finds it first`, async ({ browser }) => {
    const elder = await Player.open(browser, 'Elder')
    const { lobbyId, code: joinCode } = await createLobby(elder, { rounds: [30] })
    const [fir, hazel] = await Promise.all([Player.open(browser, 'Fir', '/join'), Player.open(browser, 'Hazel', '/join')])
    const players = [elder, fir, hazel]
    try {
      await Promise.all([fir.join(joinCode), hazel.join(joinCode)])
      await Promise.all(players.map(player => player.ready()))
      if (action === 'ready') {
        await elder.button('Not ready').click()
        await expect(elder.button('I’m ready')).toBeEnabled()
      } else await expect(elder.button('Start game')).toBeEnabled()
      // Hold heartbeats, so that the command is what discovers the expiry.
      let release = () => {}
      const held = new Promise<void>(resolve => { release = resolve })
      await Promise.all(players.map(player => player.page.route('**/rpc/sync_v1', async route => {
        await held
        await route.continue().catch(() => {})
      })))
      expire(lobbyId)
      await elder.button(action === 'ready' ? 'I’m ready' : 'Start game').click()
      const command = action === 'ready' ? 'set_ready_v1' : 'start_match_v1'
      await expect.poll(() => elder.replies(command).at(-1)?.reply.code).toBe(code)
      release()
      for (const player of players) {
        await expect(player.heading('Lobby cancelled')).toBeVisible()
        await player.expectGps(0)
      }
    } finally {
      await Promise.all(players.map(player => player.close()))
    }
  })
}
