import { access } from 'node:fs/promises'
import { extname, resolve } from 'node:path'
import staticFiles from '@fastify/static'
import type { FastifyInstance } from 'fastify'

export async function registerFrontend(app: FastifyInstance, directory: string): Promise<void> {
  const root = resolve(directory)
  try {
    await access(resolve(root, 'index.html'))
  } catch {
    throw new Error('Frontend build missing; run npm run build or set FRONTEND_DIST_DIR')
  }
  await app.register(staticFiles, {
    root,
    wildcard: false,
    index: false,
    serveDotFiles: false,
    dotfiles: 'deny',
    cacheControl: false,
    setHeaders(response, filePath) {
      const asset = filePath.startsWith(resolve(root, 'assets') + '/')
      response.header('Cache-Control', asset ? 'public, max-age=31536000, immutable' : 'no-cache')
    },
  })
  app.setNotFoundHandler((request, reply) => {
    const pathname = new URL(request.raw.url ?? '/', 'http://localhost').pathname
    const reserved = /^\/(api|health)(\/|$)/.test(pathname)
      || pathname.split('/').some((segment) => segment.startsWith('.'))
    const navigation = (request.method === 'GET' || request.method === 'HEAD')
      && request.headers.accept?.includes('text/html')
      && !extname(pathname) && !reserved
    if (navigation) return reply.header('Cache-Control', 'no-cache').sendFile('index.html')
    return reply.code(404).send({ error: 'NOT_FOUND' })
  })
}
