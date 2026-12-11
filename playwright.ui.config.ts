import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './tests/e2e',
  testMatch: ['clipmaster.spec.ts', 'public-design.spec.ts', 'workspace-design.spec.ts'],
  outputDir: '/tmp/opencode/clipmaster-results',
  use: { baseURL: 'http://localhost:5173' },
  webServer: {
    command: 'npm run dev -- --host 0.0.0.0 --port 5173',
    url: 'http://localhost:5173',
    reuseExistingServer: true,
  },
})
