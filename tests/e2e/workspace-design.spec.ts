import { test, expect, type Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { defaultProjectState, defaultSettings, type ProjectDetail } from '../../shared/projects'

const enWorkspace = JSON.parse(readFileSync(new URL('../../src/locales/en/workspace.json', import.meta.url), 'utf8'))
const myWorkspace = JSON.parse(readFileSync(new URL('../../src/locales/my/workspace.json', import.meta.url), 'utf8'))

const projectId = '22222222-2222-4222-8222-222222222220'
const ownerId = '11111111-1111-4111-8111-111111111111'
const createdAt = '2026-01-01T00:00:00Z'
const usage = { usedBytes: 0, reservedBytes: 0, quotaBytes: 10000000, activeUploads: 0, maxActiveUploads: 2 }

// Exercise the real UI and draft lifecycle while keeping these design checks independent of
// provider credentials, media processing workers, and the isolated database integration suite.
async function workspaceFixture(page: Page, locale: 'en' | 'my') {
  let detail: ProjectDetail = {
    project: { id: projectId, ownerId, title: locale === 'en' ? 'My movie recap' : 'ရုပ်ရှင်အနှစ်ချုပ် ပရောဂျက်', description: null, type: 'movie_recap', status: 'draft', revision: 2, createdAt, updatedAt: createdAt, lastOpenedAt: null, archivedAt: null, deletedAt: null },
    settings: structuredClone(defaultSettings), state: structuredClone(defaultProjectState),
  }
  const unexpected: string[] = []
  await page.route('**/api/**', async (route) => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    const json = (value: unknown) => route.fulfill({ json: value })
    if (path.endsWith('/auth/me')) return json({ user: { id: ownerId, email: 'test@example.com', displayName: 'Test', emailVerified: true, roles: ['user'], locale } })
    if (path.endsWith('/preferences')) return json({ locale, tourVersion: 999, tourCompletedAt: createdAt })
    if (path === `/api/v1/projects/${projectId}`) return json(detail)
    if (path.endsWith('/opened')) return json(detail)
    if (path.endsWith('/draft')) {
      const body = request.postDataJSON()
      detail = { project: { ...detail.project, title: body.title, description: body.description, status: body.status, revision: detail.project.revision + 1 }, settings: body.settings, state: body.state }
      return json(detail)
    }
    if (path.endsWith('/revisions')) return json({ revisions: [1, detail.project.revision].map((revision) => ({ revision, createdAt })) })
    if (path.endsWith('/media/config')) return json({ limits: { video: 10000000, image: 10000000, audio: 10000000 }, multipartThreshold: 5000000, partSize: 1000000, partConcurrency: 2, maxActiveUploads: 2, urlExpiresSeconds: 900, sessionExpiresHours: 24 })
    if (path.endsWith('/media/usage')) return json(usage)
    if (path.endsWith('/media')) return json({ assets: [], uploads: [], usage, total: 0, page: 1, pageSize: 20, hasMore: false })
    if (path.endsWith('/processing-jobs')) return json({ jobs: [], total: 0, page: 1, pageSize: 100 })
    if (path.endsWith('/pipelines')) return json({ runs: [], total: 0, page: 1, pageSize: 10, concurrency: 2 })
    if (path.endsWith('/transcriptions')) return json({ runs: [], total: 0, page: 1, pageSize: 50 })
    if (path.endsWith('/translations') || path.endsWith('/recaps')) return json({ runs: [], hasMore: false })
    if (path.endsWith('/voice-runs')) return json({ runs: [] })
    if (path.endsWith('/voices')) return json({ voices: [] })
    if (path.endsWith('/provider-preview')) return json({ provider: { providerId: 'fixture-provider', provider: 'Test provider', model: 'Test model', protocol: 'openai' } })
    unexpected.push(`${request.method()} ${path}`)
    return route.fulfill({ status: 404, json: { error: 'NOT_FOUND' } })
  })
  return { unexpected, edit: () => { detail.state.screen = 'editor' } }
}

