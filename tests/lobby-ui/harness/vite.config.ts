import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

const path = (value: string) => fileURLToPath(new URL(value, import.meta.url))

export default defineConfig({
  root: path('.'),
  cacheDir: path('../../../node_modules/.vite-lobby-harness'),
  plugins: [react()],
  optimizeDeps: { include: ['react', 'react-dom/client', 'react-router', 'zod', 'qrcode', 'maplibre-gl'] },
  server: { host: '127.0.0.1', port: 4193, strictPort: true, fs: { allow: [path('../../..')] } },
})
