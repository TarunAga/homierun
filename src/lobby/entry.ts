import type { Settings, Snapshot } from '../contracts'
import type { CommandRunner } from './commands'
import { createInvite, type InviteStore } from './invite'
import { errorText, failureText, type ErrorCode } from './messages'

export type Navigate = (path: string, options?: { replace?: boolean }) => void
export type EntryResult = { ok: true, lobbyId: string }
  | { ok: false, message: string, code?: ErrorCode, retryAfterMs?: number | undefined }

export function screenPath(snapshot: Pick<Snapshot, 'phase' | 'lobbyId'>) {
  const screen = snapshot.phase === 'waiting' || snapshot.phase === 'cancelled' ? 'lobby'
    : snapshot.phase === 'finished' ? 'results' : 'match'
  return `/${screen}/${snapshot.lobbyId}`
}

const unexpected = { ok: false, message: failureText('PROTOCOL') } as const

export async function createLobby(
  runner: CommandRunner, store: InviteStore, name: string, settings: Settings, makeInvite = createInvite,
): Promise<EntryResult> {
  const key = JSON.stringify([name, settings])
  for (let attempt = 1; ; attempt++) {
    const { request, reply, failure } = await runner.run(key, 'create_lobby_v1',
      () => ({ name, settings, ...makeInvite() }))
    if (failure) return { ok: false, message: failureText(failure) }
    if (reply.ok) {
      if (!reply.snapshot) return unexpected
      store.save(reply.snapshot.lobbyId, request.input)
      return { ok: true, lobbyId: reply.snapshot.lobbyId }
    }
    // A token or code collision: make new material, under a new requestId.
    const collision = reply.code === 'INVITE_UNAVAILABLE'
    if (!collision || attempt === 3) {
      return {
        ok: false, code: reply.code, retryAfterMs: reply.retryAfterMs,
        message: collision ? 'Couldn’t create an invite. Try again.' : errorText(reply.code, 'create', reply.retryAfterMs),
      }
    }
  }
}

export async function joinLobby(
  runner: CommandRunner, name: string, invite: { inviteToken: string } | { joinCode: string },
): Promise<EntryResult> {
  const { reply, failure } = await runner.run(JSON.stringify([name, invite]), 'join_lobby_v1',
    () => ({ name, ...invite }))
  if (failure) return { ok: false, message: failureText(failure) }
  if (!reply.ok) {
    const { code, retryAfterMs } = reply
    return { ok: false, code, retryAfterMs, message: errorText(code, 'join', retryAfterMs) }
  }
  return reply.snapshot ? { ok: true, lobbyId: reply.snapshot.lobbyId } : unexpected
}
