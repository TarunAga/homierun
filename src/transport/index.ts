import {
  requestSchemas, responseSchema, type Fix, type RpcName, type RpcRequest, type RpcResponse, type Transport,
} from '../contracts'
import { createServerClock } from './clock'
import { createSession, TransportError, type GuestOptions } from './session'
import { createMonitor } from './monitor'

export { TransportError, type GuestOptions } from './session'
export type { WatchOptions } from './monitor'

function pause(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal?.throwIfAborted()
    const abort = () => {
      clearTimeout(timer)
      reject(signal?.reason)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', abort, { once: true })
  })
}

// One instance per app. The browser session is the only source of identity.
export function createGuestTransport(options: GuestOptions) {
  const token = createSession(options)
  const clock = createServerClock()
  const latest = new Map<string, { revision: number; start: number }>()
  const syncing = new Map<string, AbortSignal | null>()

  async function execute(name: RpcName, request: RpcRequest<RpcName>, signal?: AbortSignal): Promise<RpcResponse> {
    const parsed = requestSchemas[name].safeParse(request)
    if (!parsed.success) return { ok: false, code: 'INVALID_INPUT' }
    // Common fields of the validated request variants. Keep the full input on the wire.
    const input: {
      requestId: string
      lobbyId?: string | undefined
      knownRevision?: number | null
      fix?: Fix | undefined
      action?: string
    } = parsed.data.input
    const { lobbyId: lobby, fix, knownRevision } = input
    const create = name === 'create_lobby_v1' || name === 'join_lobby_v1' || name === 'preview_zones_v1'
    let jwt = await token(create)
    // Freeze the offset and command body across retries, including after a token refresh.
    const capturedAt = fix && clock.capture(fix.capturedAt)
    if (fix && !capturedAt && name === 'set_ready_v1') return { ok: false, code: 'NOT_READY' }
    const body = JSON.stringify({ input: fix
      ? { ...input, fix: capturedAt ? { ...fix, capturedAt } : undefined }
      : input })

    let refreshed = false
    let retries = 0
    while (true) {
      signal?.throwIfAborted()
      if (capturedAt && clock.nowMs() - Date.parse(capturedAt) > 10_000) {
        return { ok: false, code: 'NOT_READY' }
      }
      const start = performance.now()
      const timeout = AbortSignal.timeout(8_000)
      let response: Response | undefined
      try {
        response = await fetch(new URL('/rest/v1/rpc/' + name, options.url), {
          method: 'POST', body, cache: 'no-store', redirect: 'error',
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
          headers: {
            apikey: options.publishableKey, Authorization: 'Bearer ' + jwt,
            'Content-Type': 'application/json', 'Content-Profile': 'api',
          },
        })
      } catch {
        signal?.throwIfAborted()
      }
      signal?.throwIfAborted()
      if (response?.status === 401) {
        if (refreshed) throw new TransportError('SESSION')
        refreshed = true
        jwt = await token(false, jwt)
        continue
      }
      if (response?.status === 429) {
        const seconds = Number(response.headers.get('Retry-After'))
        const retryAfterMs = Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds * 1000) : 3000
        return { ok: false, code: 'RATE_LIMITED', retryAfterMs }
      }
      if (!response || response.status === 408 || response.status >= 500) {
        if (retries === 2) throw new TransportError('NETWORK')
        await pause(250 * 2 ** retries++ * (1 + Math.random()), signal)
        continue
      }
      if (!response.ok) throw new TransportError('PROTOCOL')
      const decoded = responseSchema.safeParse(await response.json().catch(() => null))
      signal?.throwIfAborted()
      if (!decoded.success) throw new TransportError('PROTOCOL')
      const reply = decoded.data
      if (!reply.ok) return reply

      const id = reply.snapshot?.lobbyId ?? lobby
      const unchanged = knownRevision != null && knownRevision === reply.revision
      const receipt = (input.action === 'leave' || input.action === 'cancel') && reply.revision === null
      if ((lobby && id !== lobby) ||
          ('preview' in reply) !== (name === 'preview_zones_v1') ||
          (!reply.snapshot && !unchanged && !receipt && !('preview' in reply))) {
        throw new TransportError('PROTOCOL')
      }
      if (id && reply.revision !== null) {
        const previous = latest.get(id)
        if ((previous && (reply.revision < previous.revision ||
          (reply.revision === previous.revision && start < previous.start))) ||
          (knownRevision != null && reply.revision < knownRevision)) {
          throw new TransportError('SUPERSEDED')
        }
        latest.set(id, { revision: reply.revision, start })
      }
      clock.observe(start, reply.serverNow)
      return reply
    }
  }

  const transport: Transport = {
    async ensureSession() { await token(true) },
    async call(name, request, signal) {
      signal?.throwIfAborted()
      const input = request?.input
      if (!input || typeof input !== 'object' || !Object.hasOwn(requestSchemas, name)) {
        return { ok: false, code: 'INVALID_INPUT' }
      }
      if (name !== 'sync_v1' || !('lobbyId' in input) || !input.lobbyId) {
        return execute(name, request, signal)
      }
      const id = input.lobbyId
      if (syncing.has(id) && !syncing.get(id)?.aborted) throw new TransportError('SUPERSEDED')
      syncing.set(id, signal ?? null)
      try {
        return await execute(name, request, signal)
      } finally {
        if (syncing.get(id) === (signal ?? null)) syncing.delete(id)
      }
    },
  }
  return { ...transport, nowMs: clock.nowMs, watchLobby: createMonitor(transport, clock.nowMs) }
}
