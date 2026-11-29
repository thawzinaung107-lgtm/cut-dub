import { join } from 'node:path'
import { defineConfig } from '@playwright/test'

if (!process.env.DATABASE_URL || !new URL(process.env.DATABASE_URL).pathname.endsWith('_e2e_test')) throw new Error('Playwright requires an isolated _e2e_test database')
// Per-invocation artifact directories. The HTML report must not be nested inside Playwright's own
// outputDir: that is a configuration error, not a runtime one.
const runRoot = join(process.cwd(), 'test-results', String(process.pid))
const runArtifacts = join(runRoot, 'artifacts')
export default defineConfig({
  testDir: './tests/e2e', outputDir: runArtifacts, timeout: 45000, expect: { timeout: 12000 }, workers: 1, fullyParallel: false,
  reporter: [['list'], ['html', { open: 'never', outputFolder: join(runRoot, 'html') }]],
  use: { baseURL: 'http://127.0.0.1:5183', trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  projects: [
    { name: 'desktop', use: { viewport: { width: 1440, height: 900 } } },
    { name: 'laptop', use: { viewport: { width: 1280, height: 720 } } },
    { name: 'tablet-landscape', use: { viewport: { width: 1024, height: 768 } } },
    { name: 'tablet', use: { viewport: { width: 768, height: 800 } } },
    { name: 'mobile', use: { viewport: { width: 390, height: 844 } } },
    { name: 'small-mobile', use: { viewport: { width: 360, height: 740 } } },
  ],
  webServer: [
    { command: 'npm run start:api', url: 'http://127.0.0.1:3003/health/ready', reuseExistingServer: false, env: { API_PORT: '3003', API_HOST: '127.0.0.1', NODE_ENV: 'test', MAIL_DIR: 'var/phase2c-mail', PUBLIC_APP_URL: 'http://127.0.0.1:5183', FRONTEND_ORIGIN: 'http://127.0.0.1:5183' } },
    { command: process.env.CAPDUB_E2E_BUILD ? `npx vite preview --host 127.0.0.1 --port 5183 --strictPort --outDir ${JSON.stringify(process.env.CAPDUB_E2E_BUILD)}` : 'npx vite --host 127.0.0.1 --port 5183 --strictPort', url: 'http://127.0.0.1:5183', reuseExistingServer: false, env: { CAPDUB_API_TARGET: 'http://127.0.0.1:3003' } },
  ],
})
