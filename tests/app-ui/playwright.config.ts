import { fileURLToPath } from 'node:url'
import { defineConfig } from '@playwright/test'

const baseURL = 'http://127.0.0.1:4223'
const outDir = 'node_modules/.homierun/app-ui'
export default defineConfig({
  testDir: '.',
  outputDir: '../../test-results/app-ui',
  timeout: 45_000,
  expect: { timeout: 10_000 },
  use: {
    baseURL,
    channel: process.env.PW_CHANNEL || 'chromium',
    viewport: { width: 390, height: 844 },
    launchOptions: { args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] },
  },
  webServer: {
    // The production app with synthetic hosted settings. The tests answer every request themselves.
    command: `npx --no-install vite build --outDir ${outDir} --emptyOutDir && `
      + `npx --no-install vite preview --outDir ${outDir} --host 127.0.0.1 --port 4223 --strictPort`,
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    url: baseURL,
    env: {
      VITE_APP_ENV: 'production', VITE_SUPABASE_URL: 'https://project.example.test',
      VITE_SUPABASE_PUBLISHABLE_KEY: 'synthetic-key', VITE_TURNSTILE_SITE_KEY: 'synthetic-site', VITE_MAPTILER_KEY: 'synthetic-map',
    },
  },
})
