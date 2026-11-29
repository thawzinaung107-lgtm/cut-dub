import { randomUUID } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { test, expect, type Page } from './fixtures'

const fixture = join(process.cwd(), 'tests/fixtures/playable.webm')
const multipartFixture = join(process.cwd(), 'var/phase2d-fixtures/multipart.webm')
const password = 'Phase2D-Upload-Browser-Password!'

async function account(page: Page) {
  const email = `media-${randomUUID()}@example.test`
  await page.goto('/create-account')
  await page.locator('select').first().selectOption('en')
  await page.getByLabel('Full name').fill('Media browser tester')
  await page.getByLabel('Email address').fill(email)
  await page.getByLabel('Password').fill(password)
  await page.getByRole('button', { name: 'Create account', exact: true }).click()
  await expect(page.getByRole('status')).toContainText('Account created')
  let token = ''
  for (const file of await readdir('var/phase2c-mail')) {
    const message = JSON.parse(await readFile(join('var/phase2c-mail', file), 'utf8'))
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
async function sourceId(page: Page, id: string): Promise<string | null> {
  const response = await page.request.get(`/api/v1/projects/${id}`)
  expect(response.ok()).toBe(true)
  return (await response.json()).state.wizard.sourceAssetId ?? null
}
async function uploaded(page: Page, id: string) {
  await expect(page.locator('[data-testid^="upload-row-"]').last()).toBeVisible({ timeout: 30000 })
  await expect(page.locator('[data-testid^="upload-row-"][data-status="complete"]').last()).toBeVisible({ timeout: 90000 })
  await expect.poll(() => sourceId(page, id), { timeout: 30000 }).not.toBeNull()
  await expect(page.getByTestId('save-status')).toHaveText('Saved', { timeout: 30000 })
  return (await sourceId(page, id))!
}
async function header(page: Page) {
  const csrf = (await page.context().cookies()).find((entry) => entry.name === 'capdub_csrf')!.value
  return { 'x-csrf-token': csrf, 'idempotency-key': randomUUID() }
}

test('media single upload persists source, plays and seeks, switches languages, and protects shared references', async ({ page }, info) => {
  test.setTimeout(120000)
  const id = await account(page)
  await page.locator('input[type=file]').first().setInputFiles(fixture)
  const assetId = await uploaded(page, id)
  const listing = await (await page.request.get(`/api/v1/projects/${id}/media`)).json()
  expect(listing.assets.find((asset: { id: string }) => asset.id === assetId)).toMatchObject({ uploadStatus: 'complete', validationStatus: 'pending_validation', verifiedMime: 'video/webm', duration: null, width: null })
  await page.reload()
  await expect.poll(() => sourceId(page, id)).toBe(assetId)
  await page.getByRole('button', { name: 'Continue', exact: true }).click()
  await expect(page.getByLabel('Script', { exact: true })).toBeVisible()
  await page.getByLabel('Script', { exact: true }).fill('A real uploaded source remains linked.')
  await page.getByRole('button', { name: 'Continue', exact: true }).click()
  await page.getByRole('button', { name: 'Continue', exact: true }).click()
  await page.getByRole('button', { name: 'Continue', exact: true }).click()
  await page.getByRole('button', { name: 'Open in Video Editor', exact: true }).click()
  const video = page.locator('video')
  await expect(video).toBeVisible()
  await expect.poll(() => video.evaluate((element) => element.readyState)).toBeGreaterThanOrEqual(2)
  const observed = await video.evaluate(async (element) => {
    const seek = Promise.withResolvers<void>()
    element.addEventListener('seeked', () => seek.resolve(), { once: true })
    element.currentTime = 1
    await seek.promise
    const playing = Promise.withResolvers<void>()
    element.addEventListener('timeupdate', () => playing.resolve(), { once: true })
    await element.play()
    await playing.promise
    element.pause()
    return { duration: element.duration, time: element.currentTime, width: element.videoWidth, height: element.videoHeight }
  })
  expect(observed.duration).toBeGreaterThan(2)
  expect(observed.time).toBeGreaterThanOrEqual(1)
  expect(observed.width).toBe(160)
  expect(observed.height).toBe(90)
  const urlResponse = await page.request.post(`/api/v1/media/${assetId}/url`, { data: { disposition: 'inline' }, headers: await header(page) })
  expect(urlResponse.ok()).toBe(true)
  const signed = await urlResponse.json()
  const range = await page.request.get(signed.url, { headers: { Range: 'bytes=0-31' } })
  expect(range.status()).toBe(206)
  expect((await range.body()).byteLength).toBe(32)
  let detail = await (await page.request.get(`/api/v1/projects/${id}`)).json()
  let copied = await page.request.post(`/api/v1/projects/${id}/duplicate`, { data: { expectedRevision: detail.project.revision }, headers: await header(page) })
  for (let attempt = 0; attempt < 3 && copied.status() === 409; attempt++) {
    const error = await copied.json()
    if (error.error !== 'REVISION_CONFLICT') break
    detail = await (await page.request.get(`/api/v1/projects/${id}`)).json()
    copied = await page.request.post(`/api/v1/projects/${id}/duplicate`, { data: { expectedRevision: detail.project.revision }, headers: await header(page) })
  }
  expect(copied.status()).toBe(201)
  const copy = await copied.json()
  const shared = await (await page.request.get(`/api/v1/projects/${copy.project.id}/media`)).json()
  expect(shared.assets.some((asset: { id: string }) => asset.id === assetId)).toBe(true)
  const deletion = await page.request.delete(`/api/v1/media/${assetId}`, { data: {}, headers: await header(page) })
  expect(deletion.status()).toBe(409)
  const language = page.locator('.app-topbar .language-switch')
  await language.getByRole('button', { name: 'MM', exact: true }).click()
  await expect(page.locator('html')).toHaveAttribute('lang', 'my')
  expect(await sourceId(page, id)).toBe(assetId)
  await page.screenshot({ path: info.outputPath('native-preview-my.png') })
  await language.getByRole('button', { name: 'EN', exact: true }).click()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true)
  await page.screenshot({ path: info.outputPath('native-preview-en.png') })
})

test('media multipart failed-part retry and refresh resume preserve verified bytes without false completion', async ({ page }, info) => {
  test.setTimeout(150000)
  const id = await account(page)
  let firstPartFailed = false
  await page.route('http://127.0.0.1:9000/**', async (route) => {
    const url = new URL(route.request().url())
    if (route.request().method() === 'PUT' && url.searchParams.get('partNumber') === '2' && !firstPartFailed) { firstPartFailed = true; await route.abort('internetdisconnected') } else await route.continue()
  })
  await page.locator('input[type=file]').first().setInputFiles(multipartFixture)
  await expect.poll(async () => {
    const value = await (await page.request.get(`/api/v1/projects/${id}/media`)).json()
    return value.uploads.find((upload: { mode: string }) => upload.mode === 'multipart') ?? null
  }).not.toBeNull()
  await expect.poll(() => Promise.resolve(firstPartFailed)).toBe(true)
  await expect(page.getByRole('button', { name: 'Retry with fresh upload links', exact: true })).toBeVisible()
  expect(await sourceId(page, id)).toBeNull()
  await page.unroute('http://127.0.0.1:9000/**')
  await page.reload()
  await expect(page.getByText('Reselect original to resume', { exact: true })).toBeVisible()
  await page.locator('input[data-testid^="media-resume-input-"]').setInputFiles(multipartFixture)
  const assetId = await uploaded(page, id)
  const result = await (await page.request.get(`/api/v1/projects/${id}/media`)).json()
  const upload = result.uploads.find((entry: { assetId: string }) => entry.assetId === assetId)
  expect(upload.mode).toBe('multipart')
  expect(upload.parts).toHaveLength(5)
  expect(upload.parts.reduce((total: number, part: { size: number }) => total + part.size, 0)).toBe(65 * 1024 * 1024)
  expect(result.assets.find((entry: { id: string }) => entry.id === assetId).size).toBe(65 * 1024 * 1024)
  await page.screenshot({ path: info.outputPath('multipart-resumed.png') })
})

test('media rejects disguised content, exposes cancel honestly and keeps mobile bilingual controls reachable', async ({ page }, info) => {
  test.setTimeout(120000)
  const id = await account(page)
  await page.locator('input[type=file]').first().setInputFiles({ name: 'disguised.webm', mimeType: 'video/webm', buffer: Buffer.from('<html><script>not media</script></html>') })
  await expect.poll(async () => (await (await page.request.get(`/api/v1/projects/${id}/media`)).json()).assets.some((asset: { uploadStatus: string }) => asset.uploadStatus === 'rejected'), { timeout: 30000 }).toBe(true)
  expect(await sourceId(page, id)).toBeNull()
  await page.route('http://127.0.0.1:9000/**', (route) => route.request().method() === 'PUT' ? route.abort('internetdisconnected') : route.continue())
  await page.locator('input[type=file]').first().setInputFiles(fixture)
  const cancellable = page.locator('[data-testid^="upload-row-"]').filter({ has: page.getByRole('button', { name: 'Cancel upload', exact: true }) }).last()
  await expect(cancellable.getByRole('button', { name: 'Cancel upload', exact: true })).toBeVisible()
  page.once('dialog', (dialog) => dialog.accept())
  await cancellable.getByRole('button', { name: 'Cancel upload', exact: true }).click()
  await page.unroute('http://127.0.0.1:9000/**')
  await expect.poll(async () => (await (await page.request.get(`/api/v1/projects/${id}/media`)).json()).uploads.some((upload: { status: string }) => upload.status === 'aborted'), { timeout: 30000 }).toBe(true)
  expect(await sourceId(page, id)).toBeNull()
  await page.locator('.app-topbar .language-switch').getByRole('button', { name: 'MM', exact: true }).click()
  await expect(page.locator('html')).toHaveAttribute('lang', 'my')
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true)
  await page.screenshot({ path: info.outputPath('media-errors-my.png') })
})

