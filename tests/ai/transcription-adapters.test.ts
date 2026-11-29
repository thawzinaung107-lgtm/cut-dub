import { describe, expect, it } from 'vitest'
import {
  capabilitiesFromModelProfile, createTranscriptionAdapter, isTranscriptionProtocol, normalizeElevenLabsTranscription, normalizeOpenAiTranscription,
  prepareElevenLabsTranscriptionRequest, prepareOpenAiTranscriptionRequest, selectOpenAiResponseFormat, validateTranscriptionRequest,
  type PreparedTranscriptionRequest, type TranscriptionProtocol, type TranscriptionProvider,
} from '../../server/ai/transcription-adapters.js'

/**
 * All fixtures in this file are synthetic test data written for this test file. They are labelled
 * `TEST_FIXTURE`/`test-fixture` and are not captured provider output. No network call is made: every
 * adapter test injects a `fetchImpl` stub and allowlists a documentation host that only resolves in
 * the destination policy, never through DNS.
 */

const policy = { allowlist: ['provider.test:443'] }
const audioBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46]) // "RIFF" test-fixture header bytes only.

const provider = (overrides: Partial<TranscriptionProvider> = {}): TranscriptionProvider => ({
  protocol: 'openai_transcriptions',
  baseUrl: 'https://provider.test',
  apiKey: 'test-fixture-api-key',
  modelId: 'whisper-1',
  capabilities: { verboseJson: true, wordTimestamps: true, prompt: true },
  requestTimeoutMs: 1_000,
  destinationPolicy: policy,
  ...overrides,
})

function formEntries(form: FormData, name: string): string[] {
  return form.getAll(name).map((value) => (typeof value === 'string' ? value : `[file:${value instanceof Blob ? 'blob' : 'value'}]`))
}

interface CapturedCall { url: string; init: RequestInit }

/** Build a fetch stub that records the request and answers with a fixed status/body. */
function stubFetch(calls: CapturedCall[], status: number, body: unknown, headers: Record<string, string> = {}): typeof fetch {
  return async (input, init) => {
    calls.push({ url: String(input), init: init ?? {} })
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
  }
}

const OPENAI_VERBOSE_FIXTURE = {
  task: 'transcribe',
  language: 'english',
  duration: 6.5,
  text: 'TEST_FIXTURE hello world',
  segments: [
    { id: 0, start: 0, end: 2.5, text: 'TEST_FIXTURE hello', words: [{ word: 'TEST_FIXTURE', start: 0, end: 0.6 }, { word: 'hello', start: 0.7, end: 1.1 }] },
    { id: 1, start: 2.5, end: 6.5, text: 'world', words: [{ word: 'world', start: 3, end: 3.4 }] },
  ],
  words: [{ word: 'TEST_FIXTURE', start: 0, end: 0.6 }, { word: 'hello', start: 0.7, end: 1.1 }, { word: 'world', start: 3, end: 3.4 }],
  usage: { type: 'duration', seconds: 6.5 },
}

const OPENAI_DIARIZED_FIXTURE = {
  text: 'TEST_FIXTURE two speakers',
  segments: [
    { id: 0, start: 0, end: 1.5, text: 'TEST_FIXTURE one', speaker: 'speaker_0' },
    { id: 1, start: 1.5, end: 3, text: 'two', speaker: 'speaker_1' },
  ],
}

const ELEVENLABS_FIXTURE = {
  language_code: 'eng',
  language_probability: 0.98,
  text: 'Hi there. Bye.',
  words: [
    { text: 'Hi', type: 'word', start: 0, end: 0.4, speaker_id: 'speaker_0' },
    { text: ' ', type: 'spacing', start: 0.4, end: 0.45 },
    { text: 'there.', type: 'word', start: 0.5, end: 0.9, speaker_id: 'speaker_0' },
    { text: '(laughs)', type: 'audio_event', start: 1, end: 1.1 },
    { text: 'Bye.', type: 'word', start: 1.2, end: 1.5, speaker_id: 'speaker_1' },
  ],
  audio_duration_secs: 2,
}

