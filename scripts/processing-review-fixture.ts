import { randomUUID, createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { db, pool } from '../db/client.js'
import { users, userProfiles } from '../db/schema.js'
import { config } from '../server/config.js'
import { buildServer } from '../server/app.js'
import { initialize, issueUploadUrl, completeUpload } from '../server/media/service.js'
import { assertLocalTestStorage, getStorageConfig } from '../server/storage/config.js'
import argon2 from 'argon2'

if (config.NODE_ENV !== 'test' || !new URL(config.DATABASE_URL).pathname.endsWith('_review_test')) throw new Error('Fixture only supports explicitly isolated _review_test database')
const storage = getStorageConfig()
if (!storage) throw new Error('Fixture requires explicit test storage')
assertLocalTestStorage(storage)
const [fixturePath, privateOutput] = process.argv.slice(2)
if (!fixturePath || !privateOutput) throw new Error('Usage: tsx scripts/processing-review-fixture.ts GENERATED_MP4 PRIVATE_ENV_OUTPUT')
const id = randomUUID(), email = `phase3a-review-${id}@example.test`, password = randomUUID() + randomUUID()
const app = await buildServer()
try {
  const bytes = await readFile(fixturePath), checksum = createHash('md5').update(bytes).digest('base64')
  await db.insert(users).values({ id, email, passwordHash: await argon2.hash(password), emailVerifiedAt: new Date() })
  await db.insert(userProfiles).values({ userId: id, displayName: 'Phase 3A isolated reviewer' })
  const response = await app.inject({ method: 'POST', url: '/api/v1/auth/login', remoteAddress: '127.0.0.198', payload: { email, password } })
  if (response.statusCode !== 200) throw new Error('Fixture login failed')
  const cookie = response.cookies.map((value) => `${value.name}=${value.value}`).join('; '), csrf = response.cookies.find((value) => value.name === 'capdub_csrf')!.value
  const project = await app.inject({ method: 'POST', url: '/api/v1/projects', remoteAddress: '127.0.0.198', headers: { cookie, 'x-csrf-token': csrf, 'idempotency-key': randomUUID() }, payload: { title: 'Phase 3A real processing verification', type: 'movie_recap' } })
  if (project.statusCode !== 201) throw new Error('Fixture project failed')
  const projectId = project.json().project.id
  const upload = await initialize(id, projectId, randomUUID(), { fileName: 'generated-pressure.mp4', mimeType: 'video/mp4', size: bytes.length, checksum })
  const signed = await issueUploadUrl(id, upload.id, { checksum })
  const result = await fetch(signed.url, { method: 'PUT', headers: signed.headers, body: new Uint8Array(bytes) })
  await result.body?.cancel()
  if (!result.ok) throw new Error('Fixture storage failed')
  await completeUpload(id, upload.id)
  await writeFile(privateOutput, Object.entries({ MEASURE_COOKIE: cookie, MEASURE_CSRF: csrf, MEASURE_EMAIL: email, MEASURE_PASSWORD: password, PROJECT_ID: projectId, ASSET_ID: upload.assetId }).map(([key, value]) => `${key}=${JSON.stringify(value)}`).join('\n') + '\n', { mode: 0o600 })
  console.log(JSON.stringify({ projectId, assetId: upload.assetId, fixtureBytes: bytes.length, privateSessionWritten: true }))
} finally { await app.close(); await pool.end() }
