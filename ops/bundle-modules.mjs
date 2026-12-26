// Which source files may end up in a build. Used by the release build and by tests/app/bundle.test.ts.
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

const testOnly = /^(tests|ops)\/|src\/app\/Preview/
const diagnostics = /LocationDiagnostics|fieldMetrics/

/** Names that every source of positions has to use, and the only files that may contain them. */
const positionSources = [
  { name: /\bgeolocation\b/, allowed: ['src/location/browser.ts'] },
  { name: /\bfixId\b/, allowed: ['src/location/browser.ts', 'src/contracts/inputs.ts'] },
]
const wiring = 'src/app/game.ts'
const provider = 'src/location/browser.ts'

/** Collects the files of this project that a Vite build includes. Add `plugin` to the build, then read `files`. */
export function listModules(root) {
  const base = root.replaceAll('\\', '/').replace(/\/*$/, '/')
  const found = new Set()
  return {
    plugin: {
      name: 'list-modules',
      generateBundle(_, output) {
        for (const file of Object.values(output)) {
          if (file.type === 'chunk') Object.keys(file.modules).forEach(id => found.add(id.replaceAll('\\', '/')))
        }
      },
    },
    files: () => [...found].filter(id => id.startsWith(base) && !id.startsWith(base + 'node_modules/'))
      .map(id => id.slice(base.length).replace(/\?.*$/, '')),
  }
}

/**
 * Lists what must not be released. Only staging may contain the location diagnostics.
 * A simulated position would let a player cheat, so the app must take positions from the browser alone.
 */
export async function checkModules(files, {
  staging = false, root = '.', read = file => readFile(join(root, file), 'utf8'),
} = {}) {
  const problems = files.filter(file => testOnly.test(file) || (!staging && diagnostics.test(file)))
    .map(file => `${file} is for tests or diagnostics only.`)
  for (const file of [wiring, provider]) {
    if (!files.includes(file)) problems.push(`${file} is missing.`)
  }
  for (const file of files.filter(file => /^src\/.*\.[jt]sx?$/.test(file))) {
    const source = await read(file)
    for (const { name, allowed } of positionSources) {
      if (name.test(source) && !allowed.includes(file)) problems.push(`${file} is a second source of positions.`)
    }
    if (file !== wiring) continue
    const locations = source.replace(/^import .*$/gm, '').match(/\blocation\b.*/g) ?? []
    const imported = /^import \{ createBrowserLocationProvider \} from '\.\.\/location\/browser'$/m.test(source)
    if (!imported || locations.length !== 1 || locations[0] !== 'location: createBrowserLocationProvider(),') {
      problems.push(`${file} must set the location only to createBrowserLocationProvider().`)
    }
  }
  return [...new Set(problems)]
}
