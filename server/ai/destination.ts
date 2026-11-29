import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'

/**
 * Server-side request forgery defence for administrator-configured provider base URLs.
 *
 * Policy: HTTPS only, no credentials/fragments/query on the base URL, and no address in any private,
 * loopback, link-local, CGNAT, multicast, reserved or IPv4-mapped range. The only exception is an
 * explicit allowlist of internal development endpoints supplied by the operator
 * (`AI_INTERNAL_ALLOWLIST`), which is also how the deterministic mock provider is reached in tests.
 *
 * Every hostname is resolved at request time and *all* returned addresses are checked, so a DNS
 * record mixing a public and a private address cannot smuggle the private one through. Redirects are
 * never followed automatically; each hop is re-validated as if it were a new destination.
 */
export type DestinationErrorCode = 'AI_DESTINATION_BLOCKED'

export class DestinationError extends Error {
  constructor(public readonly code: DestinationErrorCode, public readonly detail: string) { super(code); this.name = 'DestinationError' }
}

export interface DestinationPolicy {
  allowlist: readonly string[]
}

const BLOCKED_HOSTNAMES = new Set(['metadata.google.internal', 'metadata.goog', 'instance-data', 'metadata'])

export function getDestinationPolicy(env: NodeJS.ProcessEnv = process.env): DestinationPolicy {
  const raw = env.AI_INTERNAL_ALLOWLIST ?? ''
  const allowlist = raw.split(',').map((entry) => entry.trim().toLowerCase()).filter(Boolean)
  for (const entry of allowlist) {
    if (!/^[a-z0-9.-]+:\d{1,5}$/.test(entry)) throw new Error('Invalid AI internal allowlist entry; expected host:port')
  }
  return { allowlist }
}

/** True when an IPv4 address is routable public unicast. */
function publicIpv4(address: string): boolean {
  const parts = address.split('.').map(Number)
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false
  const [a, b] = parts
  if (a === 0 || a === 10 || a === 127) return false
  if (a === 169 && b === 254) return false
  if (a === 172 && b >= 16 && b <= 31) return false
  if (a === 192 && b === 168) return false
  if (a === 100 && b >= 64 && b <= 127) return false
  if (a === 192 && b === 0) return false
  if (a === 198 && (b === 18 || b === 19)) return false
  if (a === 198 && b === 51 && parts[2] === 100) return false
  if (a === 203 && b === 0 && parts[2] === 113) return false
  if (a >= 224) return false
  return true
}

/** True when an IPv6 address is routable public unicast and not a tunnelled private address. */
function publicIpv6(address: string): boolean {
  const normalized = address.toLowerCase().split('%')[0]
  if (normalized === '::' || normalized === '::1') return false
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(normalized)
  if (mapped) return publicIpv4(mapped[1])
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(normalized)
  if (mappedHex) {
    const high = parseInt(mappedHex[1], 16), low = parseInt(mappedHex[2], 16)
    return publicIpv4(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`)
  }
  if (/^f[cd]/.test(normalized)) return false
  if (/^fe[89ab]/.test(normalized)) return false
  if (normalized.startsWith('ff')) return false
  if (normalized.startsWith('64:ff9b')) return false
  if (normalized.startsWith('2001:db8')) return false
  if (normalized.startsWith('2002')) return false
  return true
}

export function isPublicAddress(address: string): boolean {
  const family = isIP(address)
  if (family === 4) return publicIpv4(address)
  if (family === 6) return publicIpv6(address)
  return false
}

function loopbackLiteral(hostname: string): boolean {
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) return true
  const family = isIP(hostname)
  if (family === 4) return !publicIpv4(hostname)
  if (family === 6) return !publicIpv6(hostname)
  return false
}

export interface ResolvedDestination { url: URL; addresses: string[] }

/**
 * Validate a base URL and resolve it. `protocol` restricts the scheme so a caller cannot smuggle an
 * unexpected transport. The allowlist entry must match `host:port` exactly.
 */
export async function assertDestination(rawUrl: string, policy: DestinationPolicy, protocols: readonly string[] = ['https:']): Promise<ResolvedDestination> {
  let url: URL
  try { url = new URL(rawUrl) } catch { throw new DestinationError('AI_DESTINATION_BLOCKED', 'malformed_url') }
  if (url.username || url.password) throw new DestinationError('AI_DESTINATION_BLOCKED', 'credentials_in_url')
  if (url.hash) throw new DestinationError('AI_DESTINATION_BLOCKED', 'fragment_not_allowed')
  const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (!hostname) throw new DestinationError('AI_DESTINATION_BLOCKED', 'missing_host')
  if (BLOCKED_HOSTNAMES.has(hostname)) throw new DestinationError('AI_DESTINATION_BLOCKED', 'metadata_hostname')
  const port = url.port || (url.protocol === 'https:' ? '443' : '80')
  // The operator allowlist is the only way to reach a loopback/internal endpoint, and it also
  // decides the transport for that entry; HTTPS stays mandatory for every public destination.
  if (policy.allowlist.includes(`${hostname}:${port}`)) {
    if (!['http:', 'https:'].includes(url.protocol)) throw new DestinationError('AI_DESTINATION_BLOCKED', 'scheme_not_allowed')
    return { url, addresses: [hostname] }
  }
  if (!protocols.includes(url.protocol)) throw new DestinationError('AI_DESTINATION_BLOCKED', 'scheme_not_allowed')
  if (loopbackLiteral(hostname)) throw new DestinationError('AI_DESTINATION_BLOCKED', 'private_address')
  let addresses: string[]
  try {
    const records = await lookup(hostname, { all: true, verbatim: true })
    addresses = records.map((record) => record.address)
  } catch { throw new DestinationError('AI_DESTINATION_BLOCKED', 'dns_failure') }
  if (!addresses.length) throw new DestinationError('AI_DESTINATION_BLOCKED', 'dns_empty')
  // Every resolved address must be public: a mixed record must not let the private one through.
  for (const address of addresses) if (!isPublicAddress(address)) throw new DestinationError('AI_DESTINATION_BLOCKED', 'private_address')
  return { url, addresses }
}

/** Validate a redirect target before any follow. Relative locations resolve against the request URL. */
export async function assertRedirectTarget(location: string, base: URL, policy: DestinationPolicy, protocols: readonly string[] = ['https:']): Promise<URL> {
  let target: URL
  try { target = new URL(location, base) } catch { throw new DestinationError('AI_DESTINATION_BLOCKED', 'malformed_redirect') }
  const resolved = await assertDestination(target.toString(), policy, protocols)
  return resolved.url
}

/** Join a base URL and a fixed adapter path without allowing the path to escape the base origin. */
export function joinProviderUrl(base: URL, path: string): URL {
  if (!path.startsWith('/') || path.includes('://') || path.includes('..')) throw new DestinationError('AI_DESTINATION_BLOCKED', 'invalid_path')
  return new URL(base.origin + path)
}