describe('transcription protocol vocabulary', () => {
  it('accepts only protocols with a transcription contract', () => {
    expect(isTranscriptionProtocol('openai_transcriptions')).toBe(true)
    expect(isTranscriptionProtocol('openai_compatible_transcriptions')).toBe(true)
    expect(isTranscriptionProtocol('elevenlabs_transcriptions')).toBe(true)
    expect(isTranscriptionProtocol('mock_transcriptions')).toBe(true)
    expect(isTranscriptionProtocol('openai_chat')).toBe(false)
    expect(isTranscriptionProtocol('elevenlabs')).toBe(false)
  })

  it('rejects a text-generation protocol before any I/O', () => {
    const adapter = () => createTranscriptionAdapter(provider({ protocol: 'openai_chat' as TranscriptionProtocol }))
    expect(adapter).toThrowError(expect.objectContaining({ code: 'AI_CAPABILITY_UNSUPPORTED', retryable: false }))
  })

  it('requires a credential for network protocols but not for the mock protocol', () => {
    expect(() => createTranscriptionAdapter(provider({ apiKey: '' }))).toThrowError(expect.objectContaining({ code: 'AI_CREDENTIAL_INVALID' }))
    expect(() => createTranscriptionAdapter(provider({ modelId: '' }))).toThrowError(expect.objectContaining({ code: 'AI_CREDENTIAL_INVALID' }))
    expect(() => createTranscriptionAdapter(provider({ protocol: 'mock_transcriptions', apiKey: '' }))).not.toThrow()
  })
})

describe('capabilities derived from persisted model fields', () => {
  it('never claims timestamps or diarization the model row does not declare', () => {
    expect(capabilitiesFromModelProfile({ timestampGranularity: 'none', supportsDiarization: false }))
      .toEqual({ verboseJson: false, diarizedJson: false, wordTimestamps: false, diarization: false, prompt: false })
    expect(capabilitiesFromModelProfile({ timestampGranularity: null, supportsDiarization: true }).diarization).toBe(true)
    expect(capabilitiesFromModelProfile({ timestampGranularity: 'segment', supportsDiarization: true }))
      .toMatchObject({ verboseJson: true, diarizedJson: true, wordTimestamps: false, diarization: true })
    expect(capabilitiesFromModelProfile({ timestampGranularity: 'word', supportsDiarization: false }))
      .toMatchObject({ verboseJson: true, wordTimestamps: true, diarizedJson: false })
    expect(capabilitiesFromModelProfile({ timestampGranularity: 'word', supportsDiarization: false, supportedResponseFormats: ['json'], supportsPrompt: true }))
      .toEqual({ verboseJson: false, diarizedJson: false, wordTimestamps: true, diarization: false, prompt: true })
  })
})

