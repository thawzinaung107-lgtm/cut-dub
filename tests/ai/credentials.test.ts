import { describe, expect, it } from 'vitest'
import {
  CredentialError, credentialMask, decryptCredential, encryptCredential, generateCredentialKey, getCredentialKeys,
} from '../../server/ai/credentials.js'

const keyA = generateCredentialKey()
const keyB = generateCredentialKey()
const env = (extra: Record<string, string> = {}) => ({ AI_CREDENTIAL_KEYS: `k1:${keyA}`, AI_CREDENTIAL_ACTIVE_KEY_ID: 'k1', ...extra }) as NodeJS.ProcessEnv

describe('AI credential encryption', () => {
  it('round-trips an API key with AES-256-GCM and never stores the plaintext', () => {
    const keys = getCredentialKeys(env())
    const ciphertext = encryptCredential('sk-test-abcdef0123456789', keys)
    expect(ciphertext.startsWith('v1.k1.')).toBe(true)
    expect(ciphertext).not.toContain('sk-test')
    expect(decryptCredential(ciphertext, keys)).toBe('sk-test-abcdef0123456789')
  })

  it('uses a unique nonce for every encryption of identical plaintext', () => {
    const keys = getCredentialKeys(env())
    const first = encryptCredential('same-secret-value', keys)
    const second = encryptCredential('same-secret-value', keys)
    expect(first).not.toBe(second)
    expect(first.split('.')[2]).not.toBe(second.split('.')[2])
    expect(decryptCredential(first, keys)).toBe(decryptCredential(second, keys))
  })

  it('fails closed on tampered ciphertext, tag, or relabelled key id', () => {
    const keys = getCredentialKeys(env())
    const parts = encryptCredential('tamper-me', keys).split('.')
    const tampered = [...parts]
    tampered[4] = Buffer.from('different-payload').toString('base64url')
    expect(() => decryptCredential(tampered.join('.'), keys)).toThrow(CredentialError)
    const tagFlipped = [...parts]
    tagFlipped[3] = Buffer.from('0'.repeat(16)).toString('base64url')
    expect(() => decryptCredential(tagFlipped.join('.'), keys)).toThrow(CredentialError)
    const relabelled = [...parts]
    relabelled[1] = 'other'
    expect(() => decryptCredential(relabelled.join('.'), keys)).toThrow(CredentialError)
    expect(() => decryptCredential('not-a-valid-payload', keys)).toThrow(CredentialError)
  })

  it('rejects malformed or missing key configuration instead of defaulting to a weak key', () => {
    expect(() => getCredentialKeys({} as NodeJS.ProcessEnv)).toThrow(CredentialError)
    expect(() => getCredentialKeys({ AI_CREDENTIAL_KEYS: `k1:${keyA}` } as NodeJS.ProcessEnv)).toThrow(CredentialError)
    expect(() => getCredentialKeys({ AI_CREDENTIAL_KEYS: 'k1:short', AI_CREDENTIAL_ACTIVE_KEY_ID: 'k1' } as NodeJS.ProcessEnv)).toThrow(CredentialError)
    expect(() => getCredentialKeys({ AI_CREDENTIAL_KEYS: `k1:${keyA}`, AI_CREDENTIAL_ACTIVE_KEY_ID: 'k9' } as NodeJS.ProcessEnv)).toThrow(CredentialError)
    expect(() => getCredentialKeys({ AI_CREDENTIAL_KEYS: `bad id:${keyA}`, AI_CREDENTIAL_ACTIVE_KEY_ID: 'bad id' } as NodeJS.ProcessEnv)).toThrow(CredentialError)
  })

  it('supports key rotation while old ciphertext remains decryptable', () => {
    const original = getCredentialKeys(env())
    const ciphertext = encryptCredential('rotate-me', original)
    // Operator adds a new key and switches the active id; the old id stays configured.
    const rotated = getCredentialKeys({ AI_CREDENTIAL_KEYS: `k1:${keyA},k2:${keyB}`, AI_CREDENTIAL_ACTIVE_KEY_ID: 'k2' } as NodeJS.ProcessEnv)
    expect(decryptCredential(ciphertext, rotated)).toBe('rotate-me')
    const reencrypted = encryptCredential('rotate-me', rotated)
    expect(reencrypted.split('.')[1]).toBe('k2')
    expect(decryptCredential(reencrypted, rotated)).toBe('rotate-me')
    // After retiring k1, old ciphertext must fail clearly rather than silently returning garbage.
    const retired = getCredentialKeys({ AI_CREDENTIAL_KEYS: `k2:${keyB}`, AI_CREDENTIAL_ACTIVE_KEY_ID: 'k2' } as NodeJS.ProcessEnv)
    expect(() => decryptCredential(ciphertext, retired)).toThrow(/AI_CREDENTIAL_KEY_UNKNOWN/)
  })

  it('masks secrets for display without revealing the middle', () => {
    expect(credentialMask('sk-abcdefghijklmnop')).toBe('sk-••••••mnop')
    expect(credentialMask('short')).toBe('••••')
  })
})
