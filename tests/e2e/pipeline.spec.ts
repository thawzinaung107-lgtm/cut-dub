import { randomUUID } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { expect, test, type Page } from './fixtures'
import { generateIntelligenceFixtures, type GeneratedIntelligenceFixtures } from '../processing/intelligence-fixtures'

const password = 'Pipeline-E2E-Password-2026!'
let files: GeneratedIntelligenceFixtures

test.beforeAll(async () => { files = await generateIntelligenceFixtures() })
test.afterAll(async () => { if (files) await files.close() })

async function account(page: Page) {
  const email = `pipeline-${randomUUID()}@example.test`
  await page.goto('/create-account')
  await page.locator('select').first().selectOption('en')
  await page.getByLabel('Full name').fill('Pipeline browser tester')
  await page.getByLabel('Email address').fill(email)
  await page.getByLabel('Password').fill(password)
  await page.getByRole('button', { name: 'Create account', exact: true }).click()
  await expect(page.getByRole('status')).toContainText('Account created')
  let token = ''
  for (const file of await readdir('var/phase2c-mail')) {
    const message = JSON.parse(await readFile(`var/phase2c-mail/${file}`, 'utf8'))
    if (message.to === email) token = new URL(message.text.split(': ').at(-1)).searchParams.get('token') ?? ''
  }
  expect(token).not.toBe('')
  await page.goto(`/verify-email?token=${encodeURIComponent(token)}`)
  await expect(page.getByText('Your email is verified. You can sign in.')).toBeVisible()
  await page.getByRole('button', { name: 'Back to sign in' }).click()
  await page.getByLabel('Email address').fill(email)
  await page.getByLabel('Password').fill(password)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  const tour = page.locator('.tour-dialog')
  await expect(tour).toBeVisible()
  await tour.getByRole('button', { name: 'EN', exact: true }).click()
  await tour.getByRole('button', { name: 'Skip tour', exact: true }).click()
  await page.getByRole('button', { name: 'New project', exact: false }).first().click()
  await expect(page.getByLabel('Project name')).toBeVisible()
}

async function source(page: Page) {
  await page.locator('[data-testid="media-upload-input"]').setInputFiles({ name: 'pipeline-multi.mp4', mimeType: 'video/mp4', buffer: await files.bytes('multi') })
  await expect(page.locator('[data-testid^="upload-row-"][data-status="complete"]').last()).toBeVisible({ timeout: 60000 })
  const card = page.locator('[data-testid^="media-card-"]').filter({ hasText: 'pipeline-multi.mp4' }).last()
  await expect(card).toBeVisible()
  // A completed upload is auto-selected as the wizard source, so the action becomes "Selected
  // source". Only click when an explicit selection is still required.
  const select = card.getByRole('button', { name: 'Use as source', exact: true })
  if (await select.count()) await select.click()
  const panel = page.getByRole('region', { name: 'Video analysis pipeline' })
  await expect(panel).toBeVisible({ timeout: 30000 })
  return panel
}

test('runs a real Quick Analysis from the wizard, survives refresh and shows the result in the processing center', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'Long analysis flow is covered once on desktop; mobile covers the panel and the center')
  test.setTimeout(300000)
  await account(page)
  const panel = await source(page)
  await panel.getByRole('button', { name: 'Set up analysis', exact: true }).click()
  await panel.locator('select').selectOption('quick_analysis')
  await expect(panel.getByText('Required artifacts')).toBeVisible()
  await panel.getByRole('button', { name: 'Analyze video', exact: true }).click()
  // Real stage-level progress, not a fabricated timer.
  await expect(panel.locator('.pipeline-stages li').first()).toBeVisible({ timeout: 30000 })
  await expect.poll(() => panel.locator('.pipeline-percent').innerText(), { timeout: 240000 }).toBe('100%')
  await expect(panel.locator('.pipeline-stages li[data-state="completed"]')).toHaveCount(await panel.locator('.pipeline-stages li').count())
  // The generated multi fixture has audio, so Quick Analysis may be fully completed; silent
  // sources use the warning state. Both are valid terminal outcomes.
  await expect(panel.locator('.pipeline-summary strong')).toHaveText(/Completed(?: with warnings)?/)
  const url = page.url()
  await page.reload()
  await expect(page.getByRole('region', { name: 'Video analysis pipeline' })).toBeVisible({ timeout: 30000 })
  await page.getByRole('region', { name: 'Video analysis pipeline' }).getByRole('button', { name: 'Set up analysis', exact: true }).click()
  expect(page.url()).toBe(url)
  // Processing center lists the finished run with a readable result.
  await page.getByRole('button', { name: 'Processing center', exact: true }).click()
  await expect(page.getByRole('region', { name: 'Processing center' })).toBeVisible()
  const run = page.locator('[data-testid^="pipeline-run-"]').first()
  await expect(run).toContainText('pipeline-multi.mp4')
  await run.getByRole('button', { name: 'View result', exact: true }).click()
  await expect(run.getByRole('region', { name: 'View result' })).toContainText('Scenes')
  await expect(run.getByRole('region', { name: 'View result' })).toContainText('Transcription')
})

test('shows preset limits, keeps bilingual labels and fits every required viewport', async ({ page }, testInfo) => {
  test.skip(!['desktop', 'tablet', 'mobile', 'small-mobile'].includes(testInfo.project.name), 'Responsive matrix runs on the requested breakpoints')
  test.setTimeout(120000)
  await account(page)
  const panel = await source(page)
  await panel.getByRole('button', { name: 'Set up analysis', exact: true }).click()
  // Storage/resource limits are disclosed before starting, and nothing starts without explicit intent.
  await expect(panel.getByText('One analysis runs per account at a time')).toBeVisible()
  await expect(panel.getByRole('button', { name: 'Analyze video', exact: true })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true)
  await page.locator('.app-topbar .language-switch').getByRole('button', { name: 'MM', exact: true }).click()
  await expect(page.locator('html')).toHaveAttribute('lang', 'my')
  const myanmar = page.getByRole('region', { name: 'ဗီဒီယို စစ်ဆေးခွဲခြမ်းမှု' })
  await expect(myanmar).toBeVisible()
  await expect(myanmar.getByRole('button', { name: 'ဗီဒီယို ခွဲခြမ်းစစ်ဆေးရန်', exact: true })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true)
  // The processing center appears in both the desktop sidebar and the mobile bottom bar; only one
  // of them is rendered at a given viewport, so click whichever is actually visible.
  const centerLinks = page.getByRole('button', { name: 'လုပ်ဆောင်မှု စင်တာ', exact: true })
  const centerCount = await centerLinks.count()
  for (let index = 0; index < centerCount; index += 1) {
    if (await centerLinks.nth(index).isVisible()) { await centerLinks.nth(index).click(); break }
  }
  await expect(page.getByRole('region', { name: 'လုပ်ဆောင်မှု စင်တာ' })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true)
})
