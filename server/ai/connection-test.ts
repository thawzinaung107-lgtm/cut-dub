import { pool } from '../../db/client.js'
import type { AiConnectionTestResult, ConnectionResult } from '../../shared/ai.js'
import { getAiConfig } from './config.js'
import { assertDestination, DestinationError, joinProviderUrl } from './destination.js'
import { getDestinationPolicy } from './destination.js'
import { getProviderRow, providerCredential } from './service.js'

export class AiConnectionError extends Error {
  constructor(public readonly result: ConnectionResult, public readonly detail: string | null) { super(result); this.name = 'AiConnectionError' }
}

const MODELS_PATH: Record<string, string> = { openai_chat: '/v1/models', openai_responses: '/v1/models', mock: '/v1/models' }
const DESCRIPTIONS: Record<ConnectionResult, string> = {
  success: 'Endpoint reachable and credentials accepted',
  dns_failure: 'Hostname could not be resolved',
  network_failure: 'Connection could not be established',
  invalid_credentials: 'The provider rejected the credentials',
  unsupported_endpoint: 'The endpoint does not expose the expected API',
  invalid_model: 'The requested model is not available',
  rate_limited: 'The provider rate-limited the check',
  timeout: 'The provider did not respond in time',
  provider_server_error: 'The provider returned a server error',
  blocked_destination: 'The destination is not permitted by the outbound policy',
}

/**
 * Connectivity check: lists models with the configured credential. A successful list is NOT proof
 * that generation works, so `inferenceVerified` stays false and the kind is recorded as connectivity.
 */
export async function testConnection(actorId: string, providerId: string): Promise<AiConnectionTestResult> {
  const provider = await getProviderRow(providerId)
  const config = getAiConfig()
  const policy = getDestinationPolicy()
  const checkedAt = new Date().toISOString()
  const path = MODELS_PATH[provider.protocol]
  const finish = async (result: ConnectionResult, latencyMs: number | null, modelCount: number | null, detail: string | null): Promise<AiConnectionTestResult> => {
    await pool.query("UPDATE ai_providers SET health=$2,health_checked_at=now(),health_detail=$3,updated_at=now() WHERE id=$1", [providerId, result === 'success' ? 'healthy' : result === 'rate_limited' || result === 'timeout' ? 'degraded' : 'unhealthy', `${result}: ${DESCRIPTIONS[result]}`])
    await pool.query('INSERT INTO ai_provider_health_checks(provider_id,kind,result,latency_ms,model_count,detail,checked_by) VALUES($1,$2,$3,$4,$5,$6,$7)', [providerId, 'connectivity', result, latencyMs, modelCount, detail, actorId])
    await pool.query("INSERT INTO ai_provider_audit_events(provider_id,actor_id,event_type,detail) VALUES($1,$2,'connection_tested',$3)", [providerId, actorId, JSON.stringify({ result, kind: 'connectivity' })])
    return { providerId, result, kind: 'connectivity', latencyMs, modelCount, inferenceVerified: false, detail, checkedAt }
  }
  if (!path) return finish('unsupported_endpoint', null, null, DESCRIPTIONS.unsupported_endpoint)
  if (provider.protocol !== 'mock' && !provider.credential_ciphertext) return finish('invalid_credentials', null, null, 'No credential is configured')
  let credential: string | null = null
  try { credential = await providerCredential(providerId) } catch { return finish('invalid_credentials', null, null, 'Stored credential could not be decrypted') }
  const endpoint = joinProviderUrl(new URL(provider.base_url), path)
  const started = Date.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('timeout')), Math.min(provider.connect_timeout_ms, config.maxRequestMs))
  timer.unref()
  try {
    await assertDestination(endpoint.toString(), policy)
    const response = await fetch(endpoint, { method: 'GET', headers: { accept: 'application/json', ...(credential ? { authorization: `Bearer ${credential}` } : {}) }, redirect: 'error', signal: controller.signal })
    const latencyMs = Date.now() - started
    if (response.status === 401 || response.status === 403) { await response.body?.cancel(); return finish('invalid_credentials', latencyMs, null, DESCRIPTIONS.invalid_credentials) }
    if (response.status === 404) { await response.body?.cancel(); return finish('unsupported_endpoint', latencyMs, null, DESCRIPTIONS.unsupported_endpoint) }
    if (response.status === 429) { await response.body?.cancel(); return finish('rate_limited', latencyMs, null, DESCRIPTIONS.rate_limited) }
    if (response.status >= 500) { await response.body?.cancel(); return finish('provider_server_error', latencyMs, null, DESCRIPTIONS.provider_server_error) }
    if (!response.ok) { await response.body?.cancel(); return finish('unsupported_endpoint', latencyMs, null, DESCRIPTIONS.unsupported_endpoint) }
    const text = await response.text()
    if (Buffer.byteLength(text) > config.maxResponseBytes) return finish('unsupported_endpoint', latencyMs, null, DESCRIPTIONS.unsupported_endpoint)
    let count: number | null = null
    try {
      const parsed: unknown = JSON.parse(text)
      if (parsed && typeof parsed === 'object' && 'data' in parsed && Array.isArray(parsed.data)) count = parsed.data.length
      else return finish('unsupported_endpoint', latencyMs, null, DESCRIPTIONS.unsupported_endpoint)
    } catch { return finish('unsupported_endpoint', latencyMs, null, DESCRIPTIONS.unsupported_endpoint) }
    return finish('success', latencyMs, count, DESCRIPTIONS.success)
  } catch (error) {
    const latencyMs = Date.now() - started
    if (error instanceof DestinationError) return finish('blocked_destination', latencyMs, null, DESCRIPTIONS.blocked_destination)
    if (controller.signal.aborted) return finish('timeout', latencyMs, null, DESCRIPTIONS.timeout)
    return finish('network_failure', latencyMs, null, DESCRIPTIONS.network_failure)
  } finally { clearTimeout(timer) }
}
