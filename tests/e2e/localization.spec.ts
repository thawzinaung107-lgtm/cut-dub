import { randomUUID } from 'node:crypto'
import { readFile, readdir, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { test, expect, type Page } from './fixtures'

const password = 'Phase2C-Browser-Password-2026!'
const evidence = '/tmp/capdub-phase2c-evidence/screenshots'

async function account(page: Page) {
  const email = `phase2c-${randomUUID()}@example.test`
  await page.goto('/create-account')
  await page.locator('select').first().selectOption('en')
  await page.getByLabel('Full name').fill('Unicode tester')
  await page.getByLabel('Email address').fill(email)
  await page.getByLabel('Password').fill(password)
  await page.getByRole('button', { name: 'Create account', exact: true }).click()
  await expect(page.getByRole('status')).toContainText('Account created')
  let token = ''
  for (const file of await readdir('var/phase2c-mail')) {
    const message = JSON.parse(await readFile(join('var/phase2c-mail', file), 'utf8'))
    if (message.to === email) token = new URL(message.text.split(': ').at(-1)).searchParams.get('token')!
  }
  expect(token).not.toBe('')
  await page.goto(`/verify-email?token=${encodeURIComponent(token)}`)
  await expect(page.getByText('Your email is verified. You can sign in.')).toBeVisible()
  await page.getByRole('button', { name: 'Back to sign in' }).click()
  await page.getByLabel('Email address').fill(email)
  await page.getByLabel('Password').fill(password)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await expect(page.locator('.tour-dialog')).toBeVisible()
  return email
}
async function switchTo(page: Page, language: 'en' | 'my') {
  await page.locator('.app-topbar .language-switch').getByRole('button', { name: language === 'en' ? 'EN' : 'MM', exact: true }).click()
  await expect(page.locator('html')).toHaveAttribute('lang', language)
}
async function fonts(page: Page) {
  await page.waitForLoadState('networkidle')
  const result = await page.evaluate(async () => {
    await document.fonts.ready
    await document.fonts.load('400 16px Padauk', 'မြန်မာ ကျောင်း သင်္ကြန်')
    return { padauk: document.fonts.check('400 16px Padauk', 'မြန်မာ ကျောင်း သင်္ကြန်'), jakarta: document.fonts.check('400 16px "Plus Jakarta Sans"'), loaded: [...document.fonts].filter((font) => font.status === 'loaded').map((font) => font.family), remote: performance.getEntriesByType('resource').filter((entry) => /fonts\.google|fonts\.gstatic/.test(entry.name)).length }
  })
  expect(result.padauk).toBe(true)
  expect(result.jakarta).toBe(true)
  expect(result.loaded).toContain('Padauk')
  expect(result.remote).toBe(0)
}
async function capture(page: Page, name: string) { await mkdir(evidence, { recursive: true }); await page.screenshot({ path: `${evidence}/${name}.png`, fullPage: true }) }

async function dashboardLayout(page: Page) {
  const sections = page.locator('.pd-dashboard > header, .pd-dashboard > section')
  const boxes = await sections.evaluateAll((elements) => elements.filter((element) => getComputedStyle(element).display !== 'none').map((element) => { const rect = element.getBoundingClientRect(); return { top: rect.top, bottom: rect.bottom } }))
  for (let index = 1; index < boxes.length; index++) expect(boxes[index].top).toBeGreaterThanOrEqual(boxes[index - 1].bottom)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true)
  const hero = page.locator('.pd-hero')
  expect(await hero.evaluate((element) => element.scrollHeight <= element.clientHeight + 1)).toBe(true)
  const list = page.locator('.pd-project-scroll')
  expect(await list.evaluate((element) => element.clientHeight)).toBeGreaterThanOrEqual(100)
}