async function checkLayout(page: Page) {
  await page.evaluate(() => document.fonts.ready)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await expect(page.locator('.capdub-shell')).toHaveCSS('background-color', 'rgb(4, 5, 15)')
  await expect(page.locator('.capdub-shell')).toHaveCSS('color', 'rgb(255, 255, 255)')
}

for (const locale of ['en', 'my'] as const) {
  for (const width of [360, 768, 1440]) {
    test(`Workspace design and controls ${locale} at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 })
      const fixture = await workspaceFixture(page, locale)
      const labels = locale === 'en' ? enWorkspace : myWorkspace
      await page.goto(`/projects/${projectId}`)
      await expect(page.locator('.workspace-wizard')).toBeVisible()
      await expect(page.locator('.media-library')).toBeVisible()
      await checkLayout(page)
      if (width < 640) await expect(page.locator('.bottom-navigation [data-nav=create]')).toHaveAttribute('aria-current', 'page')
      await page.getByLabel(labels.projectName, { exact: true }).fill('Updated movie recap')
      await expect(page.getByTestId('save-status')).toHaveText(labels.saved)
      await page.getByRole('button', { name: labels.revisions, exact: true }).click()
      await expect(page.locator('.workspace-history')).toBeVisible()
      await expect(page.locator('.workspace-history')).toHaveCSS('background-color', 'rgb(21, 23, 33)')
      await page.keyboard.press('Escape')
      await expect(page.locator('.workspace-history')).not.toBeVisible()
      fixture.edit()
      await page.reload()
      await expect(page.locator('.workspace-editor')).toBeVisible()
      await checkLayout(page)
      if (width < 900) await page.locator('.workspace-panel-tabs button').nth(2).click()
      await expect(page.locator('.workspace-inspector')).toBeVisible()
      await page.getByRole('combobox', { name: labels.speed, exact: true }).selectOption('1.5')
      await expect(page.getByTestId('save-status')).toHaveText(labels.saved)
      await page.reload()
      if (width < 900) await page.locator('.workspace-panel-tabs button').nth(2).click()
      await expect(page.getByRole('combobox', { name: labels.speed, exact: true })).toHaveValue('1.5')
      await page.screenshot({ path: `/tmp/opencode/workspace-editor-${locale}-${width}.png`, fullPage: true })
      await page.goto(`/projects/${projectId}/transcript`)
      await expect(page.locator('.transcript-studio')).toBeVisible()
      for (const selector of ['.translation-panel', '.recap-panel', '.dubbing-panel']) {
        await expect(page.locator(selector)).toBeVisible()
        await expect(page.locator(selector)).toHaveCSS('background-color', 'rgb(21, 23, 33)')
      }
      await checkLayout(page)
      await page.locator('.dubbing-panel').scrollIntoViewIfNeeded()
      await page.screenshot({ path: `/tmp/opencode/workspace-transcript-${locale}-${width}.png`, fullPage: true })
      await page.goto('/processing')
      await expect(page.locator('.processing-center')).toBeVisible()
      await expect(page.locator('.workspace-status-toolbar h1')).toHaveText(labels.processingCenter)
      await page.locator('.processing-center-filters button').nth(1).click()
      await expect(page.locator('.processing-center-filters button').nth(1)).toHaveAttribute('aria-pressed', 'true')
      if (width < 640) await expect(page.locator('.bottom-navigation [data-nav=processing]')).toHaveAttribute('aria-current', 'page')
      await checkLayout(page)
      await page.locator('.app-topbar .ui-button').first().click()
      await expect(page.locator('.tour-dialog')).toBeVisible()
      await expect(page.locator('.tour-popover')).toHaveCSS('background-color', 'rgb(21, 23, 33)')
      await expect(page.locator('.tour-language [aria-pressed=true]')).toHaveCSS('color', 'rgb(20, 45, 56)')
      await page.keyboard.press('ArrowRight')
      await page.screenshot({ path: `/tmp/opencode/workspace-tour-${locale}-${width}.png`, fullPage: true })
      await page.keyboard.press('Escape')
      await expect(page.locator('.tour-dialog')).toHaveCount(0)
      expect(fixture.unexpected).toEqual([])
    })
  }
}
