// Real guests over HTTP against a local Supabase stack. Not part of `npm run test:api`.
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const root = fileURLToPath(new URL('../../..', import.meta.url))
export default defineConfig({
  root,
  test: {
    include: ['tests/api/live/**/*.live.ts'],
    globalSetup: 'tests/api/live/setup.ts',
    // Tests count the requests waiting for a lock and share the admission limit.
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
})