test('public bilingual home, local fonts, Unicode wrapping and reduced motion', async ({ page }, info) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.goto('/')
  await expect(page.locator('html')).toHaveAttribute('lang', 'my')
  await expect(page.getByRole('heading', { name: 'သင့်ဇာတ်လမ်းကို လှပစွာပြောပြပါ။' })).toBeVisible()
  await fonts(page)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await capture(page, `${info.project.name}-home-my`)
  await page.getByRole('button', { name: 'EN', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Your story. Beautifully told.' })).toBeVisible()
  await page.reload()
  await expect(page.locator('html')).toHaveAttribute('lang', 'en')
  await capture(page, `${info.project.name}-home-en`)
  await page.getByRole('button', { name: 'MM', exact: true }).click()
  await expect(page.locator('html')).toHaveAttribute('lang', 'my')
  expect(errors).toEqual([])
})

test('tour next back skip finish replay language and account preference persistence', async ({ page }, info) => {
  await account(page)
  const tour = page.locator('.tour-dialog')
  await tour.getByRole('button', { name: 'EN', exact: true }).click()
  await expect(tour.getByText('Step 1 of 4')).toBeVisible()
  await expect(page.locator('[data-tour=create]')).toHaveCount(1)
  await tour.getByRole('button', { name: 'Next', exact: true }).click()
  await expect(tour.getByText('Step 2 of 4')).toBeVisible()
  await tour.getByRole('button', { name: 'MM', exact: true }).click()
  await expect(tour.getByText('အဆင့် 2 / 4')).toBeVisible()
  await capture(page, `${info.project.name}-tour-my`)
  await tour.getByRole('button', { name: 'EN', exact: true }).click()
  await tour.getByRole('button', { name: 'Back', exact: true }).click()
  await expect(tour.getByText('Step 1 of 4')).toBeVisible()
  await tour.getByRole('button', { name: 'Skip tour', exact: true }).click()
  await expect(tour).toBeHidden()
  let preferences = await (await page.request.get('/api/v1/preferences')).json()
  expect(preferences.tourVersion).toBe(1)
  expect(preferences.tourCompletedAt).toBeTruthy()
  await page.reload()
  await expect(tour).toHaveCount(0)
  await page.locator('.app-topbar').getByRole('button', { name: 'Help', exact: true }).click()
  await expect(tour).toBeVisible()
  await tour.press('ArrowRight')
  await tour.press('ArrowRight')
  await tour.press('ArrowRight')
  await expect(tour.getByText('Step 4 of 4')).toBeVisible()
  await expect(tour.getByText(/rendering are not available yet/)).toBeVisible()
  await capture(page, `${info.project.name}-tour-en`)
  await tour.getByRole('button', { name: 'Finish tour', exact: true }).click()
  await expect(tour).toBeHidden()
  await expect(page.locator('.app-topbar').getByRole('button', { name: 'Help', exact: true })).toBeFocused()
  await switchTo(page, 'my')
  await expect.poll(async () => (await (await page.request.get('/api/v1/preferences')).json()).locale).toBe('my')
  await page.reload()
  await expect(page.locator('html')).toHaveAttribute('lang', 'my')
  await fonts(page)
  await dashboardLayout(page)
  await capture(page, `${info.project.name}-dashboard-my`)
  await switchTo(page, 'en')
  await dashboardLayout(page)
  await capture(page, `${info.project.name}-dashboard-en`)
  preferences = await (await page.request.get('/api/v1/preferences')).json()
  expect(preferences.tourCompletedAt).toBeTruthy()
})

test('switching languages preserves unsaved wizard and editor state; keyboard dialogs', async ({ page }, info) => {
  await account(page)
  const tour = page.locator('.tour-dialog')
  await tour.getByRole('button', { name: 'EN', exact: true }).click()
  await tour.getByRole('button', { name: 'Skip tour', exact: true }).click()
  await page.getByRole('button', { name: 'New project', exact: false }).first().click()
  await page.getByLabel('Project name').fill('မြန်မာ ကျောင်း သင်္ကြန် — user title')
  await page.getByTestId('media-upload-input').setInputFiles(join(process.cwd(), 'tests/fixtures/playable.webm'))
  await expect(page.locator('[data-testid^="upload-row-"][data-status="complete"]')).toBeVisible()
  await page.getByRole('button', { name: 'Continue', exact: true }).click()
  await expect(page.getByTestId('save-status')).toHaveText('Saved')
  await page.route('**/api/v1/projects/*/draft', (route) => route.request().method() === 'PUT' ? route.abort() : route.continue())
  const script = 'မြန်မာစာ ကျောင်းသားများ သင်္ကြန်ပွဲ — never translate me'
  await page.getByLabel('Script', { exact: true }).fill(script)
  const path = new URL(page.url()).pathname
  await expect(page.getByTestId('save-status')).toContainText('Save failed')
  await switchTo(page, 'my')
  await expect(page.locator('#project-script')).toHaveValue(script)
  expect(new URL(page.url()).pathname).toBe(path)
  await capture(page, `${info.project.name}-wizard-my`)
  await switchTo(page, 'en')
  await capture(page, `${info.project.name}-wizard-en`)
  await page.unroute('**/api/v1/projects/*/draft')
  await page.getByRole('button', { name: 'Retry', exact: true }).click()
  await expect(page.getByTestId('save-status')).toHaveText('Saved')
  await page.getByRole('button', { name: 'Continue', exact: true }).click()
  await page.getByRole('button', { name: 'Continue', exact: true }).click()
  await page.getByRole('button', { name: 'Continue', exact: true }).click()
  await page.getByRole('button', { name: 'Open in Video Editor', exact: true }).click()
  const tab = page.locator('.workspace-panel-tabs').getByRole('button', { name: 'Inspector', exact: true })
  if (await tab.isVisible()) await tab.click()
  else if (await page.getByRole('button', { name: 'Open inspector', exact: true }).isVisible()) await page.getByRole('button', { name: 'Open inspector', exact: true }).click()
  await page.getByLabel('Playback speed preference').selectOption('1.5')
  await switchTo(page, 'my')
  await expect(page.locator('.workspace-inspector select').first()).toHaveValue('1.5')
  await capture(page, `${info.project.name}-editor-my`)
  await switchTo(page, 'en')
  await capture(page, `${info.project.name}-editor-en`)
  await page.getByRole('button', { name: 'Revision history', exact: true }).click()
  const dialog = page.locator('.workspace-history')
  await expect(dialog).toBeVisible()
  await page.keyboard.press('Tab')
  expect(await dialog.evaluate((element) => element.contains(document.activeElement))).toBe(true)
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await expect(page.getByRole('button', { name: 'Revision history', exact: true })).toBeFocused()
  const timeline = page.locator('.workspace-panel-tabs').getByRole('button', { name: 'Timeline', exact: true })
  if (await timeline.isVisible()) { await timeline.click(); await expect(page.getByLabel('Timeline zoom')).toBeVisible() }
  await page.evaluate(() => { document.documentElement.style.zoom = '2' })
  await expect(page.locator('.workspace-status-toolbar')).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true)
})
