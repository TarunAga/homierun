import type { RpcResponse, Snapshot } from '../../src/contracts'

/** The success shape the real transport accepts for commands: a full snapshot that matches its envelope. */
export const commandReply = (
  snapshot: Snapshot, serverNow: string, tracking: 'good' | 'off' | null = null,
): RpcResponse => ({
  ok: true, serverNow, revision: snapshot.revision, deadline: snapshot.deadline, tracking, snapshot,
})
