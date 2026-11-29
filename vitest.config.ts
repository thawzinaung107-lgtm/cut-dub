import { defineConfig } from 'vitest/config'

// Every unit/integration test lives under tests/; browser specs remain Playwright-owned.
export default defineConfig({ test: { include: ['tests/**/*.test.ts'], exclude: ['tests/e2e/**'], fileParallelism: false, maxWorkers: 1, testTimeout: 30000, hookTimeout: 30000 } })
