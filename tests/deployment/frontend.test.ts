import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Fastify from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { registerFrontend } from '../../server/frontend.js'

const app = Fastify()
let directory: string
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'cutdub-frontend-'))
  await mkdir(join(directory, 'assets'))
  await writeFile(join(directory, 'index.html'), '<html><body>Cut Dub</body></html>')
  await writeFile(join(directory, 'assets', 'app-123.js'), 'console.log("Cut Dub")')
  app.get('/api/ping', async () => ({ ok: true }))
  await registerFrontend(app, directory)
  await app.ready()
})
afterAll(async () => { await app.close(); await rm(directory, { recursive: true, force: true }) })

describe('production frontend', () => {
  it('serves navigation and refreshed client routes without caching HTML', async () => {
    for (const url of ['/', '/login', '/projects/123', '/verify-email?token=abc']) {
      const response = await app.inject({ url, headers: { accept: 'text/html' } })
      expect(response.statusCode).toBe(200)
      expect(response.headers['content-type']).toContain('text/html')
      expect(response.headers['cache-control']).toBe('no-cache')
      expect(response.body).toContain('Cut Dub')
    }
    expect((await app.inject({ method: 'HEAD', url: '/login', headers: { accept: 'text/html' } })).body).toBe('')
  })
  it('serves compiled assets with long-lived caching', async () => {
    const response = await app.inject('/assets/app-123.js')
    expect(response.statusCode).toBe(200)
    expect(response.headers['cache-control']).toBe('public, max-age=31536000, immutable')
  })
  it('preserves API responses and never returns SPA HTML for missing API, health, or asset paths', async () => {
    expect((await app.inject('/api/ping')).json()).toEqual({ ok: true })
    for (const url of ['/api/missing', '/api', '/health/unknown', '/health', '/assets/missing.js', '/.env']) {
      const response = await app.inject({ url, headers: { accept: 'text/html' } })
      expect(response.statusCode).toBe(404)
      expect(response.headers['content-type']).toContain('application/json')
    }
    expect((await app.inject({ method: 'POST', url: '/login', headers: { accept: 'text/html' } })).statusCode).toBe(404)
  })
  it('fails startup clearly when no frontend has been built', async () => {
    const missingApp = Fastify()
    await expect(registerFrontend(missingApp, join(directory, 'missing'))).rejects.toThrow('Frontend build missing')
    await missingApp.close()
  })
})
