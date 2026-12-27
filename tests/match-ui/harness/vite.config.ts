import react from '@vitejs/plugin-react'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'

// Test-only page. The production build starts from the root index.html and never reaches this.
const here = fileURLToPath(new URL('.', import.meta.url))
export default defineConfig({
  root: here,
  envDir: here,
  plugins: [react()],
  server: { fs: { allow: [fileURLToPath(new URL('../../..', import.meta.url))] } },
})
