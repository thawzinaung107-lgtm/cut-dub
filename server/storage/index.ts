import { getStorageConfig } from './config.js'
import { S3ObjectStorage } from './s3.js'
import { StorageError, type ObjectStorage } from './types.js'

export * from './types.js'
export { assertLocalTestStorage, getMediaLimits, getStorageConfig, mediaLimits, type MediaLimits, type StorageConfig } from './config.js'

let singleton: ObjectStorage | undefined

/** No storage environment is required to start authentication/project routes. */
export function getObjectStorage(): ObjectStorage | null {
  if (singleton) return singleton
  try {
    const config = getStorageConfig()
    if (!config) return null
    singleton = new S3ObjectStorage(config)
    return singleton
  } catch { throw new StorageError('STORAGE_UNAVAILABLE') }
}