test('media native image and audio previews restore localized library controls on mobile', async ({ page }) => {
  test.setTimeout(120000)
  const id = await account(page)
  async function upload(file: string, name: string) {
    await page.locator('[data-testid="media-upload-input"]').setInputFiles({ name, mimeType: '', buffer: await readFile(file) })
    await expect(page.locator('[data-testid^="upload-row-"][data-status="complete"]').last()).toBeVisible({ timeout: 60000 })
  }
  await upload(join(process.cwd(), 'var/phase2d-fixtures/tone.wav'), 'tone.wav')
  const audioResponse = await page.request.get(`/api/v1/projects/${id}/media`)
  const audioAssetId = (await audioResponse.json()).assets.find((asset: { originalName: string }) => asset.originalName === 'tone.wav').id
  await expect(page.getByTestId(`media-card-${audioAssetId}`).getByText(/Audio/)).toBeVisible()
  await page.getByTestId(`media-card-${audioAssetId}`).getByRole('button', { name: 'Preview', exact: true }).click()
  const audio = page.locator('audio')
  await expect(audio).toBeVisible()
  await expect.poll(() => audio.evaluate((element) => element.readyState)).toBeGreaterThanOrEqual(1)
  expect(await audio.evaluate((element) => element.duration)).toBe(1)
  await audio.evaluate((element) => { element.currentTime = 0.4 })
  await expect.poll(() => audio.evaluate((element) => element.currentTime)).toBeGreaterThanOrEqual(0.39)
  await upload(join(process.cwd(), 'var/phase2d-fixtures/design.png'), 'design.png')
  const imageResponse = await page.request.get(`/api/v1/projects/${id}/media`)
  const imageAssetId = (await imageResponse.json()).assets.find((asset: { originalName: string }) => asset.originalName === 'design.png').id
  await page.getByTestId(`media-card-${imageAssetId}`).getByRole('button', { name: 'Preview', exact: true }).click()
  const image = page.locator('img[alt="design.png"]')
  await expect(image).toBeVisible()
  await expect.poll(() => image.evaluate((element) => (element as HTMLImageElement).naturalWidth)).toBe(96)
  await page.locator('.app-topbar .language-switch').getByRole('button', { name: 'MM', exact: true }).click()
  await expect(page.locator('html')).toHaveAttribute('lang', 'my')
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true)
})
