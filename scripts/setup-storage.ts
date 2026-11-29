import {
  CreateBucketCommand, DeleteObjectCommand, GetBucketCorsCommand, GetBucketPolicyCommand,
  GetPublicAccessBlockCommand, HeadBucketCommand, PutBucketCorsCommand, PutObjectCommand, PutPublicAccessBlockCommand,
} from '@aws-sdk/client-s3'
import { randomUUID } from 'node:crypto'
import { assertLocalTestStorage, getStorageConfig } from '../server/storage/config.js'
import { createS3Client } from '../server/storage/s3.js'

const config = getStorageConfig()
if (!config) throw new Error('Explicit STORAGE_* configuration is required')
assertLocalTestStorage(config)
if (process.env.STORAGE_SETUP_CONFIRM !== config.bucket) throw new Error('Set STORAGE_SETUP_CONFIRM to the exact test bucket name to permit local setup')
const origins = (process.env.STORAGE_CORS_ORIGINS ?? '').split(',').filter(Boolean)
if (!origins.length || origins.length > 10) throw new Error('Explicit STORAGE_CORS_ORIGINS is required (comma-separated exact origins)')
for (const origin of origins) {
  const url = new URL(origin)
  if (origin !== url.origin || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || origin.includes('*')) throw new Error('CORS origins must be exact HTTP(S) origins without paths or wildcards')
}
const client = createS3Client(config)
const sendOptions = () => ({ abortSignal: AbortSignal.timeout(config.requestTimeoutMs) })
try {
  try { await client.send(new HeadBucketCommand({ Bucket: config.bucket }), sendOptions()) }
  catch (error) {
    if (!error || typeof error !== 'object' || !('$metadata' in error) || !error.$metadata || typeof error.$metadata !== 'object' || !('httpStatusCode' in error.$metadata) || error.$metadata.httpStatusCode !== 404) throw error
    if (config.region !== 'us-east-1') throw new Error('Local test setup requires region us-east-1')
    await client.send(new CreateBucketCommand({ Bucket: config.bucket }), sendOptions())
  }
  // A new S3 bucket is private. Refuse pre-existing policies rather than replacing
  // unknown grants or relying on provider-specific anonymous-principal conditions.
  try {
    await client.send(new GetBucketPolicyCommand({ Bucket: config.bucket }), sendOptions())
    throw new Error('Local test setup requires a bucket without an existing policy')
  } catch (error) {
    if (!(error instanceof Error) || error.name !== 'NoSuchBucketPolicy') throw error
  }
  await client.send(new PutPublicAccessBlockCommand({ Bucket: config.bucket, PublicAccessBlockConfiguration: { BlockPublicAcls: true, IgnorePublicAcls: true, BlockPublicPolicy: true, RestrictPublicBuckets: true } }), sendOptions())
  const block = await client.send(new GetPublicAccessBlockCommand({ Bucket: config.bucket }), sendOptions())
  const protection = block.PublicAccessBlockConfiguration
  if (!protection?.BlockPublicAcls || !protection.IgnorePublicAcls || !protection.BlockPublicPolicy || !protection.RestrictPublicBuckets) throw new Error('Storage public access protections were not persisted')
  await client.send(new PutBucketCorsCommand({ Bucket: config.bucket, CORSConfiguration: { CORSRules: [{
    AllowedOrigins: origins, AllowedMethods: ['GET', 'HEAD', 'PUT'],
    AllowedHeaders: ['content-type', 'content-md5', 'content-disposition', 'cache-control', 'range'],
    ExposeHeaders: ['ETag', 'Content-Length', 'Content-Range', 'Accept-Ranges'], MaxAgeSeconds: 300,
  }] } }), sendOptions())
  await client.send(new GetBucketCorsCommand({ Bucket: config.bucket }), sendOptions())
  const url = new URL(`${config.endpoint}/${config.bucket}`)
  url.searchParams.set('list-type', '2')
  const response = await fetch(url, { signal: AbortSignal.timeout(config.requestTimeoutMs) })
  await response.body?.cancel()
  if (response.status !== 403) throw new Error('Storage private-bucket verification failed: anonymous listing was not denied')
  const probeKey = `staging/setup-${randomUUID()}`
  try {
    await client.send(new PutObjectCommand({ Bucket: config.bucket, Key: probeKey, Body: 'private-storage-probe', ContentType: 'application/octet-stream', ContentDisposition: 'attachment' }), sendOptions())
    const read = await fetch(`${config.endpoint}/${config.bucket}/${probeKey}`, { signal: AbortSignal.timeout(config.requestTimeoutMs) })
    await read.body?.cancel()
    if (read.status !== 403) throw new Error('Storage private-bucket verification failed: anonymous object read was not denied')
  } finally {
    await client.send(new DeleteObjectCommand({ Bucket: config.bucket, Key: probeKey }), sendOptions())
  }
  console.log('Local test storage configured: verified PublicAccessBlock, denied anonymous listing and object reads, exact-origin CORS')
} catch {
  throw new Error('Local test storage setup failed; requires no existing bucket policy, persisted PublicAccessBlock, denied anonymous reads/listing, and exact-origin CORS')
} finally { client.destroy() }
