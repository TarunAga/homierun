import { defineConfig } from '@playwright/test'
import { fileURLToPath } from 'node:url'

const baseURL = 'http://127.0.0.1:4203'
export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.ts',
  outputDir: '../../test-results/match-ui',
  timeout: 45_000,
  expect: { timeout: 10_000 },
  use: {
    baseURL,
    channel: process.env.PW_CHANNEL || 'chromium',
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    launchOptions: { args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] },
  },
  webServer: {
    command: 'npx --no-install vite --config tests/match-ui/harness/vite.config.ts '
      + '--host 127.0.0.1 --port 4203 --strictPort',
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    url: baseURL,
  },
})
