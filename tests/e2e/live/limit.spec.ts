import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { limitMatches, liveMatches, outlive } from './database'
import { createLobby, Player, start } from './players'

const url = process.env.VITE_SUPABASE_URL!, key = process.env.VITE_SUPABASE_PUBLISHABLE_KEY!

/** Three guests without a browser start a match, which takes the only place on the server. */
async function takeThePlace() {
  const post = async (path: string, body: unknown, token?: string) => {
    const response = await fetch(url + path, { method: 'POST', body: JSON.stringify(body), headers: {
      apikey: key, 'Content-Type': 'application/json', 'Content-Profile': 'api', ...(token && { Authorization: 'Bearer ' + token }),
    } })
    return response.json()
  }
  const tokens: string[] = []
  for (let i = 0; i < 3; i++) tokens.push((await post('/auth/v1/signup', {})).access_token)
  const call = async (guest: number, name: string, input: object) => {
    const reply = await post('/rest/v1/rpc/' + name, { input: { requestId: randomUUID(), ...input } }, tokens[guest])
    expect(reply, name).toMatchObject({ ok: true })
    return reply.snapshot
  }
  const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  const joinCode = Array.from({ length: 8 }, () => letters[Math.floor(Math.random() * 32)]).join('')
  const { lobbyId } = await call(0, 'create_lobby_v1', { name: 'First', joinCode, inviteToken: randomUUID().replaceAll('-', ''), settings: {
    center: { lat: 0, lng: 0 }, startRadiusM: 100, shrinkPct: 5, catchM: 15, taggerCount: 1, dispersalSeconds: 900, roundSeconds: [30],
  } })
  await call(1, 'join_lobby_v1', { name: 'Second', joinCode })
  await call(2, 'join_lobby_v1', { name: 'Third', joinCode })
  const lobby = { lobbyId, settingsVersion: 1 }
  let revision = 0
  for (const guest of [0, 1, 2]) {
    ({ revision } = await call(guest, 'set_ready_v1', { ...lobby, ready: true,
      fix: { fixId: randomUUID(), lat: 0, lng: 0, accuracyM: 5, capturedAt: new Date().toISOString() } }))
  }
  await call(0, 'start_match_v1', { ...lobby, expectedRevision: revision })
  return lobbyId as string
}

test('the real limit of one match holds a second game back, and lets it start once the first is over', async ({ browser }) => {
  const ash = await Player.open(browser, 'Ash')
  const players = [ash]
  let first = ''
  try {
    // Games of an earlier run count until their last deadline.
    await expect.poll(liveMatches, { timeout: 120_000 }).toBe(0)
    limitMatches(1)
    first = await takeThePlace()

    const { code } = await createLobby(ash, { rounds: [30] })
    for (const name of ['Beech', 'Clover']) {
      const player = await Player.open(browser, name, '/join')
      players.push(player)
      await player.join(code)
    }
    await Promise.all(players.map(player => player.ready()))
    for (let attempt = 1; attempt <= 2; attempt++) {
      await expect(ash.button('Start game')).toBeEnabled({ timeout: 20_000 })
      await ash.button('Start game').click()
      await expect(ash.page.getByText('Too many games are running right now.')).toBeVisible()
      await expect(ash.button('Start game')).toBeDisabled()
      await expect.poll(() => ash.replies('start_match_v1').map(({ reply }) => reply.code)).toEqual(Array(attempt).fill('CAPACITY_REACHED'))
      expect(liveMatches()).toBe(1)
    }
    // Nobody lost anything by waiting.
    await expect(ash.page.getByText('✓ Ready')).toHaveCount(3)

    outlive(first)
    first = ''
    await expect(ash.button('Start game')).toBeEnabled({ timeout: 20_000 })
    await start(ash, players)
    const starts = ash.replies('start_match_v1')
    expect(starts.at(-1)!.reply.ok).toBe(true)
    expect(liveMatches()).toBe(1)
    expect(players.flatMap(player => player.errors)).toEqual([])
  } finally {
    if (first) outlive(first)
    limitMatches(100)
    await Promise.all(players.map(player => player.close()))
  }
})