describe('OpenAI transcription request shape', () => {
  it('builds verbose_json multipart for a timestamp-capable model', () => {
    const prepared: PreparedTranscriptionRequest = prepareOpenAiTranscriptionRequest(
      provider(),
      { audio: audioBytes, filename: 'fixture.wav', mimeType: 'audio/wav', language: 'en', granularities: ['segment', 'word'], prompt: 'TEST_FIXTURE glossary' },
    )
    expect(prepared.endpoint.toString()).toBe('https://provider.test/v1/audio/transcriptions')
    expect(prepared.headers).toEqual({ authorization: 'Bearer test-fixture-api-key' })
    expect(formEntries(prepared.form, 'model')).toEqual(['whisper-1'])
    expect(formEntries(prepared.form, 'response_format')).toEqual(['verbose_json'])
    expect(formEntries(prepared.form, 'language')).toEqual(['en'])
    expect(formEntries(prepared.form, 'prompt')).toEqual(['TEST_FIXTURE glossary'])
    expect(formEntries(prepared.form, 'timestamp_granularities[]')).toEqual(['segment', 'word'])
    expect(prepared.form.get('file')).toBeInstanceOf(Blob)
  })

  it('defaults to segment timestamps and omits optional fields the caller did not send', () => {
    const prepared = prepareOpenAiTranscriptionRequest(provider(), { audio: audioBytes, filename: 'fixture.mp3' })
    expect(formEntries(prepared.form, 'timestamp_granularities[]')).toEqual(['segment'])
    expect(prepared.form.has('language')).toBe(false)
    expect(prepared.form.has('prompt')).toBe(false)
    expect(prepared.form.has('chunking_strategy')).toBe(false)
  })

  it('requests plain json when the model has no timestamp capability', () => {
    const prepared = prepareOpenAiTranscriptionRequest(
      provider({ modelId: 'gpt-4o-transcribe', capabilities: {} }),
      { audio: audioBytes, filename: 'fixture.m4a', language: 'my' },
    )
    expect(formEntries(prepared.form, 'response_format')).toEqual(['json'])
    expect(prepared.form.has('timestamp_granularities[]')).toBe(false)
    expect(formEntries(prepared.form, 'language')).toEqual(['my'])
  })

  it('requests diarized_json with automatic chunking when diarization is configured', () => {
    const prepared = prepareOpenAiTranscriptionRequest(
      provider({ modelId: 'gpt-4o-transcribe-diarize', capabilities: { diarizedJson: true, diarization: true } }),
      { audio: audioBytes, filename: 'fixture.wav', diarize: true },
    )
    expect(formEntries(prepared.form, 'response_format')).toEqual(['diarized_json'])
    expect(formEntries(prepared.form, 'chunking_strategy')).toEqual(['auto'])
    expect(prepared.form.has('timestamp_granularities[]')).toBe(false)
  })

  it('renders the same wire shape for a compatible operator endpoint without the format gate', () => {
    const prepared = prepareOpenAiTranscriptionRequest(
      provider({ protocol: 'openai_compatible_transcriptions', baseUrl: 'https://provider.test', modelId: 'self-hosted-whisper' }),
      { audio: audioBytes, filename: 'fixture.custom-container', language: 'en', granularities: ['word'] },
    )
    expect(prepared.endpoint.toString()).toBe('https://provider.test/v1/audio/transcriptions')
    expect(formEntries(prepared.form, 'model')).toEqual(['self-hosted-whisper'])
    expect(formEntries(prepared.form, 'timestamp_granularities[]')).toEqual(['word'])
  })

  it('rejects an undocumented audio container for the official endpoint only', () => {
    expect(() => prepareOpenAiTranscriptionRequest(provider(), { audio: audioBytes, filename: 'fixture.xyz' })).toThrowError(expect.objectContaining({ code: 'AI_REQUEST_INVALID' }))
    expect(() => prepareOpenAiTranscriptionRequest(provider(), { audio: audioBytes, filename: 'fixture' })).toThrowError(expect.objectContaining({ code: 'AI_REQUEST_INVALID' }))
    expect(() => prepareOpenAiTranscriptionRequest(provider({ protocol: 'openai_compatible_transcriptions' }), { audio: audioBytes, filename: 'fixture.xyz' })).not.toThrow()
  })

  it('fails closed instead of silently dropping unsupported requirements', () => {
    expect(() => prepareOpenAiTranscriptionRequest(provider({ capabilities: {} }), { audio: audioBytes, filename: 'fixture.wav', granularities: ['word'] }))
      .toThrowError(expect.objectContaining({ code: 'AI_REQUEST_INVALID' }))
    expect(() => prepareOpenAiTranscriptionRequest(provider({ capabilities: {} }), { audio: audioBytes, filename: 'fixture.wav', diarize: true }))
      .toThrowError(expect.objectContaining({ code: 'AI_REQUEST_INVALID' }))
    expect(() => prepareOpenAiTranscriptionRequest(provider({ capabilities: {} }), { audio: audioBytes, filename: 'fixture.wav', prompt: 'bias' }))
      .toThrowError(expect.objectContaining({ code: 'AI_REQUEST_INVALID' }))
    expect(() => prepareOpenAiTranscriptionRequest(provider({ capabilities: {} }), { audio: audioBytes, filename: 'fixture.wav', responseFormat: 'verbose_json' }))
      .toThrowError(expect.objectContaining({ code: 'AI_REQUEST_INVALID' }))
    expect(() => prepareOpenAiTranscriptionRequest(provider({ capabilities: { verboseJson: true } }), { audio: audioBytes, filename: 'fixture.wav', granularities: ['word'], responseFormat: 'json' }))
      .toThrowError(expect.objectContaining({ code: 'AI_REQUEST_INVALID' }))
  })

  it('selects the response format from declared capabilities only', () => {
    const job = validateTranscriptionRequest({ audio: audioBytes, filename: 'fixture.wav' })
    const capabilities = { verboseJson: true, diarizedJson: false, wordTimestamps: true, diarization: false, prompt: false }
    expect(selectOpenAiResponseFormat({ capabilities, job })).toBe('verbose_json')
    expect(selectOpenAiResponseFormat({ capabilities: { ...capabilities, verboseJson: false }, job })).toBe('json')
  })

  it('validates caller options', () => {
    expect(() => validateTranscriptionRequest({ audio: audioBytes, filename: '' })).toThrowError(expect.objectContaining({ code: 'AI_REQUEST_INVALID' }))
    expect(() => validateTranscriptionRequest({ audio: audioBytes, filename: 'fixture.wav', language: 'english-language' })).toThrowError(expect.objectContaining({ code: 'AI_REQUEST_INVALID' }))
    expect(validateTranscriptionRequest({ audio: audioBytes, filename: 'fixture.wav', language: 'my-MM' }).granularities).toEqual(['segment'])
  })
})

