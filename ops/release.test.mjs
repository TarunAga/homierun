import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { checkModules } from './bundle-modules.mjs'
import { checkDatabaseUrl, releaseConfig } from './release-config.mjs'
import { pendingMigrations } from './migrations.mjs'
import { smoke } from './smoke.mjs'

const stagingRef = 'stagingaaaaaaaaaaaaa'
const productionRef = 'productionbbbbbbbbbb'
const env = {
  RELEASE_TARGET: 'staging',
  RELEASE_SHA: 'a'.repeat(40),
  VITE_APP_ENV: 'staging',
  VITE_SUPABASE_URL: `https://${stagingRef}.supabase.co`,
  VITE_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_synthetic',
  VITE_MAPTILER_KEY: 'synthetic-map-key',
  VITE_TURNSTILE_SITE_KEY: 'synthetic-captcha-key',
  STAGING_PROJECT_REF: stagingRef,
  PRODUCTION_PROJECT_REF: productionRef,
  STAGING_ORIGIN: 'https://homierun-staging.example.workers.dev',
  PRODUCTION_ORIGIN: 'https://homierun-production.example.workers.dev',
}

test('isolates public build configuration', () => {
  assert.equal(releaseConfig(env).active.ref, stagingRef)
  assert.equal(releaseConfig({
    ...env,
    RELEASE_TARGET: 'production',
    VITE_APP_ENV: 'production',
    VITE_SUPABASE_URL: `https://${productionRef}.supabase.co`,
  }).active.ref, productionRef)
  for (const overrides of [
    { VITE_APP_ENV: 'production' },
    { PRODUCTION_PROJECT_REF: stagingRef },
    { STAGING_ORIGIN: env.PRODUCTION_ORIGIN },
    { VITE_SUPABASE_URL: `https://${productionRef}.supabase.co` },
    { VITE_SUPABASE_PUBLISHABLE_KEY: 'sb_secret_synthetic' },
    { VITE_UNKNOWN: 'other' },
    { RELEASE_TARGET: 'preview' },
  ]) {
    assert.throws(() => releaseConfig({ ...env, ...overrides }))
  }
})

test('rejects database URLs without the matching project and verified TLS', () => {
  const direct = `postgresql://postgres:synthetic@db.${stagingRef}.supabase.co:5432/postgres?sslmode=verify-full`
  const pooler = `postgresql://postgres.${stagingRef}:synthetic@aws-0-ap-south-1.pooler.supabase.com:5432/postgres?sslmode=verify-full`
  for (const url of [direct, pooler]) assert.doesNotThrow(() => checkDatabaseUrl(url, stagingRef))
  for (const url of [
    direct.replace(stagingRef, productionRef),
    direct.replace('verify-full', 'require'),
    pooler.replace(stagingRef, productionRef),
    pooler.replace(':5432', ':6543'),
    pooler.replace('pooler.supabase.com', 'pooler.supabase.com.example.net'),
    pooler.replace('postgres?', 'private?'),
    pooler.replace('verify-full', 'verify-full&sslmode=disable'),
  ]) {
    assert.throws(() => checkDatabaseUrl(url, stagingRef))
  }
})

test('requires matching chronological migration history', () => {
  const first = '20261215000001'
  const second = '20261215000002'
  const output = (...migrations) => JSON.stringify({ migrations })
  const applied = { local: first, remote: first }
  const pending = { local: second, remote: '' }
  assert.deepEqual(pendingMigrations(output(), []), [])
  assert.deepEqual(pendingMigrations(output(applied, pending), [first, second]), [second])
  assert.deepEqual(pendingMigrations(output(applied), [first]), [])
  assert.throws(() => pendingMigrations('Network error', []))
  assert.throws(() => pendingMigrations('{}', []))
  assert.throws(() => pendingMigrations(output({ local: '', remote: first }), []))
  assert.throws(() => pendingMigrations(output({ ...applied, remote: '' }, { ...pending, remote: second }), [first, second]))
  assert.throws(() => pendingMigrations(output(), [first]))
})

