// Load tests for T12. Usage: npm run test:load -- smoke | trial | full [--lobbies 5] [--seed 1] [--target staging]
// The safety rules are in tests/load/target.ts. Without a mode nothing runs.
import { runnerImport } from 'vite'

process.chdir(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))

/** The simulated phones run the shipped transport. Only its session comes from the runner. */
const session = {
  name: 'load-session',
  enforce: 'pre',
  resolveId(source, importer) {
    if (source === './session' && /\/src\/transport\/(index|monitor)\.ts$/.test(importer?.replaceAll('\\', '/') ?? '')) {
      return this.resolve('/tests/load/session.ts', undefined, { skipSelf: true })
    }
  },
}

try {
  const { module } = await runnerImport('./tests/load/run.ts',
    { configFile: false, envFile: false, logLevel: 'error', plugins: [session] })
  process.exitCode = await module.main(process.argv.slice(2))
} catch (error) {
  // A refusal has no stack worth reading, and nothing has been sent yet.
  console.error(`Load test refused or failed: ${error instanceof Error ? error.message : error}`)
  process.exitCode = 2
}
// Idle connections would keep the process open.
setTimeout(() => process.exit(), 1000).unref()
