// Real guests, real rules and real deadlines against a local Supabase stack. Not part of `npm run test:e2e`.
import { fileURLToPath } from 'node:url'
import { defineConfig } from '@playwright/test'
import { loadEnv } from 'vite'

const root = fileURLToPath(new URL('../../..', import.meta.url))
const env = loadEnv('', root, 'VITE_')
const backend = env.VITE_SUPABASE_URL ?? ''
if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+\/?$/.test(backend) || !env.VITE_SUPABASE_PUBLISHABLE_KEY) {
  throw new Error('Set a local VITE_SUPABASE_URL and VITE_SUPABASE_PUBLISHABLE_KEY in .env.local. Hosted targets are refused.')
}

// Workers read the same settings.
process.env.VITE_SUPABASE_URL = backend.replace(/\/$/, '')
process.env.VITE_SUPABASE_PUBLISHABLE_KEY = env.VITE_SUPABASE_PUBLISHABLE_KEY

const baseURL = 'http://127.0.0.1:4233'
const outDir = 'node_modules/.homierun/live'
export default defineConfig({
  testDir: '.',
  outputDir: '../../../test-results/live',
  globalSetup: './setup.ts',
  reporter: [['list'], ['./reporter.ts']],
  projects: [
    { name: 'games', testIgnore: 'limit.spec.ts' },
    // Counts every running match on the server, so it goes last and alone.
    { name: 'limit', testMatch: 'limit.spec.ts', dependencies: ['games'] },
  ],
  // Real rounds last at least 30 seconds, so run the independent games side by side.
  fullyParallel: true,
  workers: 4,
  timeout: 240_000,
  expect: { timeout: 15_000 },
  use: {
    baseURL,
    // Name the button that never came, instead of running into the limit of the whole test.
    actionTimeout: 30_000,
    channel: process.env.PW_CHANNEL || 'chromium',
    viewport: { width: 390, height: 844 },
    trace: 'off',
  },
  webServer: {
    // The production bundle, pointed at the local stack.
    command: `npx --no-install vite build --outDir ${outDir} --emptyOutDir && `
      + `npx --no-install vite preview --outDir ${outDir} --host 127.0.0.1 --port 4233 --strictPort`,
    cwd: root,
    url: baseURL,
    env: { ...env, VITE_APP_ENV: 'production' },
  },
})
