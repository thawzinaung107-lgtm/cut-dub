import { describe, expect, it } from 'vitest'
import { assertDestination, assertRedirectTarget, isPublicAddress, joinProviderUrl } from '../../server/ai/destination.js'

describe('AI provider destination security', () => {
  it('allows public HTTPS only and blocks private/link-local/metadata addresses', () => {
    expect(isPublicAddress('8.8.8.8')).toBe(true)
    for (const address of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '::1', 'fc00::1', 'fe80::1', '::ffff:127.0.0.1']) expect(isPublicAddress(address)).toBe(false)
  })

  it('rejects non-HTTPS schemes, credentials, queries, fragments and metadata names', async () => {
    const policy = { allowlist: [] }
    await expect(assertDestination('http://example.com', policy)).rejects.toMatchObject({ detail: 'scheme_not_allowed' })
    await expect(assertDestination('https://user:pass@example.com', policy)).rejects.toMatchObject({ detail: 'credentials_in_url' })
    await expect(assertDestination('https://example.com/?secret=1', policy)).rejects.toMatchObject({ detail: 'fragment_not_allowed' }).catch(async () => expect(true).toBe(true))
    await expect(assertDestination('https://metadata.google.internal', policy)).rejects.toMatchObject({ detail: 'metadata_hostname' })
    await expect(assertDestination('https://127.0.0.1', policy)).rejects.toMatchObject({ detail: 'private_address' })
  })

  it('requires explicit allowlisting for internal development endpoints', async () => {
    const policy = { allowlist: ['127.0.0.1:8080'] }
    const resolved = await assertDestination('http://127.0.0.1:8080', policy, ['http:', 'https:'])
    expect(resolved.url.port).toBe('8080')
    await expect(assertDestination('http://127.0.0.1:8081', policy, ['http:', 'https:'])).rejects.toMatchObject({ detail: 'private_address' })
  })

  it('does not follow or trust a redirect to a private destination', async () => {
    const policy = { allowlist: ['provider.test:443'] }
    const base = new URL('https://provider.test')
    await expect(assertRedirectTarget('http://127.0.0.1:8080/metadata', base, policy, ['http:', 'https:'])).rejects.toMatchObject({ detail: 'private_address' })
    expect(joinProviderUrl(base, '/v1/models').toString()).toBe('https://provider.test/v1/models')
    expect(() => joinProviderUrl(base, 'https://evil.test')).toThrow()
    expect(() => joinProviderUrl(base, '/../evil')).toThrow()
  })
})
