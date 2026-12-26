import type { RpcResponse } from '../contracts'
import type { TransportError } from '../transport'

export type ErrorCode = Extract<RpcResponse, { ok: false }>['code']
export type Situation = 'create' | 'join' | 'preview' | 'lobby' | 'ready' | 'start'

export const inviteUnavailable =
  'This invite isn’t available. Check the code, or ask the leader for a new invite.'

const messages: Record<ErrorCode, string> = {
  INVALID_INPUT: 'The server didn’t accept those details. Check the highlighted values and try again.',
  INVITE_UNAVAILABLE: inviteUnavailable,
  NAME_TAKEN: 'Someone in this lobby already uses that name. Choose another.',
  NOT_MEMBER: 'You’re no longer in this lobby.',
  FORBIDDEN: 'You don’t have permission to do that. The leader may have changed.',
  STALE_VERSION: 'The lobby changed before that was saved. Showing the latest version; check it and try again.',
  NOT_READY: 'Not everyone is ready yet.',
  PHASE_CHANGED: 'The game moved on. Showing the latest state.',
  RATE_LIMITED: 'Too many attempts.',
  CAPACITY_REACHED: 'There’s no room right now.',
  REQUEST_CONFLICT: 'That request clashed with an earlier one. Try again.',
}

const overrides: Partial<Record<Situation, Partial<Record<ErrorCode, string>>>> = {
  lobby: {
    INVITE_UNAVAILABLE: 'Couldn’t create a new invite. Try again.',
  },
  create: {
    FORBIDDEN: 'You can’t create a lobby right now. Leave or finish your current lobby first.',
    CAPACITY_REACHED: 'HomieRun can’t open another lobby right now.',
  },
  join: {
    FORBIDDEN: 'You can’t join right now. Leave or finish your current lobby first.',
    CAPACITY_REACHED: 'This lobby is full. Ask the leader to make room, then try again.',
    PHASE_CHANGED: inviteUnavailable,
    NOT_MEMBER: inviteUnavailable,
  },
  ready: {
    NOT_READY: 'Your GPS reading wasn’t accepted. Stand inside the play area, wait for a new accurate reading, then try again.',
  },
  start: {
    NOT_READY: 'Can’t start yet. Everyone needs to be ready with a fresh GPS reading.',
    CAPACITY_REACHED: 'Too many games are running right now.',
  },
}

export function waitText(retryAfterMs: number) {
  const seconds = Math.max(1, Math.ceil(retryAfterMs / 1000))
  return `Try again in ${seconds} ${seconds === 1 ? 'second' : 'seconds'}.`
}

export function errorText(code: ErrorCode, situation: Situation, retryAfterMs?: number) {
  const text = overrides[situation]?.[code] ?? messages[code]
  return retryAfterMs === undefined ? text : `${text} ${waitText(retryAfterMs)}`
}

export function failureText(code: TransportError['code']) {
  return {
    NETWORK: 'Can’t reach the server. Check your connection, then try again.',
    SESSION: 'Couldn’t start or restore your guest session. Check your connection, then try again.',
    PROTOCOL: 'The server sent an unexpected reply. Try again, or reload the page.',
    SUPERSEDED: 'The lobby changed while that was in progress. Check it and try again.',
  }[code]
}
