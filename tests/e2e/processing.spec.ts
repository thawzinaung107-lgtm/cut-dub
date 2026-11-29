import { randomUUID } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, type Page } from './fixtures'

const password = 'Phase3A-Processing-Browser-Password!'
const audioFixture = join(process.cwd(), 'var/phase2d-fixtures/tone.wav')

async function account(page: Page) {
  const email = `processing-${randomUUID()}@example.test`
  await page.goto('/create-account')
  await page.locator('select').first().selectOption('en')
  await page.getByLabel('Full name').fill('Processing browser tester')
  await page.getByLabel('Email address').fill(email)
  await page.getByLabel('Password').fill(password)
  await page.getByRole('button', { name: 'Create account', exact: true }).click()
  await expect(page.getByRole('status')).toContainText('Account created')
  let token = ''
  for (const file of await readdir(join(process.cwd(), 'var/phase2c-mail'))) {
    const message = JSON.parse(await readFile(join(process.cwd(), 'var/phase2c-mail', file), 'utf8'))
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
  await expect(tour).toBeHidden()
  await page.getByRole('button', { name: 'New project', exact: false }).first().click()
  await expect(page.getByLabel('Project name')).toBeVisible()
  return new URL(page.url()).pathname.split('/').at(-1)!
}

async function uploadAudio(page: Page) {
  await page.locator('[data-testid="media-upload-input"]').setInputFiles({ name: 'verified-tone.wav', mimeType: 'audio/wav', buffer: await readFile(audioFixture) })
  await expect(page.locator('[data-testid^="upload-row-"][data-status="complete"]').last()).toBeVisible({ timeout: 60000 })
  const cards = page.locator('[data-testid^="media-card-"]')
  const card = cards.filter({ hasText: 'verified-tone.wav' }).last()
  await expect(card).toBeVisible()
  return card
}

test('real worker verifies audio and shows bilingual verified metadata on mobile', async ({ page }) => {
  test.setTimeout(120000)
  await account(page)
  const card = await uploadAudio(page)
  const status = card.locator('.media-processing')
  await expect(status).toHaveAttribute('data-status', 'unprobed')
  await card.getByRole('button', { name: 'Inspect media', exact: true }).click()
  await expect(status).toHaveAttribute('data-status', 'queued')
  await expect(status).toHaveAttribute('data-status', 'completed', { timeout: 60000 })
  await card.getByRole('button', { name: 'Inspect', exact: true }).click()
  await expect(status.getByText('Verified media metadata')).toBeVisible()
  await expect(status.getByText('Duration (seconds)')).toBeVisible()
  const language = page.locator('.app-topbar .language-switch')
  await language.getByRole('button', { name: 'MM', exact: true }).click()
  await expect(page.locator('html')).toHaveAttribute('lang', 'my')
  await expect(status.getByText('ပြီးစီးပြီ')).toBeVisible()
  await expect(status.getByText('အတည်ပြုပြီးသော မီဒီယာ အချက်အလက်')).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true)
})

test('real worker reports invalid media as failed and offers explicit retry only when eligible', async ({ page }) => {
  test.setTimeout(120000)
  await account(page)
  const corrupt = Buffer.alloc(64)
  corrupt.write('RIFF', 0); corrupt.writeUInt32LE(56, 4); corrupt.write('WAVE', 8)
  await page.locator('[data-testid="media-upload-input"]').setInputFiles({ name: 'probe-invalid.wav', mimeType: 'audio/wav', buffer: corrupt })
  await expect(page.locator('[data-testid^="upload-row-"][data-status="complete"]').last()).toBeVisible({ timeout: 60000 })
  const card = page.locator('[data-testid^="media-card-"]').filter({ hasText: 'probe-invalid.wav' }).last()
  const status = card.locator('.media-processing')
  await card.getByRole('button', { name: 'Inspect media', exact: true }).click()
  await expect(status).toHaveAttribute('data-status', 'failed', { timeout: 60000 })
  await expect(card.getByRole('button', { name: 'Retry verification', exact: true })).toHaveCount(0)
  await expect(card.getByText(/could not be read as valid media/i)).toBeVisible()
})
