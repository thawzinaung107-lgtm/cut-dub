import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

const apiTarget = process.env.CAPDUB_API_TARGET ?? 'http://127.0.0.1:3001'

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    watch: { ignored: ['**/var/**', '**/test-results/**', '**/playwright-report/**'] },
    proxy: { '/api': apiTarget, '/health': apiTarget },
  },
})
