import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { expect, test } from './fixtures'
import { pool } from '../../db/client.js'
import { hashPassword } from '../../server/auth/crypto.js'
import { translationFixture, removeTranslationFixture, type TranslationFixture } from '../translation/fixtures.js'
import { getTranslationConfig } from '../../server/translation/queue.js'
import { startTranslationWorker, type TranslationRuntime } from '../../server/translation/worker.js'
import { TRANSLATION_ERROR_CODES } from '../../shared/translation.js'
const english = JSON.parse(readFileSync(new URL('../../src/locales/en/translation.json', import.meta.url), 'utf8'))
const myanmar = JSON.parse(readFileSync(new URL('../../src/locales/my/translation.json', import.meta.url), 'utf8'))
const password = 'Phase4C-browser-test-only-password-42'
let owner: string, f: TranslationFixture, runtime: TranslationRuntime

test.beforeAll(async () => {
  owner = randomUUID()
  await pool.query('INSERT INTO users(id,email,password_hash,email_verified_at) VALUES($1,$2,$3,now())', [owner, `translation-browser-${owner}@example.test`, await hashPassword(password)])
  await pool.query("INSERT INTO user_profiles(user_id,display_name) VALUES($1,'Translation browser tester')", [owner])
  await pool.query("INSERT INTO user_preferences(user_id,locale,tour_version,tour_completed_at) VALUES($1,'en',1,now())", [owner])
  await pool.query("INSERT INTO user_roles(user_id,role_id) SELECT $1,id FROM roles WHERE name='user'", [owner])
  f = await translationFixture(owner)
  runtime = await startTranslationWorker({ ...getTranslationConfig(), reconcileMs: 100 })
})
test.afterAll(async () => { await runtime?.close(); if (owner) await removeTranslationFixture(owner); await pool.end() })

test('mock translation keeps timing and human edits across EN/MY, revisions and reload', async ({ page }, testInfo) => {
  await page.goto('/sign-in')
  await page.locator('select').first().selectOption('en')
  await page.getByLabel('Email address').fill(`translation-browser-${owner}@example.test`)
  await page.getByLabel('Password').fill(password)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await expect(page.locator('.app-topbar')).toBeVisible()
  await page.goto(`/projects/${f.projectId}/transcript`)
  const panel = page.getByTestId('translation-panel')
  await expect(panel.getByTestId('translation-source-version')).toHaveValue(f.sourceVersionId)
  await panel.getByTestId('translation-source-language').selectOption('en')
  await panel.getByTestId('translation-target-language').selectOption('my')
  await panel.getByRole('button', { name: english.reviewProvider, exact: true }).click()
  await expect(panel.locator('.translation-consent')).toBeVisible()
  await panel.locator('input[type=checkbox]').check()
  await panel.getByRole('button', { name: english.start, exact: true }).click()
  await expect(panel.getByTestId('translation-state')).toHaveText(english.state.completed)
  const rows = panel.locator('.translation-segment')
  await expect(rows).toHaveCount(f.segments.length)
  await expect(rows.first().locator('.translation-timing')).toContainText('00:00:00.000123 → 00:00:01.500456')
  await expect(rows.first().locator('.translation-source p')).toHaveText(f.segments[0].text)
  const original = await rows.first().locator('textarea').inputValue()
  expect(original).toContain('MOCK_TRANSLATION_TEST_DATA:my')
  const edit = 'လူကိုယ်တိုင် ပြင်ဆင်ထားသော ဘာသာပြန်'
  await rows.first().locator('textarea').fill(edit)
  const locale = page.locator('.app-topbar .language-switch')
  await locale.getByRole('button', { name: 'MM', exact: true }).click()
  await expect(panel.getByRole('heading', { name: myanmar.title, exact: true })).toBeVisible()
  await expect(rows.first().locator('textarea')).toHaveValue(edit)
  await rows.first().getByRole('button', { name: myanmar.save, exact: true }).click()
  await expect(panel.getByRole('status').filter({ hasText: myanmar.saved })).toBeVisible()
  await expect(rows.first().locator('textarea')).toHaveValue(edit)
  await locale.getByRole('button', { name: 'EN', exact: true }).click()
  const revision = panel.getByRole('combobox', { name: english.revision, exact: true })
  await expect(revision).toHaveValue('2')
  await revision.selectOption('1')
  await expect(rows.first().locator('textarea')).toHaveValue(original)
  await expect(rows.first().locator('textarea')).toHaveAttribute('readonly', '')
  await revision.selectOption('2')
  await expect(rows.first().locator('textarea')).toHaveValue(edit)
  const [download] = await Promise.all([page.waitForEvent('download'), panel.getByRole('button', { name: english.formats.srt, exact: true }).click()])
  expect(download.suggestedFilename()).toMatch(/v2\.srt$/)
  const stream = await download.createReadStream()
  const chunks: Buffer[] = []
  for await (const chunk of stream!) chunks.push(chunk as Buffer)
  expect(Buffer.concat(chunks).toString('utf8')).toContain(edit)
  await page.reload()
  await expect(panel.locator('.translation-segment').first().locator('textarea')).toHaveValue(edit)
  for (const code of TRANSLATION_ERROR_CODES) { expect(english.errors[code]).toBeTruthy(); expect(myanmar.errors[code]).toBeTruthy() }
  await panel.scrollIntoViewIfNeeded()
  await panel.screenshot({ path: testInfo.outputPath('translation-en.png') })
  await locale.getByRole('button', { name: 'MM', exact: true }).click()
  await expect(panel.getByTestId('translation-state')).toHaveText(myanmar.state.completed)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  await panel.screenshot({ path: testInfo.outputPath('translation-my.png') })
  await pool.query('UPDATE ai_providers SET enabled=false WHERE id=$1', [f.providerId])
  await panel.getByRole('button', { name: myanmar.reviewProvider, exact: true }).click()
  await expect(panel.getByRole('alert')).toHaveText(myanmar.errors.AI_PROVIDER_DISABLED)
  await locale.getByRole('button', { name: 'EN', exact: true }).click()
  await expect(panel.getByRole('alert')).toHaveText(english.errors.AI_PROVIDER_DISABLED)
})