describe('ElevenLabs transcription request shape', () => {
  const eleven = provider({ protocol: 'elevenlabs_transcriptions', modelId: 'scribe_v1', capabilities: { diarization: true, wordTimestamps: true } })

  it('builds the documented multipart body with xi-api-key auth', () => {
    const prepared = prepareElevenLabsTranscriptionRequest(eleven, {
      audio: audioBytes, filename: 'fixture.wav', mimeType: 'audio/wav', language: 'en', diarize: true,
      elevenLabs: { numSpeakers: 2, tagAudioEvents: true, fileFormat: 'other', timestampsGranularity: 'word' },
    })
    expect(prepared.endpoint.toString()).toBe('https://provider.test/v1/speech-to-text')
    expect(prepared.headers).toEqual({ 'xi-api-key': 'test-fixture-api-key' })
    expect(formEntries(prepared.form, 'model_id')).toEqual(['scribe_v1'])
    expect(formEntries(prepared.form, 'language_code')).toEqual(['en'])
    expect(formEntries(prepared.form, 'diarize')).toEqual(['true'])
    expect(formEntries(prepared.form, 'num_speakers')).toEqual(['2'])
    expect(formEntries(prepared.form, 'tag_audio_events')).toEqual(['true'])
    expect(formEntries(prepared.form, 'file_format')).toEqual(['other'])
    expect(formEntries(prepared.form, 'timestamps_granularity')).toEqual(['word'])
    expect(prepared.form.get('file')).toBeInstanceOf(Blob)
    // OpenAI-only fields must never leak into an ElevenLabs request.
    expect(prepared.form.has('response_format')).toBe(false)
    expect(prepared.form.has('timestamp_granularities[]')).toBe(false)
  })

  it('omits optional flags the caller did not request', () => {
    const prepared = prepareElevenLabsTranscriptionRequest(eleven, { audio: audioBytes, filename: 'fixture.ogg' })
    expect(formEntries(prepared.form, 'model_id')).toEqual(['scribe_v1'])
    for (const field of ['language_code', 'diarize', 'num_speakers', 'tag_audio_events', 'file_format', 'timestamps_granularity']) expect(prepared.form.has(field)).toBe(false)
  })

  it('rejects OpenAI-only options and unsupported diarization', () => {
    expect(() => prepareElevenLabsTranscriptionRequest(eleven, { audio: audioBytes, filename: 'fixture.wav', responseFormat: 'verbose_json' }))
      .toThrowError(expect.objectContaining({ code: 'AI_REQUEST_INVALID' }))
    expect(() => prepareElevenLabsTranscriptionRequest(eleven, { audio: audioBytes, filename: 'fixture.wav', prompt: 'bias' }))
      .toThrowError(expect.objectContaining({ code: 'AI_REQUEST_INVALID' }))
    expect(() => prepareElevenLabsTranscriptionRequest(provider({ protocol: 'elevenlabs_transcriptions', capabilities: {} }), { audio: audioBytes, filename: 'fixture.wav', diarize: true }))
      .toThrowError(expect.objectContaining({ code: 'AI_REQUEST_INVALID' }))
    expect(() => prepareElevenLabsTranscriptionRequest(eleven, { audio: audioBytes, filename: 'fixture.wav', elevenLabs: { numSpeakers: 2 } }))
      .toThrowError(expect.objectContaining({ code: 'AI_REQUEST_INVALID' }))
    expect(() => prepareElevenLabsTranscriptionRequest(provider({ protocol: 'elevenlabs_transcriptions', capabilities: {} }), { audio: audioBytes, filename: 'fixture.wav', elevenLabs: { timestampsGranularity: 'word' } }))
      .toThrowError(expect.objectContaining({ code: 'AI_REQUEST_INVALID' }))
  })
})

