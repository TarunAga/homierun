import { fileURLToPath } from 'node:url'
import { defineConfig } from '@playwright/test'

const baseURL = 'http://127.0.0.1:4193'
export default defineConfig({
  testDir: '.',
  testMatch: 'screens.spec.ts',
  outputDir: '../../test-results/lobby-ui',
  timeout: 45_000,
  expect: { timeout: 10_000 },
  use: {
    baseURL,
    channel: process.env.PW_CHANNEL || 'chromium',
    viewport: { width: 390, height: 844 },
  },
  webServer: {
    command: 'npx --no-install vite --config tests/lobby-ui/harness/vite.config.ts',
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    url: baseURL,
  },
})
