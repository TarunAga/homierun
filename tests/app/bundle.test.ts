import { readdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { build } from 'vite'
import { checkModules, listModules } from '../../ops/bundle-modules.mjs'
import markers from '../../ops/production-markers.json' with { type: 'json' }

const root = join(import.meta.dirname, '../..')
const output = join(root, 'node_modules/.homierun/bundle-check')
const variables = ['VITE_APP_ENV', 'VITE_SUPABASE_URL', 'VITE_SUPABASE_PUBLISHABLE_KEY', 'VITE_TURNSTILE_SITE_KEY', 'VITE_MAPTILER_KEY']
const server = {
  VITE_SUPABASE_URL: 'https://project.example.test', VITE_SUPABASE_PUBLISHABLE_KEY: 'synthetic',
  VITE_TURNSTILE_SITE_KEY: 'synthetic', VITE_MAPTILER_KEY: 'synthetic',
}

/** Builds with exactly these public settings and reports what ended up in the output. */
async function bundle(name: string, env: Record<string, string>) {
  const before = Object.fromEntries(variables.map(key => [key, process.env[key]]))
  for (const key of variables) process.env[key] = env[key] ?? ''
  const outDir = join(output, name)
  const modules = listModules(root)
  try {
    await build({
      root, envDir: false, mode: 'production', logLevel: 'error', build: { outDir, emptyOutDir: true },
      plugins: [modules.plugin],
    })
  } finally {
    for (const key of variables) {
      if (before[key] === undefined) delete process.env[key]
      else process.env[key] = before[key]
    }
  }
  const files = (await readdir(outDir, { recursive: true, withFileTypes: true })).filter(file => file.isFile())
  const text = (await Promise.all(files.map(file => readFile(join(file.parentPath, file.name), 'utf8')))).join('\n')
  return {
    names: files.map(file => file.name).join(' '),
    found: markers.filter(marker => text.includes(marker.text)).map(marker => marker.text),
    local: modules.files(),
  }
}

type Bundle = Awaited<ReturnType<typeof bundle>>

describe('what a build contains', () => {
  const built = {} as Record<'production' | 'local' | 'broken' | 'staging' | 'offline', Bundle>
  beforeAll(async () => {
    built.production = await bundle('production', { ...server, VITE_APP_ENV: 'production' })
    built.local = await bundle('local', server)
    built.broken = await bundle('broken', { VITE_APP_ENV: 'production' })
    built.staging = await bundle('staging', { ...server, VITE_APP_ENV: 'staging' })
    built.offline = await bundle('offline', {})
  }, 120_000)
  afterAll(() => rm(output, { recursive: true, force: true }))

  it.each(['production', 'local', 'broken'] as const)('keeps test screens, fixtures and simulators out of the %s build', async name => {
    const { found, local, names } = built[name]
    expect(found).toEqual([])
    expect(await checkModules(local, { root })).toEqual([])
    expect(names).not.toMatch(/Preview|Diagnostics|park/)
    expect(local).toContain('src/app/main.tsx')
    expect(local).toContain('src/match/MatchScreen.tsx')
  })

  it('would notice them', async () => {
    expect(built.staging.found).toEqual(['/diagnostics/location', 'Location field diagnostics'])
    expect(await checkModules(built.staging.local, { root, staging: true })).toEqual([])
    expect((await checkModules(built.staging.local, { root })).join()).toContain('LocationDiagnostics')
    expect((await checkModules(built.offline.local, { root })).join()).toContain('Preview')
    expect(built.offline.found).toEqual(['Game preview', 'Explore the rounds'])
    for (const marker of markers) {
      expect(await readFile(join(root, marker.source), 'utf8'), marker.source).toContain(marker.text)
    }
  })
})
