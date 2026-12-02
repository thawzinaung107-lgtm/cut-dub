import { describe, expect, it, vi } from 'vitest'
import { createVoiceAdapter, MAX_VOICE_TEXT_CHARACTERS, VoiceAdapterError, type VoiceProvider } from '../../server/ai/voice-adapters.js'
import type { VoiceConfig } from '../../shared/voice.js'

// Injected fetch and exact allowlisted synthetic hostname: no DNS or network activity.
const provider: VoiceProvider = { protocol: 'vibi_tts', baseUrl: 'https://provider.test', apiKey: 'SYNTHETIC_TEST_KEY', providerId: '00000000-0000-4000-8000-000000000001', modelRecordId: '00000000-0000-4000-8000-000000000002', modelId: 'synthetic-model', requestTimeoutMs: 1000, destinationPolicy: { allowlist: ['provider.test:443'] } }
const voice: VoiceConfig = { id: '00000000-0000-4000-8000-000000000003', providerId: provider.providerId, modelRecordId: provider.modelRecordId, voiceId: 'synthetic-voice', displayName: 'Synthetic fixture', language: 'my', modelId: provider.modelId, languageCode: 'en', settings: { stability: 0.4, similarity_boost: 0.6 }, enabled: true }
const audioUrl = 'https://provider.test/audio/synthetic.wav'
function successFetch(body: Record<string, unknown> = { audio_url: audioUrl }): typeof fetch {
  return vi.fn<typeof fetch>(async (_url, init) => init?.method === 'POST' ? Response.json(body) : new Response(new Uint8Array([82, 73, 70, 70]), { headers: { 'content-type': 'audio/wav' } }))
}
describe('versioned voice wire adapter', () => {
  it('uses only configured voice/model/language/settings and authenticates both requests', async () => {
    const fetchImpl = successFetch()
    const result = await createVoiceAdapter(provider).synthesize(voice, 'မြန်မာ synthetic fixture', { fetchImpl, correlationId: 'SYNTHETIC_CORRELATION' })
    const calls = vi.mocked(fetchImpl).mock.calls
    expect(calls).toHaveLength(2)
    expect(String(calls[0][0])).toBe('https://provider.test/v1/text-to-speech/synthetic-voice')
    expect(JSON.parse(calls[0][1]!.body as string)).toEqual({ text: 'မြန်မာ synthetic fixture', language_code: 'en', provider: 'elevenlabs', model_id: 'synthetic-model', voice_settings: voice.settings })
    expect(calls[0][1]?.headers).toMatchObject({ 'xi-api-key': 'SYNTHETIC_TEST_KEY', 'x-correlation-id': 'SYNTHETIC_CORRELATION' })
    expect(String(calls[1][0])).toBe(audioUrl)
    for (const [, init] of calls) { expect(init?.redirect).toBe('error'); expect(init?.headers).toMatchObject({ 'xi-api-key': 'SYNTHETIC_TEST_KEY' }) }
    expect(result).toMatchObject({ mimeType: 'audio/wav', characters: 'မြန်မာ synthetic fixture'.length, usageSource: 'estimated', synthetic: false })
    expect([...result.audio]).toEqual([82, 73, 70, 70])
  })
  it.each([[{ characters: 7 }, 7], [{ usage: { characters: 9 } }, 9]] as const)('preserves provider character usage %j', async (usage, characters) => {
    const result = await createVoiceAdapter(provider).synthesize(voice, 'fixture', { fetchImpl: successFetch({ audio_url: audioUrl, ...usage }) })
    expect(result.characters).toBe(characters)
    expect(result.usageSource).toBe('provider_reported')
  })
  it('omits absent settings rather than inventing defaults', async () => {
    const fetchImpl = successFetch()
    await createVoiceAdapter(provider).synthesize({ ...voice, settings: {} }, 'fixture', { fetchImpl })
    expect(JSON.parse(vi.mocked(fetchImpl).mock.calls[0][1]!.body as string)).not.toHaveProperty('voice_settings')
  })
  it.each(['', '  ', 'x'.repeat(MAX_VOICE_TEXT_CHARACTERS + 1), 'bad\u0000text'])('refuses invalid text before send', async (text) => {
    const fetchImpl = vi.fn<typeof fetch>()
    await expect(createVoiceAdapter(provider).synthesize(voice, text, { fetchImpl })).rejects.toMatchObject({ code: 'AI_REQUEST_INVALID', sent: false })
    expect(fetchImpl).not.toHaveBeenCalled()
  })
  it.each([{ modelId: 'other' }, { modelRecordId: '00000000-0000-4000-8000-000000000099' }, { providerId: '00000000-0000-4000-8000-000000000099' }, { voiceId: '../escape' }, { voiceId: '%2e%2e' }, { enabled: false }, { settings: { stability: 2 } }])('refuses mismatched/invalid config %j', async (changes) => {
    const fetchImpl = vi.fn<typeof fetch>()
    await expect(createVoiceAdapter(provider).synthesize({ ...voice, ...changes }, 'fixture', { fetchImpl })).rejects.toMatchObject({ code: 'AI_REQUEST_INVALID', sent: false })
    expect(fetchImpl).not.toHaveBeenCalled()
  })
  it.each(['http://provider.test', 'https://user:secret@provider.test', 'https://provider.test/path', 'https://provider.test?secret=value'])('blocks invalid base %s before sending', async (baseUrl) => {
    const fetchImpl = vi.fn<typeof fetch>()
    await expect(createVoiceAdapter({ ...provider, baseUrl }).synthesize(voice, 'fixture', { fetchImpl })).rejects.toMatchObject({ code: 'AI_DESTINATION_BLOCKED', sent: false })
    expect(fetchImpl).not.toHaveBeenCalled()
  })
  it.each(['https://other.test/audio/fixture.wav', 'http://provider.test/audio/fixture.wav', 'https://provider.test/v1/fixture', 'https://provider.test/audio/../v1/fixture', 'https://provider.test/audio/%2fetc', 'https://user:secret@provider.test/audio/fixture', 'https://provider.test/audio/fixture#fragment'])('blocks unsafe download %s without leaking the key', async (audio_url) => {
    const fetchImpl = successFetch({ audio_url })
    await expect(createVoiceAdapter(provider).synthesize(voice, 'fixture', { fetchImpl })).rejects.toMatchObject({ code: 'AI_DESTINATION_BLOCKED', sent: true, retryable: false, status: 200 })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })
  it.each([[401, 'AI_CREDENTIAL_INVALID', false], [403, 'AI_CREDENTIAL_INVALID', false], [429, 'AI_RATE_LIMITED', true], [500, 'AI_PROVIDER_ERROR', false], [302, 'AI_PROVIDER_ERROR', false]] as const)('maps synthesis HTTP %s without retries', async (status, code, retryable) => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('SYNTHETIC_PRIVATE_PAYLOAD', { status }))
    await expect(createVoiceAdapter(provider).synthesize(voice, 'fixture', { fetchImpl })).rejects.toMatchObject({ message: code, code, status, sent: true, retryable })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })
  it.each([429, 503])('download rejection %s never authorizes re-synthesis', async (status) => {
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => init?.method === 'POST' ? Response.json({ audio_url: audioUrl }) : new Response('', { status }))
    await expect(createVoiceAdapter(provider).synthesize(voice, 'fixture', { fetchImpl })).rejects.toMatchObject({ code: 'AI_PROVIDER_ERROR', sent: true, status: 200, retryable: false })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })
  it('keeps network failure after sending uncertain and sanitized', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => { throw new Error('SYNTHETIC_PRIVATE_PAYLOAD') })
    await expect(createVoiceAdapter(provider).synthesize(voice, 'fixture', { fetchImpl })).rejects.toMatchObject({ message: 'AI_PROVIDER_ERROR', sent: true, status: null, retryable: false })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })
  it('retains synthesis success when download transport fails', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => { if (init?.method === 'POST') return Response.json({ audio_url: audioUrl }); throw new Error('private') })
    await expect(createVoiceAdapter(provider).synthesize(voice, 'fixture', { fetchImpl })).rejects.toMatchObject({ code: 'AI_PROVIDER_ERROR', sent: true, status: 200, retryable: false })
  })
  it('cancels before sending without invoking fetch', async () => {
    const controller = new AbortController(); controller.abort()
    const fetchImpl = vi.fn<typeof fetch>()
    await expect(createVoiceAdapter(provider).synthesize(voice, 'fixture', { signal: controller.signal, fetchImpl })).rejects.toMatchObject({ code: 'AI_CANCELLED', sent: false })
    expect(fetchImpl).not.toHaveBeenCalled()
  })
  it('cancellation during transport records a sent uncertain call', async () => {
    const controller = new AbortController()
    const fetchImpl: typeof fetch = async () => { controller.abort(); throw new Error('private') }
    await expect(createVoiceAdapter(provider).synthesize(voice, 'fixture', { signal: controller.signal, fetchImpl })).rejects.toMatchObject({ code: 'AI_CANCELLED', sent: true, retryable: false, status: null })
  })
  it('sent timeout cannot retry', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      const { promise, reject } = Promise.withResolvers<Response>()
      init!.signal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      return promise
    })
    await expect(createVoiceAdapter(provider).synthesize(voice, 'fixture', { fetchImpl, maxRequestMs: 5 })).rejects.toMatchObject({ code: 'AI_TIMEOUT', sent: true, retryable: false, status: null })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })
  it.each(['not JSON', '{}', '{"audio_url":"https://provider.test/audio/test","characters":-1}'])('rejects malformed synthesis success %s', async (body) => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(body))
    await expect(createVoiceAdapter(provider).synthesize(voice, 'fixture', { fetchImpl })).rejects.toMatchObject({ code: 'AI_RESPONSE_INVALID', sent: true, retryable: false })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })
  it('caps declared JSON and cancels the response', async () => {
    const cancel = vi.fn()
    const fetchImpl: typeof fetch = async () => new Response(new ReadableStream<Uint8Array>({ cancel }), { headers: { 'content-length': '100000' } })
    await expect(createVoiceAdapter(provider).synthesize(voice, 'fixture', { fetchImpl })).rejects.toMatchObject({ code: 'AI_RESPONSE_INVALID', sent: true })
    expect(cancel).toHaveBeenCalledTimes(1)
  })
  it('caps chunked audio even with a false content length', async () => {
    const cancel = vi.fn()
    const fetchImpl: typeof fetch = async (_url, init) => init?.method === 'POST' ? Response.json({ audio_url: audioUrl }) : new Response(new ReadableStream<Uint8Array>({ pull(controller) { controller.enqueue(new Uint8Array(65)) }, cancel }), { headers: { 'content-type': 'audio/wav', 'content-length': '1' } })
    await expect(createVoiceAdapter({ ...provider, maxAudioBytes: 64 }).synthesize(voice, 'fixture', { fetchImpl })).rejects.toMatchObject({ code: 'AI_RESPONSE_INVALID', sent: true })
    expect(cancel).toHaveBeenCalledTimes(1)
  })
  it('caps chunked JSON independently of declared size', async () => {
    const cancel = vi.fn()
    const fetchImpl: typeof fetch = async () => new Response(new ReadableStream<Uint8Array>({ pull(controller) { controller.enqueue(new Uint8Array(65)) }, cancel }), { headers: { 'content-length': '1' } })
    await expect(createVoiceAdapter(provider).synthesize(voice, 'fixture', { fetchImpl, maxResponseBytes: 64 })).rejects.toMatchObject({ code: 'AI_RESPONSE_INVALID', sent: true })
    expect(cancel).toHaveBeenCalledTimes(1)
  })
  it('caps declared audio before reading it', async () => {
    const cancel = vi.fn()
    const fetchImpl: typeof fetch = async (_url, init) => init?.method === 'POST' ? Response.json({ audio_url: audioUrl }) : new Response(new ReadableStream<Uint8Array>({ cancel }), { headers: { 'content-type': 'audio/wav', 'content-length': '65' } })
    await expect(createVoiceAdapter({ ...provider, maxAudioBytes: 64 }).synthesize(voice, 'fixture', { fetchImpl })).rejects.toMatchObject({ code: 'AI_RESPONSE_INVALID', sent: true })
    expect(cancel).toHaveBeenCalledTimes(1)
  })
  it('counts surrogate pairs once in both real estimates and synthetic audio', async () => {
    const text = 'Synthetic \u{1f600}'
    const real = await createVoiceAdapter(provider).synthesize(voice, text, { fetchImpl: successFetch() })
    const mock = await createVoiceAdapter({ ...provider, protocol: 'mock_tts' }).synthesize(voice, text)
    expect(real.characters).toBe(Array.from(text).length)
    expect(mock.characters).toBe(real.characters)
    expect(Buffer.from(mock.audio).readUInt32LE(40)).toBe((4000 + real.characters * 320) * 2)
  })
  it('rejects non-audio content', async () => {
    const fetchImpl: typeof fetch = async (_url, init) => init?.method === 'POST' ? Response.json({ audio_url: audioUrl }) : Response.json({ malicious: 'fixture' })
    await expect(createVoiceAdapter(provider).synthesize(voice, 'fixture', { fetchImpl })).rejects.toMatchObject({ code: 'AI_RESPONSE_INVALID', sent: true })
  })
  it('uses a stable typed sanitized error', () => {
    const error = new VoiceAdapterError('AI_TIMEOUT', false, null, true)
    expect(error.name).toBe('VoiceAdapterError'); expect(error.message).toBe('AI_TIMEOUT')
  })
})
describe('deterministic playable synthetic tone', () => {
  it('writes a complete PCM WAV with real text-dependent sample duration and no network', async () => {
    const adapter = createVoiceAdapter({ ...provider, protocol: 'mock_tts', apiKey: '' })
    const fetchImpl = vi.fn<typeof fetch>()
    const first = await adapter.synthesize(voice, 'fixture', { fetchImpl })
    const same = await adapter.synthesize(voice, 'fixture', { fetchImpl })
    const longer = await adapter.synthesize(voice, 'fixture longer', { fetchImpl })
    const audio = Buffer.from(first.audio)
    expect(audio.toString('ascii', 0, 4)).toBe('RIFF'); expect(audio.toString('ascii', 8, 12)).toBe('WAVE')
    expect(audio.readUInt32LE(4) + 8).toBe(audio.length)
    expect(audio.readUInt16LE(20)).toBe(1); expect(audio.readUInt16LE(22)).toBe(1); expect(audio.readUInt16LE(34)).toBe(16)
    expect(audio.readUInt32LE(40) / audio.readUInt32LE(28)).toBe(0.25 + 'fixture'.length * 0.02)
    expect(audio.subarray(44).some((byte) => byte !== 0)).toBe(true)
    expect(first.audio).toEqual(same.audio); expect(longer.audio.length).toBeGreaterThan(first.audio.length)
    expect(first).toMatchObject({ mimeType: 'audio/wav', characters: 7, synthetic: true, usageSource: 'estimated' })
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})
