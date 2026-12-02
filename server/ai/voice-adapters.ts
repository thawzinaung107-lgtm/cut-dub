import { z } from 'zod'
import { isVoiceProtocol, type VoiceProtocol } from '../../shared/ai.js'
import { voiceConfigSchema, type VoiceConfig } from '../../shared/voice.js'
import { assertDestination, DestinationError, type DestinationPolicy } from './destination.js'

export const MAX_VOICE_TEXT_CHARACTERS = 8000
export const MAX_VOICE_AUDIO_BYTES = 32 * 1024 * 1024
export const MAX_VOICE_RESPONSE_BYTES = 64 * 1024
export interface VoiceProvider {
  protocol: VoiceProtocol; baseUrl: string; apiKey: string; modelRecordId: string; providerId: string; modelId: string
  requestTimeoutMs?: number; maxAudioBytes?: number; destinationPolicy?: DestinationPolicy
}
export interface VoiceCallOptions { signal?: AbortSignal; correlationId?: string; fetchImpl?: typeof fetch; maxRequestMs?: number; maxResponseBytes?: number }
export interface VoiceResult { audio: Uint8Array; mimeType: string; characters: number; usageSource: 'provider_reported' | 'estimated'; synthetic: boolean }
export type VoiceErrorCode = 'AI_REQUEST_INVALID' | 'AI_CAPABILITY_UNSUPPORTED' | 'AI_DESTINATION_BLOCKED' | 'AI_CREDENTIAL_INVALID' | 'AI_RATE_LIMITED' | 'AI_PROVIDER_ERROR' | 'AI_RESPONSE_INVALID' | 'AI_TIMEOUT' | 'AI_CANCELLED'
/** Only a definitive synthesis rejection is retryable after sending. Download failure cannot authorize another synthesis. */
export class VoiceAdapterError extends Error {
  constructor(public readonly code: VoiceErrorCode, public readonly retryable: boolean, public readonly status: number | null = null, public readonly sent = false) { super(code); this.name = 'VoiceAdapterError' }
}
const invalid = () => new VoiceAdapterError('AI_REQUEST_INVALID', false)
const invalidResponse = () => new VoiceAdapterError('AI_RESPONSE_INVALID', false, 200, true)
function validate(provider: VoiceProvider, voice: VoiceConfig, text: string): number {
  const { id: _id, providerId: _providerId, ...config } = voice
  if (!voiceConfigSchema.safeParse(config).success || voice.providerId !== provider.providerId || voice.modelRecordId !== provider.modelRecordId || voice.modelId !== provider.modelId || !voice.enabled || typeof text !== 'string' || !text.trim() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text)) throw invalid()
  let characters = 0
  for (const _character of text) characters++
  if (characters > MAX_VOICE_TEXT_CHARACTERS) throw invalid()
  // A voice identifier is one path component, never an endpoint or traversal instruction.
  if (voice.voiceId === '.' || voice.voiceId === '..' || /[\/?#\\%]/.test(voice.voiceId)) throw invalid()
  return characters
}
async function boundedBody(response: Response, maxBytes: number): Promise<Uint8Array> {
  const length = Number(response.headers.get('content-length') ?? NaN)
  if (Number.isFinite(length) && length > maxBytes) { await response.body?.cancel().catch(() => undefined); throw invalidResponse() }
  if (!response.body) throw invalidResponse()
  const reader = response.body.getReader(), chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) { await reader.cancel().catch(() => undefined); throw invalidResponse() }
      chunks.push(value)
    }
  } finally { reader.releaseLock() }
  if (!total) throw invalidResponse()
  return Buffer.concat(chunks, total)
}
const wireSchema = z.object({ audio_url: z.string().url(), characters: z.number().int().nonnegative().safe().optional(), usage: z.object({ characters: z.number().int().nonnegative().safe() }).optional() })
export interface VoiceAdapter { synthesize(voice: VoiceConfig, text: string, options?: VoiceCallOptions): Promise<VoiceResult> }
class VibiVoiceAdapter implements VoiceAdapter {
  constructor(private readonly provider: VoiceProvider) {}
  async synthesize(voice: VoiceConfig, text: string, options: VoiceCallOptions = {}): Promise<VoiceResult> {
    const characters = validate(this.provider, voice, text)
    const timeout = Math.min(this.provider.requestTimeoutMs ?? 120000, options.maxRequestMs ?? 120000)
    const maxResponse = Math.min(MAX_VOICE_RESPONSE_BYTES, options.maxResponseBytes ?? MAX_VOICE_RESPONSE_BYTES)
    const maxAudio = Math.min(MAX_VOICE_AUDIO_BYTES, this.provider.maxAudioBytes ?? MAX_VOICE_AUDIO_BYTES)
    if (![timeout, maxResponse, maxAudio].every((n) => Number.isSafeInteger(n) && n > 0)) throw invalid()
    let base: URL
    try { base = new URL(this.provider.baseUrl) } catch { throw invalid() }
    if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash || base.pathname !== '/') throw new VoiceAdapterError('AI_DESTINATION_BLOCKED', false)
    const endpoint = new URL(`/v1/text-to-speech/${encodeURIComponent(voice.voiceId)}`, base)
    const policy = this.provider.destinationPolicy ?? { allowlist: [] }
    try { await assertDestination(endpoint.href, policy) } catch { throw new VoiceAdapterError('AI_DESTINATION_BLOCKED', false) }
    if (options.signal?.aborted) throw new VoiceAdapterError('AI_CANCELLED', false)
    const controller = new AbortController(), abort = () => controller.abort()
    options.signal?.addEventListener('abort', abort, { once: true })
    let timedOut = false, sent = false
    let status: number | null = null
    const timer = setTimeout(() => { timedOut = true; controller.abort() }, timeout)
    timer.unref()
    try {
      const headers = { accept: 'application/json', 'content-type': 'application/json', 'xi-api-key': this.provider.apiKey, ...(options.correlationId ? { 'x-correlation-id': options.correlationId } : {}) }
      if (options.signal?.aborted) throw new VoiceAdapterError('AI_CANCELLED', false)
      sent = true
      const response = await (options.fetchImpl ?? fetch)(endpoint, { method: 'POST', headers, body: JSON.stringify({ text, language_code: voice.languageCode, provider: 'elevenlabs', model_id: voice.modelId, ...(Object.keys(voice.settings).length ? { voice_settings: voice.settings } : {}) }), redirect: 'error', signal: controller.signal })
      status = response.status
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined)
        if (status === 401 || status === 403) throw new VoiceAdapterError('AI_CREDENTIAL_INVALID', false, status, true)
        if (status === 429) throw new VoiceAdapterError('AI_RATE_LIMITED', true, status, true)
        throw new VoiceAdapterError('AI_PROVIDER_ERROR', false, status, true)
      }
      const bytes = await boundedBody(response, maxResponse)
      let body: z.infer<typeof wireSchema>
      try { body = wireSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))) } catch { throw invalidResponse() }
      const audioUrl = new URL(body.audio_url)
      if (audioUrl.protocol !== 'https:' || audioUrl.origin !== base.origin || audioUrl.username || audioUrl.password || audioUrl.hash || !audioUrl.pathname.startsWith('/audio/') || audioUrl.pathname.length <= 7 || /(?:%2f|%5c|%2e)/i.test(audioUrl.pathname)) throw new VoiceAdapterError('AI_DESTINATION_BLOCKED', false, 200, true)
      try { await assertDestination(audioUrl.href, policy) } catch (error) { if (error instanceof DestinationError) throw new VoiceAdapterError('AI_DESTINATION_BLOCKED', false, 200, true); throw error }
      const audioResponse = await (options.fetchImpl ?? fetch)(audioUrl, { method: 'GET', headers: { accept: 'audio/*', 'xi-api-key': this.provider.apiKey }, redirect: 'error', signal: controller.signal })
      if (!audioResponse.ok) { await audioResponse.body?.cancel().catch(() => undefined); throw new VoiceAdapterError('AI_PROVIDER_ERROR', false, 200, true) }
      const mimeType = (audioResponse.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
      if (!['audio/mpeg', 'audio/mp3', 'audio/wav', 'audio/x-wav', 'audio/ogg', 'audio/flac', 'audio/mp4', 'audio/aac'].includes(mimeType)) { await audioResponse.body?.cancel().catch(() => undefined); throw invalidResponse() }
      const audio = await boundedBody(audioResponse, maxAudio)
      const reported = body.usage?.characters ?? body.characters
      return { audio, mimeType, characters: reported ?? characters, usageSource: reported === undefined ? 'estimated' : 'provider_reported', synthetic: false }
    } catch (error) {
      if (error instanceof VoiceAdapterError) throw error
      if (timedOut) throw new VoiceAdapterError('AI_TIMEOUT', false, status, sent)
      if (options.signal?.aborted) throw new VoiceAdapterError('AI_CANCELLED', false, status, sent)
      throw new VoiceAdapterError('AI_PROVIDER_ERROR', false, status, sent)
    } finally { clearTimeout(timer); options.signal?.removeEventListener('abort', abort) }
  }
}
/** PCM tone, deliberately unlike speech; duration is 250ms + 20ms per Unicode code point. */
class MockVoiceAdapter implements VoiceAdapter {
  constructor(private readonly provider: VoiceProvider) {}
  async synthesize(voice: VoiceConfig, text: string, options: VoiceCallOptions = {}): Promise<VoiceResult> {
    const characters = validate(this.provider, voice, text)
    if (options.signal?.aborted) throw new VoiceAdapterError('AI_CANCELLED', false)
    const rate = 16000, samples = 4000 + characters * 320, bytes = samples * 2
    const audio = Buffer.allocUnsafe(44 + bytes)
    audio.write('RIFF', 0); audio.writeUInt32LE(36 + bytes, 4); audio.write('WAVEfmt ', 8); audio.writeUInt32LE(16, 16); audio.writeUInt16LE(1, 20); audio.writeUInt16LE(1, 22); audio.writeUInt32LE(rate, 24); audio.writeUInt32LE(rate * 2, 28); audio.writeUInt16LE(2, 32); audio.writeUInt16LE(16, 34); audio.write('data', 36); audio.writeUInt32LE(bytes, 40)
    for (let i = 0; i < samples; i++) audio.writeInt16LE(Math.round(5000 * Math.sin(2 * Math.PI * 440 * i / rate)), 44 + i * 2)
    return { audio, mimeType: 'audio/wav', characters, usageSource: 'estimated', synthetic: true }
  }
}
export function createVoiceAdapter(provider: VoiceProvider): VoiceAdapter {
  if (!isVoiceProtocol(provider.protocol)) throw new VoiceAdapterError('AI_CAPABILITY_UNSUPPORTED', false)
  if (provider.protocol === 'mock_tts') return new MockVoiceAdapter(provider)
  if (!provider.apiKey) throw new VoiceAdapterError('AI_CREDENTIAL_INVALID', false)
  return new VibiVoiceAdapter(provider)
}
