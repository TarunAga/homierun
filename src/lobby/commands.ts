import type { RpcName, RpcRequest, RpcResponse, Transport } from '../contracts'
import { TransportError } from '../transport/session'

type Input<K extends RpcName> = RpcRequest<K>['input']
type Body<K extends RpcName> = Input<K> extends infer T ? T extends unknown ? Omit<T, 'requestId'> : never : never
export type Outcome<K extends RpcName> = { request: RpcRequest<K> } & (
  | { reply: RpcResponse, failure?: never }
  | { reply?: never, failure: TransportError['code'] }
)

/**
 * Keeps one request, with its requestId and random material, while its outcome is unknown
 * or the server asked us to wait. `key` names the player's intent.
 */
export function createCommandRunner(transport: Transport, createId: () => string = () => crypto.randomUUID()) {
  const held = new Map<string, unknown>()
  return {
    async run<K extends RpcName>(
      key: string, name: K, build: () => Body<K>, signal?: AbortSignal,
    ): Promise<Outcome<K>> {
      const id = name + ':' + key
      const request = (held.get(id) ?? { input: { ...build(), requestId: createId() } }) as RpcRequest<K>
      held.set(id, request)
      try {
        const reply = await transport.call(name, request, signal)
        // A withdrawn command must not be applied to the screen or retried.
        signal?.throwIfAborted()
        if (reply.ok || (reply.code !== 'RATE_LIMITED' && reply.code !== 'CAPACITY_REACHED')) held.delete(id)
        return { request, reply }
      } catch (error) {
        if (signal?.aborted) {
          held.delete(id)
          return { request, failure: 'SUPERSEDED' }
        }
        const failure = error instanceof TransportError ? error.code : 'NETWORK'
        // A superseded reply means the server answered. Anything else may be retried as is.
        if (failure === 'SUPERSEDED') held.delete(id)
        return { request, failure }
      }
    },
    forget(name: RpcName, keyStart = '') {
      for (const id of held.keys()) if (id.startsWith(name + ':' + keyStart)) held.delete(id)
    },
  }
}
export type CommandRunner = ReturnType<typeof createCommandRunner>
