import { test, expect } from '@playwright/test'
import { readFileSync } from 'node:fs'

const en = JSON.parse(readFileSync(new URL('../../src/locales/en/auth.json', import.meta.url), 'utf8')) as Record<string, string>
const my = JSON.parse(readFileSync(new URL('../../src/locales/my/auth.json', import.meta.url), 'utf8')) as Record<string, string>

for (const locale of ['en', 'my'] as const) {
  for (const width of [390, 1440]) {
    test(`Public design and auth flows ${locale} at ${width}px`, async ({ page }) => {
      const copy = locale === 'en' ? en : my
      const common = JSON.parse(readFileSync(new URL(`../../src/locales/${locale}/common.json`, import.meta.url), 'utf8')) as { errors: Record<string, string> }
      const requests: { path: string; body: unknown }[] = []
      await page.setViewportSize({ width, height: 932 })
      await page.addInitScript((value) => localStorage.setItem('capdub_locale', value), locale)
      await page.route('**/api/**', async (route) => {
        const path = new URL(route.request().url()).pathname
        if (path.endsWith('/auth/me')) return route.fulfill({ status: 401, json: { error: 'UNAUTHENTICATED' } })
        requests.push({ path, body: route.request().postDataJSON() })
        if (path.endsWith('/auth/login')) return route.fulfill({ status: 401, json: { error: 'INVALID_CREDENTIALS' } })
        return route.fulfill({ json: { status: 'ok' } })
      })
      await page.goto('/')
      await expect(page.locator('.home-hero-art img')).toBeVisible()
      expect(await page.locator('.home-hero-art img').evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
      await page.evaluate(() => document.fonts.ready)
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
      await page.screenshot({ path: `/tmp/opencode/home-${locale}-${width}.png`, fullPage: true })
      if (width < 900) {
        await page.locator('.home-menu-toggle').click()
        await expect(page.locator('#home-navigation')).toBeVisible()
      }
      await page.locator('#home-navigation').getByRole('button', { name: copy.signIn, exact: true }).click()
      await expect(page.locator('.auth-tabs button[aria-current]')).toHaveText(copy.signIn)
      await page.getByLabel(copy.email, { exact: true }).fill('creator@example.com')
      await page.getByLabel(copy.password, { exact: true }).fill('example-password-123')
      await page.getByRole('button', { name: copy.showPassword }).click()
      await expect(page.getByLabel(copy.password, { exact: true })).toHaveAttribute('type', 'text')
      await page.getByRole('button', { name: copy.hidePassword }).click()
      await page.locator('.auth-submit').click()
      await expect(page.getByRole('alert')).toHaveText(common.errors.INVALID_CREDENTIALS)
      expect(requests.at(-1)?.body).toEqual({ email: 'creator@example.com', password: 'example-password-123' })
      await page.screenshot({ path: `/tmp/opencode/sign-in-${locale}-${width}.png`, fullPage: true })
      await page.locator('.auth-tabs').getByRole('button', { name: copy.signUp, exact: true }).click()
      await expect(page.getByRole('alert')).toHaveCount(0)
      await expect(page.getByLabel(copy.password, { exact: true })).toHaveValue('')
      await page.getByLabel(copy.displayName, { exact: true }).fill('Creator')
      await page.getByLabel(copy.password, { exact: true }).fill('example-password-123')
      await page.locator('.auth-submit').click()
      await expect(page.getByRole('status')).toHaveText(copy.registrationSent)
      expect(requests.at(-1)?.body).toEqual({ email: 'creator@example.com', password: 'example-password-123', displayName: 'Creator' })
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
      await page.screenshot({ path: `/tmp/opencode/sign-up-${locale}-${width}.png`, fullPage: true })
      await page.locator('.auth-tabs').getByRole('button', { name: copy.signIn, exact: true }).click()
      await page.getByRole('button', { name: copy.forgotPassword, exact: true }).click()
      await page.locator('.auth-submit').click()
      await expect(page.getByRole('status')).toHaveText(copy.resetSent)
      expect(requests.at(-1)?.path).toContain('/auth/forgot-password')
      await page.goto('/reset-password?token=example-token')
      await page.getByLabel(copy.password, { exact: true }).fill('new-password-12345')
      await page.locator('.auth-submit').click()
      await expect(page).toHaveURL(/\/sign-in$/)
      expect(requests.at(-1)?.body).toEqual({ token: 'example-token', password: 'new-password-12345' })
    })
  }
}
