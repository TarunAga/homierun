import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { responseSchema } from '../../src/contracts'
import { createGuestTransport } from '../../src/transport'
import { leaveReceipt, snapshots, unchangedSync } from '../fixtures/snapshots'
import { commandReply } from './replies'

vi.mock('@supabase/supabase-js', () => ({ createClient: () => ({ auth: {
  getSession: async () => ({ data: { session: { access_token: 'guest' } }, error: null }),
} }) }))

const { lobbyId } = snapshots.sealed
const http = vi.fn<typeof fetch>()
beforeEach(() => { vi.stubGlobal('fetch', http) })
afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetAllMocks()
})

function stop(reply: unknown) {
  http.mockResolvedValueOnce(Response.json(reply))
  return createGuestTransport({ url: 'https://project.example.test', publishableKey: 'fixture' })
    .call('stop_tracking_v1', { input: { lobbyId, requestId: crypto.randomUUID() } })
}

// W09 has to answer stop_tracking_v1 with the full snapshot. The harness uses the same builder.
it.each(['waiting', 'dispersal', 'sealed', 'intermission', 'active'] as const)(
  'accepts a full %s snapshot as the reply to stop_tracking_v1', async phase => {
    const reply = commandReply(snapshots[phase], '2026-12-15T10:01:00.000Z', 'off')
    expect(await stop(reply)).toEqual(reply)
  })

it.each([['receipt', leaveReceipt], ['unchanged revision', unchangedSync]])(
  'rejects a bare %s even though the response schema allows it', async (_name, reply) => {
    expect(responseSchema.safeParse(reply).success).toBe(true)
    await expect(stop(reply)).rejects.toMatchObject({ code: 'PROTOCOL' })
  })
