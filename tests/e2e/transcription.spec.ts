import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'

// Run against the isolated preview after transcription-review-fixture.ts prints its
// projectId. Uses the real preview API, private media URLs, and persisted transcript.
// TRANSCRIPTION_REVIEW_PROJECT_ID=... TRANSCRIPTION_REVIEW_PASSWORD=... npx playwright test tests/e2e/transcription.spec.ts
const projectId = process.env.TRANSCRIPTION_REVIEW_PROJECT_ID
const password = process.env.TRANSCRIPTION_REVIEW_PASSWORD

test('plays private source and persists transcript edits through language changes and reload', async ({ page }) => {
  test.skip(!projectId || !password, 'Requires a seeded isolated review project and its account password')
  expect(projectId).toMatch(/^[0-9a-f-]{36}$/i)
  await page.goto('/sign-in')
  await page.locator('select').first().selectOption('en')
  await page.getByLabel('Email address').fill(process.env.TRANSCRIPTION_REVIEW_EMAIL ?? 'phase4b-review@example.test')
  await page.getByLabel('Password').fill(password!)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await expect(page.locator('.app-topbar')).toBeVisible()
  const tour = page.locator('.tour-dialog')
  if (await tour.isVisible()) {
    await tour.getByRole('button', { name: 'EN', exact: true }).click()
    await tour.getByRole('button', { name: 'Skip tour', exact: true }).click()
  }
  await page.goto(`/projects/${projectId}/transcript`)
  const studio = page.locator('.transcript-studio')
  const player = studio.locator('video')
  await expect.poll(() => player.evaluate((video: HTMLVideoElement) => video.readyState)).toBeGreaterThanOrEqual(2)
  await expect.poll(() => player.evaluate((video: HTMLVideoElement) => video.duration)).toBeGreaterThan(0)
  const segment = studio.locator('[data-testid^="transcript-segment-"]').first()
  await expect(segment).toBeVisible()
  const original = await segment.locator('.transcript-studio__text').innerText()
  const edited = `${original} browser review ${randomUUID().slice(0, 8)}`
  await segment.locator('.transcript-studio__edit').click()
  await segment.locator('textarea').fill(edited)
  const language = page.locator('.app-topbar .language-switch')
  await language.getByRole('button', { name: 'MM', exact: true }).click()
  await expect(page.locator('html')).toHaveAttribute('lang', 'my')
  await expect(segment.locator('textarea')).toHaveValue(edited)
  await language.getByRole('button', { name: 'EN', exact: true }).click()
  const saved = page.waitForResponse((response) => response.request().method() === 'PATCH' && response.url().includes('/segments/') && response.ok())
  await segment.locator('.transcript-studio__button--primary').click()
  await saved
  await expect(segment.locator('.transcript-studio__text')).toHaveText(edited)
  await page.reload()
  await expect(studio.locator('[data-testid^="transcript-segment-"]').first().locator('.transcript-studio__text')).toHaveText(edited)
  await expect.poll(() => player.evaluate((video: HTMLVideoElement) => video.readyState)).toBeGreaterThanOrEqual(2)
  // Restore through the actual editor so repeat runs preserve the review fixture.
  await segment.locator('.transcript-studio__edit').click()
  await segment.locator('textarea').fill(original)
  const restored = page.waitForResponse((response) => response.request().method() === 'PATCH' && response.url().includes('/segments/') && response.ok())
  await segment.locator('.transcript-studio__button--primary').click()
  await restored
  await expect(segment.locator('.transcript-studio__text')).toHaveText(original)
})
