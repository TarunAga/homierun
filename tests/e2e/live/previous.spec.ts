import { existsSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import { deal, outcomes } from './database'
import { createLobby, expectSealed, Player, start } from './players'

const folder = fileURLToPath(new URL('../../../node_modules/.homierun/previous', import.meta.url))
const types: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' }

/** Serves the earlier release like the real host: files by name, and the app for every other address. */
async function serve() {
  const server = createServer((request, response) => {
    const { pathname } = new URL(request.url!, 'http://localhost')
    const wanted = join(folder, pathname)
    const file = extname(pathname) && existsSync(wanted) ? wanted : join(folder, 'index.html')
    response.setHeader('Content-Type', types[extname(file)] ?? 'application/octet-stream')
    response.end(readFileSync(file))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return { server, port: String((server.address() as AddressInfo).port) }
}

/** From now on this phone gets the earlier release from the same address, as after a rollback. */
const rollBack = (player: Player, port: string) => player.context.route(url => url.port === '4233', route => {
  const url = new URL(route.request().url())
  url.port = port
  // Not `fulfill`: Chromium keeps a page without a real local server away from the local backend.
  return route.continue({ url: url.href })
})
const script = (player: Player) => player.page.evaluate(() =>
  document.querySelector<HTMLScriptElement>('script[type=module]')!.src)

test('a match survives a rollback of the app, on phones that reload and phones that do not', async ({ browser }) => {
  test.skip(!existsSync(join(folder, 'commit.txt')), 'Build an earlier client first with tests/e2e/live/previous.mjs')
  const { server, port } = await serve()
  const ash = await Player.open(browser, 'Ash')
  const { lobbyId, code } = await createLobby(ash, { rounds: [30, 30] })
  const [beech, clover] = await Promise.all([Player.open(browser, 'Beech', '/join'), Player.open(browser, 'Clover', '/join')])
  const players = [ash, beech, clover]
  try {
    await Promise.all([beech.join(code), clover.join(code)])
    await Promise.all(players.map(player => player.ready()))
    await start(ash, players)
    deal(lobbyId, ['Beech'])
    await Promise.all([ash.walkTo(60), clover.walkTo(-60)])
    await expect(ash.heading('Round 1 of 2')).toBeVisible({ timeout: 20_000 })

    const current = await script(ash)
    await Promise.all(players.map(player => rollBack(player, port)))
    // The leader and the tagger reload into the earlier release. The third phone keeps the page it has.
    await Promise.all([ash, beech].map(player => player.page.reload()))
    await Promise.all(players.map(player => expect(player.heading('Round 1 of 2')).toBeVisible()))
    const commit = readFileSync(join(folder, 'commit.txt'), 'utf8')
    test.info().annotations.push({ type: 'previous client', description: commit })
    // Equal names mean that nothing in the app changed since that commit.
    console.log(`Previous client ${commit.slice(0, 7)}: ${await script(ash) === current ? 'the same build' : 'a different build'}`)
    await Promise.all(players.map(player => player.expectGps(1)))

    await Promise.all(players.map(player => expect(player.heading('Taggers revealed')).toBeVisible({ timeout: 40_000 })))
    await expect(beech.heading('You are a tagger')).toBeVisible()
    await Promise.all(players.map(player => expect(player.heading('Hiders win')).toBeVisible({ timeout: 70_000 })))
    expect([...outcomes(lobbyId)].sort()).toEqual([['Ash', 'survived'], ['Clover', 'survived']])
    players.forEach(expectSealed)
    for (const player of players) {
      await player.expectGps(0)
      expect(player.signups()).toBe(1)
    }
    expect(players.flatMap(player => player.errors)).toEqual([])
  } finally {
    await Promise.all(players.map(player => player.close()))
    server.close()
  }
})
