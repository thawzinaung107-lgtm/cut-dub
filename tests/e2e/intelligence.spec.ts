import { randomUUID } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { expect, test, type Page } from './fixtures'
import { generateIntelligenceFixtures, type GeneratedIntelligenceFixtures } from '../processing/intelligence-fixtures'

const password = 'Intelligence-E2E-Password-2026!'
let files: GeneratedIntelligenceFixtures

test.beforeAll(async () => { files = await generateIntelligenceFixtures() })
test.afterAll(async () => { if (files) await files.close() })

async function account(page: Page) {
  const email = `intelligence-${randomUUID()}@example.test`
  await page.goto('/create-account')
  await page.locator('select').first().selectOption('en')
  await page.getByLabel('Full name').fill('Intelligence browser tester')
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
async function video(page: Page) {
  await page.locator('[data-testid="media-upload-input"]').setInputFiles({ name: 'intelligence-multi.mp4', mimeType: 'video/mp4', buffer: await files.bytes('multi') })
  await expect(page.locator('[data-testid^="upload-row-"][data-status="complete"]').last()).toBeVisible({ timeout: 60000 })
  const card = page.locator('[data-testid^="media-card-"]').filter({ hasText: 'intelligence-multi.mp4' }).last()
  await expect(card).toBeVisible()
  await card.getByRole('button', { name: 'Inspect media', exact: true }).click()
  await expect(card.locator('.media-processing')).toHaveAttribute('data-status', 'completed', { timeout: 60000 })
  await card.getByRole('button', { name: 'Open analysis', exact: true }).click()
  const analysis = card.getByRole('region', { name: 'Media analysis' })
  await expect(analysis).toBeVisible()
  return analysis
}
async function generate(analysis: ReturnType<Page['getByRole']>, name: string) {
  await analysis.getByRole('button', { name: `Generate ${name}`, exact: true }).click()
  await expect(analysis.getByRole('status').filter({ hasText: `${name}: Completed` })).toBeVisible({ timeout: 60000 })
}

test('generates real scene, JPEG, audio, waveform and H264 proxy previews with seek controls', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'Full generation is covered once; mobile covers bounded audio-only controls')
  test.setTimeout(240000)
  await account(page)
  const card = page.locator('[data-testid^="media-card-"]').filter({ hasText: 'intelligence-multi.mp4' }).last()
  const analysis = await video(page)
  const types = ['Scene detection', 'Keyframe extraction', 'Thumbnails', 'Extracted audio', 'Waveform', 'Playback proxy']
  for (const name of types) await generate(analysis, name)
  await expect(analysis.locator('.media-scenes-list button').first()).toBeVisible()
  await expect(analysis.locator('.media-frame-grid img').first()).toBeVisible()
  await expect.poll(() => analysis.locator('.media-frame-grid img').first().evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 0)).toBe(true)
  await expect(analysis.locator('.media-waveform-seek svg path')).toHaveAttribute('d', /[MV]/)
  await expect(analysis.locator('.media-extracted-audio audio')).toBeVisible()
  const original = analysis.getByRole('button', { name: 'Original', exact: true })
  const proxy = analysis.getByRole('button', { name: 'Playback proxy', exact: true })
  await expect(original).toHaveAttribute('aria-pressed', 'true')
  await expect(proxy).toBeEnabled()
  await proxy.click()
  await expect(proxy).toHaveAttribute('aria-pressed', 'true')
  await expect(analysis.locator('.media-preview-surface video')).toBeVisible()
  const player = analysis.locator('.media-preview-surface video')
  await expect.poll(() => player.evaluate((element: HTMLVideoElement) => element.readyState)).toBeGreaterThanOrEqual(2)
  await expect.poll(() => player.evaluate((element: HTMLVideoElement) => element.duration)).toBeGreaterThan(0)
  const frame = analysis.locator('.media-frame-grid button').last()
  await frame.click()
  await expect.poll(() => player.evaluate((element: HTMLVideoElement) => element.currentTime)).toBeGreaterThan(0.1)
  await original.click()
  await expect(original).toHaveAttribute('aria-pressed', 'true')
  const language = page.locator('.app-topbar .language-switch')
  await language.getByRole('button', { name: 'MM', exact: true }).click()
  await expect(page.locator('html')).toHaveAttribute('lang', 'my')
  await expect(card.locator('.media-frame-grid img').first()).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true)
})

test('keeps audio-only analysis controls scoped and survives closing and reopening', async ({ page }, testInfo) => {
  test.skip(!['desktop', 'mobile'].includes(testInfo.project.name), 'Responsive checks run on desktop and mobile')
  test.setTimeout(120000)
  await account(page)
  await page.locator('[data-testid="media-upload-input"]').setInputFiles({ name: 'intelligence-tone.wav', mimeType: 'audio/wav', buffer: await files.bytes('audio') })
  await expect(page.locator('[data-testid^="upload-row-"][data-status="complete"]').last()).toBeVisible({ timeout: 60000 })
  const card = page.locator('[data-testid^="media-card-"]').filter({ hasText: 'intelligence-tone.wav' }).last()
  await card.getByRole('button', { name: 'Inspect media', exact: true }).click()
  await expect(card.locator('.media-processing')).toHaveAttribute('data-status', 'completed', { timeout: 60000 })
  await card.getByRole('button', { name: 'Open analysis', exact: true }).click()
  let analysis = card.getByRole('region', { name: 'Media analysis' })
  await expect(analysis.getByRole('button', { name: 'Generate Scene detection' })).toHaveCount(0)
  await expect(analysis.getByRole('button', { name: 'Generate Playback proxy' })).toHaveCount(0)
  await generate(analysis, 'Waveform')
  await expect(analysis.locator('.media-waveform-seek')).toBeVisible()
  await card.getByRole('button', { name: 'Close analysis', exact: true }).click()
  await card.getByRole('button', { name: 'Open analysis', exact: true }).click()
  analysis = card.getByRole('region', { name: 'Media analysis' })
  await expect(analysis.locator('.media-waveform-seek')).toBeVisible({ timeout: 30000 })
})
