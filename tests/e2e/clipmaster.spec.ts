import { test, expect } from '@playwright/test'

// These UI checks deliberately mock APIs; backend contracts have separate coverage.
for (const locale of ['en', 'my'] as const) {
  for (const width of [390, 1440]) {
    test(`Clipmaster dashboard ${locale} at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 })
      await page.route('**/api/**', async (route) => {
        const path = new URL(route.request().url()).pathname
        const user = { id: '11111111-1111-4111-8111-111111111111', email: 'test@example.com', displayName: 'Test', emailVerified: true, roles: ['user'], locale }
        if (path.endsWith('/auth/me')) return route.fulfill({ json: { user } })
        if (path.endsWith('/preferences')) return route.fulfill({ json: { locale, tourVersion: 999, tourCompletedAt: '2026-01-01' } })
        if (path.endsWith('/projects')) return route.fulfill({ json: { projects: ['movie_recap', 'subtitles', 'voice_dubbing'].map((type, index) => ({ id: `22222222-2222-4222-8222-22222222222${index}`, ownerId: user.id, title: `Project ${index + 1}`, description: null, type, status: 'draft', revision: 1, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', lastOpenedAt: null, archivedAt: null, deletedAt: null })), total: 3, page: 1, pageSize: 12 } })
        return route.fulfill({ status: 404, json: { error: 'NOT_FOUND' } })
      })
      await page.goto('http://localhost:5173/')
      await expect(page.locator('.pd-project-card')).toHaveCount(3)
      await expect(page.locator('.capdub-brand-mark svg')).toHaveCount(1)
      await page.evaluate(() => document.fonts.ready)
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
      expect(await page.locator('.pd-dashboard').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
      await page.locator('.pd-layout-switch button').nth(1).click()
      await expect(page.locator('.pd-dashboard')).toHaveAttribute('data-layout', 'list')
      await expect(page.locator('.pd-layout-switch button').nth(1)).toHaveAttribute('aria-pressed', 'true')
      await page.locator('.pd-layout-switch button').first().click()
      await page.locator('.pd-library').scrollIntoViewIfNeeded()
      await page.screenshot({ path: `/tmp/opencode/clipmaster-${locale}-${width}.png`, fullPage: true })
      await page.locator('.pd-project-actions summary').first().click()
      await page.locator('.pd-menu button').first().click()
      await expect(page.locator('.pd-dialog')).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(page.locator('.pd-dialog')).toHaveCount(0)
    })
  }
}
