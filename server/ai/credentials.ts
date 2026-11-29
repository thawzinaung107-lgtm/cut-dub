import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from 'node:crypto'

/**
 * Versioned authenticated encryption for AI provider credentials.
 *
 * Format: `v1.<keyId>.<iv-b64url>.<tag-b64url>.<ciphertext-b64url>`
 *
 * AES-256-GCM with a fresh 96-bit random IV per operation and a key identifier so keys can be
 * rotated: `AI_CREDENTIAL_KEYS` holds `id:base64key` pairs and `AI_CREDENTIAL_ACTIVE_KEY_ID`
 * selects the key used for new writes. Old ciphertexts stay decryptable while their key id is
 * still configured, so rotation is: add a new key, switch the active id, re-encrypt on write.
 */
export class CredentialError extends Error {
  constructor(public readonly code: 'AI_CREDENTIAL_KEY_INVALID' | 'AI_CREDENTIAL_DECRYPT_FAILED' | 'AI_CREDENTIAL_KEY_UNKNOWN') {
    super(code)
    this.name = 'CredentialError'
  }
}

export interface CredentialKeys {
  activeKeyId: string
  keys: ReadonlyMap<string, Buffer>
}

const FORMAT_VERSION = 'v1'
const KEY_BYTES = 32
const IV_BYTES = 12

/** Parse `AI_CREDENTIAL_KEYS` (`id:base64key[,id:base64key]`) and the active key id. Fails closed. */
export function getCredentialKeys(env: NodeJS.ProcessEnv = process.env): CredentialKeys {
  const raw = env.AI_CREDENTIAL_KEYS
  const activeKeyId = env.AI_CREDENTIAL_ACTIVE_KEY_ID
  if (!raw || !activeKeyId) throw new CredentialError('AI_CREDENTIAL_KEY_INVALID')
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(activeKeyId)) throw new CredentialError('AI_CREDENTIAL_KEY_INVALID')
  const keys = new Map<string, Buffer>()
  for (const entry of raw.split(',')) {
    const separator = entry.indexOf(':')
    if (separator < 1) throw new CredentialError('AI_CREDENTIAL_KEY_INVALID')
    const id = entry.slice(0, separator).trim()
    const encoded = entry.slice(separator + 1).trim()
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(id) || keys.has(id)) throw new CredentialError('AI_CREDENTIAL_KEY_INVALID')
    let key: Buffer
    try { key = Buffer.from(encoded, 'base64') } catch { throw new CredentialError('AI_CREDENTIAL_KEY_INVALID') }
    if (key.length !== KEY_BYTES || key.toString('base64').replace(/=+$/, '') !== encoded.replace(/=+$/, '')) throw new CredentialError('AI_CREDENTIAL_KEY_INVALID')
    keys.set(id, key)
  }
  if (!keys.has(activeKeyId)) throw new CredentialError('AI_CREDENTIAL_KEY_INVALID')
  return { activeKeyId, keys }
}

/** Generate a compliant 256-bit key for operator provisioning; never logged automatically. */
export function generateCredentialKey(): string { return randomBytes(KEY_BYTES).toString('base64') }

export function encryptCredential(plaintext: string, keys: CredentialKeys): string {
  if (!plaintext) throw new CredentialError('AI_CREDENTIAL_KEY_INVALID')
  const key = keys.keys.get(keys.activeKeyId)
  if (!key) throw new CredentialError('AI_CREDENTIAL_KEY_UNKNOWN')
  const iv = randomBytes(IV_BYTES)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  // Bind the key id and format version as additional authenticated data: a ciphertext cannot be
  // relabelled to a different key id or format and still decrypt.
  cipher.setAAD(Buffer.from(`${FORMAT_VERSION}.${keys.activeKeyId}`))
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return [FORMAT_VERSION, keys.activeKeyId, iv.toString('base64url'), tag.toString('base64url'), ciphertext.toString('base64url')].join('.')
}

export function decryptCredential(payload: string, keys: CredentialKeys): string {
  const parts = payload.split('.')
  if (parts.length !== 5 || parts[0] !== FORMAT_VERSION) throw new CredentialError('AI_CREDENTIAL_DECRYPT_FAILED')
  const [, keyId, ivPart, tagPart, dataPart] = parts
  const key = keys.keys.get(keyId)
  if (!key) throw new CredentialError('AI_CREDENTIAL_KEY_UNKNOWN')
  let iv: Buffer, tag: Buffer, data: Buffer
  try {
    iv = Buffer.from(ivPart, 'base64url')
    tag = Buffer.from(tagPart, 'base64url')
    data = Buffer.from(dataPart, 'base64url')
  } catch { throw new CredentialError('AI_CREDENTIAL_DECRYPT_FAILED') }
  if (iv.length !== IV_BYTES || tag.length !== 16) throw new CredentialError('AI_CREDENTIAL_DECRYPT_FAILED')
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAAD(Buffer.from(`${FORMAT_VERSION}.${keyId}`))
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8')
  } catch { throw new CredentialError('AI_CREDENTIAL_DECRYPT_FAILED') }
}

/** Constant-time comparison used when matching masked hints; never compared with `===`. */
export function safeEqualStrings(left: string, right: string): boolean {
  const a = Buffer.from(left), b = Buffer.from(right)
  return a.length === b.length && timingSafeEqual(a, b)
}

/** Masked display hint derived from the plaintext without retaining it. */
export function credentialMask(plaintext: string): string {
  if (plaintext.length <= 8) return '••••'
  return `${plaintext.slice(0, 3)}••••••${plaintext.slice(-4)}`
}
