import { randomUUID } from 'node:crypto'
import { createServer, connect, type Socket } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { afterAll, expect, it } from 'vitest'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { db, pool } from '../../db/client.js'
import { getProcessingConfig } from '../../server/processing/config.js'
import { createProcessingQueue, dispatchOutbox } from '../../server/processing/queue.js'

const config = getProcessingConfig()
if (process.env.NODE_ENV !== 'test' || !new URL(process.env.DATABASE_URL!).pathname.endsWith('_test') || !config.prefix.endsWith('-test')) throw new Error('Require isolated test database and Redis namespace')
afterAll(async () => { await pool.end() })
it('retains PostgreSQL outbox through an actual Redis TCP interruption and reconnects', async () => {
  await migrate(db, { migrationsFolder: './migrations' })
  const redis = new URL(config.redisUrl), sockets = new Set<Socket>()
  let offline = false
  const proxy = createServer((client) => {
    if (offline) { client.destroy(); return }
    const upstream = connect({ host: redis.hostname, port: Number(redis.port || 6379) })
    sockets.add(client); sockets.add(upstream)
    client.on('error', () => upstream.destroy()); upstream.on('error', () => client.destroy())
    client.on('close', () => { sockets.delete(client); upstream.destroy() })
    upstream.on('close', () => { sockets.delete(upstream); client.destroy() })
    client.pipe(upstream); upstream.pipe(client)
  })
  const listening = Promise.withResolvers<void>()
  proxy.listen(0, '127.0.0.1', () => listening.resolve())
  await listening.promise
  const address = proxy.address()
  if (!address || typeof address === 'string') throw new Error('TCP proxy failed')
  const proxyUrl = new URL(config.redisUrl); proxyUrl.hostname = '127.0.0.1'; proxyUrl.port = String(address.port)
  const queue = createProcessingQueue({ ...config, redisUrl: proxyUrl.toString() })
  const owner = randomUUID(), project = randomUUID(), asset = randomUUID(), job = randomUUID()
  try {
    await queue.waitUntilReady()
    await pool.query('INSERT INTO users(id,email,password_hash) VALUES($1,$2,$3)', [owner, `redis-${owner}@example.test`, 'not-login-fixture'])
    await pool.query("INSERT INTO projects(id,owner_id,title,type) VALUES($1,$2,'Redis recovery','movie_recap')", [project, owner])
    await pool.query("INSERT INTO media_assets(id,owner_id,original_name,display_name,declared_mime,size,media_type,checksum,final_key) VALUES($1,$2,'test.mp4','test.mp4','video/mp4',1,'video','AAAAAAAAAAAAAAAAAAAAAA==',$3)", [asset, owner, `final/${owner}/${asset}/${randomUUID()}`])
    await pool.query('INSERT INTO processing_jobs(id,owner_id,project_id,asset_id,idempotency_key) VALUES($1,$2,$3,$4,$5)', [job, owner, project, asset, randomUUID()])
    await pool.query('INSERT INTO processing_outbox(job_id,generation) VALUES($1,1)', [job])
    offline = true
    for (const socket of sockets) socket.destroy()
    await delay(40)
    await expect(dispatchOutbox(queue, config)).rejects.toBeDefined()
    const durable = await pool.query('SELECT j.status,o.published_at FROM processing_jobs j JOIN processing_outbox o ON o.job_id=j.id WHERE j.id=$1', [job])
    expect(durable.rows[0]).toEqual({ status: 'queued', published_at: null })
    offline = false
    await queue.disconnect()
    const restored = createProcessingQueue({ ...config, redisUrl: proxyUrl.toString() })
    await restored.waitUntilReady()
    try {
      await dispatchOutbox(restored, config)
      expect((await restored.getJob(`${job}-1`))?.data).toEqual({ jobId: job, generation: 1 })
      await (await restored.getJob(`${job}-1`))?.remove()
    } finally { await restored.close() }
  } finally {
    await queue.disconnect().catch(() => {})
    await queue.close().catch(() => {})
    for (const socket of sockets) socket.destroy()
    const stopped = Promise.withResolvers<void>()
    proxy.close(() => stopped.resolve())
    await stopped.promise
    await pool.query('DELETE FROM processing_jobs WHERE id=$1', [job])
    await pool.query('DELETE FROM media_assets WHERE id=$1', [asset])
    await pool.query('DELETE FROM users WHERE id=$1', [owner])
  }
})
