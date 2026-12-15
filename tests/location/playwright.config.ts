import { defineConfig } from '@playwright/test'

const baseURL = 'http://127.0.0.1:4183'
export default defineConfig({
  testDir: '.',
  testMatch: 'diagnostics.spec.ts',
  timeout: 45_000,
  expect: { timeout: 15_000 },
  use: {
    baseURL,
    channel: process.env.PW_CHANNEL || 'chromium',
    viewport: { width: 390, height: 844 },
    launchOptions: { args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] },
  },
  webServer: {
    command: 'npm run preview -- --host 127.0.0.1 --port 4183 --strictPort',
    url: baseURL,
  },
})