test('a build takes positions only from the browser', async () => {
  const wiring = await readFile('src/app/game.ts', 'utf8')
  const files = ['src/app/game.ts', 'src/location/browser.ts', 'src/contracts/inputs.ts']
  const check = (sources = {}, options = {}) => checkModules([...new Set([...files, ...Object.keys(sources)])], {
    ...options, read: async file => sources[file] ?? readFile(file, 'utf8'),
  })
  const real = 'location: createBrowserLocationProvider(),'
  assert.ok(wiring.includes(real))
  assert.deepEqual(await check(), [])

  const simulated = value => ({ 'src/app/game.ts': wiring.replace(real, value) })
  for (const sources of [
    // Chosen by a link, a build variable or a later line.
    simulated("location: new URLSearchParams(location.search).has('gps') ? createWalk() : createBrowserLocationProvider(),"),
    simulated('location: import.meta.env.VITE_WALK ? createWalk() : createBrowserLocationProvider(),'),
    simulated('location: createWalk(),'),
    simulated(`${real}\n    ...(walk && { location: walk }),`),
    { 'src/app/game.ts': wiring.replace('../location/browser', './walk') },
    // Added elsewhere, as a provider or in place of the browser's own.
    { 'src/lobby/walk.ts': 'export const walk = { start(fix) { fix({ fixId: crypto.randomUUID(), lat: 0, lng: 0 }) } }' },
    { 'src/app/walk.ts': "Object.defineProperty(navigator, 'geolocation', { value: walk })" },
    { 'tests/fixtures/time.ts': '' },
    { 'src/app/Preview.tsx': '' },
  ]) {
    assert.notDeepEqual(await check(sources), [], Object.values(sources)[0])
    assert.notDeepEqual(await check(sources, { staging: true }), [])
  }
  assert.notDeepEqual(await checkModules(['src/app/game.ts']), [])
  assert.notDeepEqual(await check({ 'src/location/LocationDiagnostics.tsx': '' }), [])
  assert.deepEqual(await check({ 'src/location/LocationDiagnostics.tsx': '' }, { staging: true }), [])
})

test('protected deployment credentials are rejected before building', () => {
  assert.throws(() => execFileSync(process.execPath, ['ops/release-config.mjs', 'build'], {
    env: { ...process.env, ...env, SUPABASE_DB_URL: 'synthetic' },
    stdio: 'pipe',
  }), /Build the frontend in a step without deployment credentials/)
})

test('builds and serves both targets through local Wrangler', {
  skip: process.env.RUN_WRANGLER_DRY_RUN !== '1',
  timeout: 120_000,
}, async () => {
  const { unstable_startWorker } = await import('wrangler')
  for (const target of ['staging', 'production']) {
    const targetEnv = {
      ...env,
      RELEASE_TARGET: target,
      VITE_APP_ENV: target,
      VITE_SUPABASE_URL: `https://${target === 'staging' ? stagingRef : productionRef}.supabase.co`,
      WRANGLER_SEND_METRICS: 'false',
    }
    // Pass only synthetic configuration and the process variables needed by the runtime.
    for (const key of ['PATH', 'SystemRoot', 'TEMP', 'TMP', 'USERPROFILE', 'HOME', 'LOCALAPPDATA']) {
      if (process.env[key]) targetEnv[key] = process.env[key]
    }
    execFileSync(process.execPath, ['ops/release-config.mjs', 'build'], { env: targetEnv, stdio: 'inherit' })
    execFileSync(process.execPath, [
      fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js', import.meta.url)),
      'deploy', '--env', target, '--dry-run', '--no-autoconfig',
    ], { env: targetEnv, stdio: 'inherit' })
    const worker = await unstable_startWorker({
      config: 'wrangler.jsonc',
      env: target,
      envFiles: [],
      sendMetrics: false,
      dev: { server: { hostname: '127.0.0.1', port: 0 }, persist: false },
    })
    try {
      const manifest = JSON.parse(await readFile('dist/release.json', 'utf8'))
      assert.equal(manifest.target, target)
      assert.equal(manifest.supabaseProjectRef, target === 'staging' ? stagingRef : productionRef)
      await smoke(await worker.url, manifest, target === 'staging' ? productionRef : stagingRef)
    } finally {
      await worker.dispose()
    }
  }
})