describe('OpenAI response normalization', () => {
  it('normalizes segments, words and provider-reported usage', () => {
    const result = normalizeOpenAiTranscription(OPENAI_VERBOSE_FIXTURE)
    expect(result.text).toBe('TEST_FIXTURE hello world')
    expect(result.language).toBe('english')
    expect(result.durationSeconds).toBe(6.5)
    expect(result.segments).toHaveLength(2)
    expect(result.segments[0]).toMatchObject({ startSeconds: 0, endSeconds: 2.5, text: 'TEST_FIXTURE hello' })
    expect(result.segments[0].words?.[1]).toMatchObject({ word: 'hello', startSeconds: 0.7, endSeconds: 1.1 })
    expect(result.words).toHaveLength(3)
    expect(result.usage).toEqual({ audioSeconds: 6.5, requestCount: 1, source: 'provider_reported' })
    expect(JSON.stringify(result)).not.toContain('undefined')
  })

  it('keeps speaker labels only when the provider supplied them', () => {
    const result = normalizeOpenAiTranscription(OPENAI_DIARIZED_FIXTURE)
    expect(result.segments.map((segment) => segment.speaker)).toEqual(['speaker_0', 'speaker_1'])
    expect(result.usage).toEqual({ audioSeconds: null, requestCount: 1, source: 'unavailable' })
    expect(result.durationSeconds).toBe(3)
    const undiarized = normalizeOpenAiTranscription({ text: 'TEST_FIXTURE plain' })
    expect(undiarized.segments).toEqual([])
    expect(undiarized.words).toBeUndefined()
    expect(undiarized.language).toBeNull()
    expect(undiarized.durationSeconds).toBeNull()
    expect(undiarized.usage.source).toBe('unavailable')
  })

  it('rejects malformed, ambiguous and invalid-timestamp payloads', () => {
    expect(() => normalizeOpenAiTranscription({})).toThrowError(expect.objectContaining({ code: 'AI_RESPONSE_INVALID' }))
    expect(() => normalizeOpenAiTranscription({ text: 42 })).toThrowError(expect.objectContaining({ code: 'AI_RESPONSE_INVALID' }))
    expect(() => normalizeOpenAiTranscription({ text: 'x', segments: [{ start: 5, end: 1, text: 'backwards' }] }))
      .toThrowError(expect.objectContaining({ code: 'AI_RESPONSE_INVALID' }))
    expect(() => normalizeOpenAiTranscription({ text: 'x', segments: [{ start: -1, end: 1, text: 'negative' }] }))
      .toThrowError(expect.objectContaining({ code: 'AI_RESPONSE_INVALID' }))
    expect(() => normalizeOpenAiTranscription({ text: 'x', segments: [{ start: 0, end: 1, text: 'w', words: [{ start: Number.NaN, end: 1 }] }] }))
      .toThrowError(expect.objectContaining({ code: 'AI_RESPONSE_INVALID' }))
    expect(() => normalizeOpenAiTranscription({ text: 'x', usage: { seconds: -3 } })).toThrowError(expect.objectContaining({ code: 'AI_RESPONSE_INVALID' }))
    expect(() => normalizeOpenAiTranscription([])).toThrowError(expect.objectContaining({ code: 'AI_RESPONSE_INVALID' }))
  })
})

