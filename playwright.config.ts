import { defineConfig } from '@playwright/test'

const baseURL = 'http://127.0.0.1:4173'
const outDir = 'node_modules/.homierun/offline'
export default defineConfig({
  testDir: 'tests/e2e',
  // The live suite needs a local database and has its own configuration.
  testIgnore: 'live/**',
  use: { baseURL, channel: process.env.PW_CHANNEL || 'chromium' },
  webServer: {
    // Built here without a game server, whatever .env.local says.
    command: `npx --no-install vite build --outDir ${outDir} --emptyOutDir && `
      + `npx --no-install vite preview --outDir ${outDir} --host 127.0.0.1 --port 4173 --strictPort`,
    url: baseURL,
    env: { VITE_APP_ENV: '', VITE_SUPABASE_URL: '', VITE_SUPABASE_PUBLISHABLE_KEY: '' },
  },
})
