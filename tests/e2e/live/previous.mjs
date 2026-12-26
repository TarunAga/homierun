// Builds the browser app of an earlier commit against the local stack, for previous.spec.ts.
// Usage, from the project root: node tests/e2e/live/previous.mjs <git ref>. Dependencies come from this checkout.
import { execFileSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadEnv } from 'vite'

const root = join(import.meta.dirname, '../../..')
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
const output = join(root, 'node_modules/.homierun/previous')
const source = join(root, 'test-results/previous-client')
rmSync(output, { recursive: true, force: true })
rmSync(source, { recursive: true, force: true })

let commit
try {
  commit = git('rev-parse', '--verify', '--end-of-options', `${process.argv[2] ?? ''}^{commit}`)
  // Before this file existed, no build could play against a server.
  git('cat-file', '-e', `${commit}:src/app/game.ts`)
} catch {
  console.log('NOT RUN: that commit has no complete client, so there is nothing to fall back to.')
  process.exit(0)
}

mkdirSync(source, { recursive: true })
execFileSync('git', ['archive', '--format=tar', '--output=test-results/previous-client/source.tar', commit], { cwd: root })
execFileSync('tar', ['-xf', 'source.tar'], { cwd: source })
const env = loadEnv('', root, 'VITE_')
execFileSync(process.execPath, [join(root, 'node_modules/vite/bin/vite.js'), 'build', '--outDir', output, '--emptyOutDir', '--logLevel', 'warn'], {
  cwd: source, env: { ...process.env, ...env, VITE_APP_ENV: 'production' }, stdio: 'inherit',
})
writeFileSync(join(output, 'commit.txt'), commit)
rmSync(source, { recursive: true, force: true })
console.log(`Built the client of ${commit.slice(0, 7)}.`)
