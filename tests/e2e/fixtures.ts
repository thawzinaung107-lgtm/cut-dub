import { createServer, request as httpRequest } from 'node:http'
import { test as base, expect } from '@playwright/test'

const addressBlock = 0x7f010001 + (process.pid % 126) * 0x10000
let nextAddress = 0
const upstreamHost = '127.0.0.1'
const upstreamPort = 3003

function nextLoopbackAddress(): string {
  const address = addressBlock + (nextAddress++ % 0xffff)
  return [address >>> 24, (address >>> 16) & 255, (address >>> 8) & 255, address & 255].join('.')
}

export const test = base.extend({
  context: async ({ context }, use) => {
    const localAddress = nextLoopbackAddress()
    const proxy = createServer((incoming, outgoing) => {
      const origin = incoming.headers.origin ?? ''
      const cors = {
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Credentials': 'true',
        Vary: 'Origin',
      }
      if (incoming.method === 'OPTIONS') {
        outgoing.writeHead(204, {
          ...cors,
          'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': incoming.headers['access-control-request-headers'] ?? '',
          'Access-Control-Max-Age': '600',
        })
        outgoing.end()
        return
      }
      const headers = { ...incoming.headers, host: `${upstreamHost}:${upstreamPort}` }
      const upstream = httpRequest({ hostname: upstreamHost, port: upstreamPort, localAddress, method: incoming.method, path: incoming.url, headers }, (response) => {
        outgoing.writeHead(response.statusCode ?? 502, { ...response.headers, ...cors })
        response.pipe(outgoing)
      })
      upstream.on('error', () => { if (!outgoing.headersSent) outgoing.writeHead(502, cors); outgoing.end() })
      incoming.on('aborted', () => upstream.destroy())
      outgoing.on('close', () => { if (!outgoing.writableEnded) upstream.destroy() })
      incoming.pipe(upstream)
    })
    await new Promise<void>((resolve, reject) => {
      proxy.once('error', reject)
      proxy.listen(0, '127.0.0.1', resolve)
    })
    const address = proxy.address()
    if (!address || typeof address === 'string') throw new Error('Test API proxy did not bind a TCP port')
    const proxyOrigin = `http://127.0.0.1:${address.port}`
    await context.route('**/api/**', (route) => {
      const original = new URL(route.request().url())
      return route.continue({ url: `${proxyOrigin}${original.pathname}${original.search}` })
    })
    try { await use(context) }
    finally {
      await context.unrouteAll({ behavior: 'wait' })
      await new Promise<void>((resolve, reject) => proxy.close((error) => error ? reject(error) : resolve()))
    }
  },
})

export { expect }
