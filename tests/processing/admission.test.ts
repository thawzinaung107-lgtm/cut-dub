import { randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { db, pool } from '../../db/client.js'
import { createJob } from '../../server/processing/service.js'

if (process.env.NODE_ENV !== 'test' || !new URL(process.env.DATABASE_URL!).pathname.endsWith('_test')) throw new Error('Admission tests require isolated database')
let owner: string, project: string, asset: string
const original = { free: process.env.PROCESSING_MIN_FREE_BYTES, quota: process.env.PROCESSING_TEMP_QUOTA_BYTES }
beforeAll(async () => {
  await migrate(db, { migrationsFolder: './migrations' })
  owner = randomUUID(); project = randomUUID(); asset = randomUUID()
  await pool.query('INSERT INTO users(id,email,password_hash) VALUES($1,$2,$3)', [owner, `admission-${owner}@example.test`, 'no-login-fixture'])
  await pool.query("INSERT INTO projects(id,owner_id,title,type) VALUES($1,$2,'Resource admission fixture','movie_recap')", [project, owner])
  await pool.query("INSERT INTO media_assets(id,owner_id,original_name,display_name,declared_mime,verified_mime,size,media_type,upload_status,validation_status,checksum,final_key,final_etag) VALUES($1,$2,'source.mp4','source.mp4','video/mp4','video/mp4',2097152,'video','complete','pending_validation','AAAAAAAAAAAAAAAAAAAAAA==',$3,'fixture-etag')", [asset, owner, `final/${owner}/${asset}`])
  await pool.query('INSERT INTO project_media(project_id,asset_id) VALUES($1,$2)', [project, asset])
})
afterEach(() => {
  if (original.free === undefined) delete process.env.PROCESSING_MIN_FREE_BYTES; else process.env.PROCESSING_MIN_FREE_BYTES = original.free
  if (original.quota === undefined) delete process.env.PROCESSING_TEMP_QUOTA_BYTES; else process.env.PROCESSING_TEMP_QUOTA_BYTES = original.quota
})
afterAll(async () => {
  await pool.query('DELETE FROM processing_jobs WHERE owner_id=$1', [owner])
  await pool.query('DELETE FROM project_media WHERE asset_id=$1', [asset])
  await pool.query('DELETE FROM media_assets WHERE id=$1', [asset])
  await pool.query('DELETE FROM users WHERE id=$1', [owner])
  await pool.end()
})
describe('processing admission without host exhaustion', () => {
  it('refuses input beyond temporary quota before persisting a job or outbox', async () => {
    process.env.PROCESSING_TEMP_QUOTA_BYTES = '1048576'
    await expect(createJob(owner, project, asset, randomUUID())).rejects.toMatchObject({ status: 503 })
    expect((await pool.query('SELECT id FROM processing_jobs WHERE owner_id=$1', [owner])).rowCount).toBe(0)
  })
})