describe('ElevenLabs response normalization', () => {
  it('drops spacing and audio events and groups words by speaker', () => {
    const result = normalizeElevenLabsTranscription(ELEVENLABS_FIXTURE)
    expect(result.text).toBe('Hi there. Bye.')
    expect(result.language).toBe('eng')
    expect(result.durationSeconds).toBe(2)
    expect(result.words).toHaveLength(3)
    expect(result.words?.map((word) => word.word)).toEqual(['Hi', 'there.', 'Bye.'])
    expect(result.segments).toHaveLength(2)
    expect(result.segments[0]).toMatchObject({ startSeconds: 0, endSeconds: 0.9, text: 'Hi there.', speaker: 'speaker_0' })
    expect(result.segments[1]).toMatchObject({ startSeconds: 1.2, endSeconds: 1.5, text: 'Bye.', speaker: 'speaker_1' })
    expect(result.usage).toEqual({ audioSeconds: 2, requestCount: 1, source: 'provider_reported' })
  })

  it('produces an unspeaker-labelled segment when diarization was not requested', () => {
    const result = normalizeElevenLabsTranscription({
      text: 'TEST_FIXTURE',
      language_code: 'mya',
      words: [{ text: 'TEST_FIXTURE', type: 'word', start: 0, end: 0.5 }],
    })
    expect(result.segments).toHaveLength(1)
    expect(result.segments[0].speaker).toBeUndefined()
    expect(result.durationSeconds).toBe(0.5)
  })

  it('rejects malformed payloads and untimed words', () => {
    expect(() => normalizeElevenLabsTranscription({})).toThrowError(expect.objectContaining({ code: 'AI_RESPONSE_INVALID' }))
    expect(() => normalizeElevenLabsTranscription({ text: 'x', words: [{ text: 'w', start: 2, end: 1 }] }))
      .toThrowError(expect.objectContaining({ code: 'AI_RESPONSE_INVALID' }))
    expect(() => normalizeElevenLabsTranscription({ text: 'x', words: [{ text: 'w', start: null, end: 1 }] }))
      .toThrowError(expect.objectContaining({ code: 'AI_RESPONSE_INVALID' }))
    expect(() => normalizeElevenLabsTranscription({ text: 'x', words: [{ text: 'w', start: -2, end: 1 }] }))
      .toThrowError(expect.objectContaining({ code: 'AI_RESPONSE_INVALID' }))
  })
})

