// Read "label, expected phase, JSON reply" lines from stdin and check each reply
// against the browser's own schema. Called by local.py from the project root.
import { createInterface } from 'node:readline'
import { runnerImport } from 'vite'

const { module } = await runnerImport('./src/contracts/responses.ts', { configFile: false, logLevel: 'error' })
const accepts = value => module.responseSchema.safeParse(value).success
let checked = 0
const failures = []
for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue
  const [label, phase, json] = line.split('\t')
  const reply = JSON.parse(json)
  const actual = reply.ok ? reply.snapshot?.phase ?? 'unchanged' : reply.code
  if (actual !== phase || !accepts(reply)) failures.push(`${label}: expected a valid ${phase} reply, got ${actual}`)
  const sealed = phase === 'dispersal' || phase === 'cancelled' || (phase === 'active' && reply.snapshot.roundIndex === 1)
  if (sealed) {
    // Prove the schema would have caught a leak in this very reply.
    const leak = structuredClone(reply)
    leak.snapshot.roster[0].role = 'hider'
    if (accepts(leak)) failures.push(`${label}: schema accepted a leaked role`)
  }
  checked++
}
if (failures.length || !checked) {
  console.error(failures.join('\n') || 'No replies received')
  process.exit(1)
}
console.log(`${checked} database replies match the v1 schema`)