describe('adapter transport behaviour', () => {
  it('posts the OpenAI multipart body and normalizes the answer', async () => {
    const calls: CapturedCall[] = []
    const adapter = createTranscriptionAdapter(provider())
    const result = await adapter.transcribe(
      { audio: audioBytes, filename: 'fixture.wav', language: 'en' },
      { fetchImpl: stubFetch(calls, 200, OPENAI_VERBOSE_FIXTURE), correlationId: '00000000-0000-4000-8000-000000000001' },
    )
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe('https://provider.test/v1/audio/transcriptions')
    expect(calls[0].init.method).toBe('POST')
    expect(calls[0].init.body).toBeInstanceOf(FormData)
    expect(calls[0].init.redirect).toBe('error')
    expect((calls[0].init.headers as Record<string, string>).authorization).toBe('Bearer test-fixture-api-key')
    expect((calls[0].init.headers as Record<string, string>)['x-correlation-id']).toBe('00000000-0000-4000-8000-000000000001')
    expect(result.usage.source).toBe('provider_reported')
    expect(result.segments).toHaveLength(2)
  })

  it('posts the ElevenLabs multipart body with xi-api-key auth', async () => {
    const calls: CapturedCall[] = []
    const adapter = createTranscriptionAdapter(provider({ protocol: 'elevenlabs_transcriptions', modelId: 'scribe_v1', capabilities: { diarization: true, wordTimestamps: true } }))
    const result = await adapter.transcribe({ audio: audioBytes, filename: 'fixture.wav', diarize: true }, { fetchImpl: stubFetch(calls, 200, ELEVENLABS_FIXTURE) })
    expect(calls[0].url).toBe('https://provider.test/v1/speech-to-text')
    expect((calls[0].init.headers as Record<string, string>)['xi-api-key']).toBe('test-fixture-api-key')
    expect((calls[0].init.headers as Record<string, string>).authorization).toBeUndefined()
    expect(result.segments).toHaveLength(2)
  })

  it('maps provider status codes onto stable retry semantics without leaking bodies', async () => {
    const cases: { status: number; code: string; retryable: boolean }[] = [
      { status: 401, code: 'AI_CREDENTIAL_INVALID', retryable: false },
      { status: 403, code: 'AI_CREDENTIAL_INVALID', retryable: false },
      { status: 429, code: 'AI_RATE_LIMITED', retryable: true },
      { status: 500, code: 'AI_PROVIDER_ERROR', retryable: true },
      { status: 400, code: 'AI_PROVIDER_ERROR', retryable: false },
    ]
    for (const entry of cases) {
      const adapter = createTranscriptionAdapter(provider())
      const error = await adapter.transcribe({ audio: audioBytes, filename: 'fixture.wav' }, { fetchImpl: stubFetch([], entry.status, { error: { message: 'TEST_FIXTURE provider failure' } }) })
        .then(() => null, (caught: unknown) => caught as { code: string; retryable: boolean; status: number; message: string })
      expect(error).toMatchObject({ code: entry.code, retryable: entry.retryable, status: entry.status })
      expect(error?.message).toBe(entry.code)
      expect(error?.message).not.toContain('TEST_FIXTURE')
    }
  })

  it('rejects non-JSON, oversized and invalid payloads', async () => {
    const adapter = createTranscriptionAdapter(provider())
    await expect(adapter.transcribe({ audio: audioBytes, filename: 'fixture.wav' }, { fetchImpl: stubFetch([], 200, '{not json') }))
      .rejects.toMatchObject({ code: 'AI_RESPONSE_INVALID' })
    await expect(adapter.transcribe({ audio: audioBytes, filename: 'fixture.wav' }, { fetchImpl: stubFetch([], 200, { text: 'x', filler: 'y'.repeat(4_096) }), maxResponseBytes: 512 }))
      .rejects.toMatchObject({ code: 'AI_RESPONSE_INVALID' })
    await expect(adapter.transcribe({ audio: audioBytes, filename: 'fixture.wav' }, { fetchImpl: stubFetch([], 200, { segments: [] }) }))
      .rejects.toMatchObject({ code: 'AI_RESPONSE_INVALID' })
    await expect(adapter.transcribe({ audio: audioBytes, filename: 'fixture.wav' }, { fetchImpl: stubFetch([], 200, { text: 'x', segments: [{ start: 9, end: 1, text: 'x' }] }) }))
      .rejects.toMatchObject({ code: 'AI_RESPONSE_INVALID' })
  })

  it('rejects an oversized declared content-length without reading the body', async () => {
    const adapter = createTranscriptionAdapter(provider())
    const declaredOversize = (async () => ({
      ok: true, status: 200,
      headers: new Headers({ 'content-length': '999999999' }),
      arrayBuffer: async () => new ArrayBuffer(2),
    })) as unknown as typeof fetch
    await expect(adapter.transcribe({ audio: audioBytes, filename: 'fixture.wav' }, { fetchImpl: declaredOversize }))
      .rejects.toMatchObject({ code: 'AI_RESPONSE_INVALID' })
  })

  it('times out a stalled provider and cancels on an aborted caller signal', async () => {
    const stalled: typeof fetch = (_input, init) => {
      const { promise, reject } = Promise.withResolvers<Response>()
      init?.signal?.addEventListener('abort', () => reject(new Error('TEST_FIXTURE aborted')))
      return promise
    }
    const adapter = createTranscriptionAdapter(provider({ requestTimeoutMs: 25 }))
    await expect(adapter.transcribe({ audio: audioBytes, filename: 'fixture.wav' }, { fetchImpl: stalled }))
      .rejects.toMatchObject({ code: 'AI_TIMEOUT', retryable: true })

    const controller = new AbortController()
    controller.abort()
    await expect(adapter.transcribe({ audio: audioBytes, filename: 'fixture.wav' }, { fetchImpl: stalled, signal: controller.signal }))
      .rejects.toMatchObject({ code: 'AI_CANCELLED', retryable: false })
  })

  it('blocks a destination outside the allowlist before any fetch', async () => {
    const calls: CapturedCall[] = []
    // A loopback literal is rejected by the policy without any DNS lookup or socket.
    const adapter = createTranscriptionAdapter(provider({ baseUrl: 'http://127.0.0.1:9', destinationPolicy: { allowlist: [] } }))
    await expect(adapter.transcribe({ audio: audioBytes, filename: 'fixture.wav' }, { fetchImpl: stubFetch(calls, 200, OPENAI_VERBOSE_FIXTURE) }))
      .rejects.toMatchObject({ code: 'AI_DESTINATION_BLOCKED', retryable: false })
    expect(calls).toHaveLength(0)
  })

  it('returns explicitly labelled test data for the mock protocol without any request', async () => {
    const calls: CapturedCall[] = []
    const adapter = createTranscriptionAdapter(provider({ protocol: 'mock_transcriptions', apiKey: '', modelId: 'mock-stt' }))
    const result = await adapter.transcribe({ audio: audioBytes, filename: 'fixture.wav', language: 'en' }, { fetchImpl: stubFetch(calls, 200, {}) })
    expect(result.text).toContain('[MOCK_TRANSCRIPTION_TEST_DATA:fixture.wav]')
    expect(result.segments).toEqual([])
    expect(result.usage.source).toBe('unavailable')
    expect(calls).toHaveLength(0)
  })
})
