import { randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'

/**
 * Deterministic local mock AI provider for automated tests only.
 *
 * It speaks the OpenAI-compatible `GET /v1/models` and `POST /v1/chat/completions` shapes, plus the
 * speech-to-text shapes `POST /v1/audio/transcriptions` (OpenAI / OpenAI-compatible) and
 * `POST /v1/speech-to-text` (ElevenLabs), so the real adapters, SSRF policy and gateway execute
 * unchanged. Every response carries `x-mock-provider: true`, mock chat text is prefixed
 * `[MOCK_AI_OUTPUT]` and every mock transcript is marked `[MOCK_STT_OUTPUT:test-data]`, so mock
 * output can never be mistaken for real output.
 *
 * Multipart audio is inspected only far enough to route a request: form field values and the audio
 * part's filename/size are summarized, the audio bytes are discarded, and credentials are recorded
 * as present/absent only. Nothing here logs a body.
 */

/**
 * Deterministic transcription fixtures. Each value is exposed under a `transcription_` name so it can
 * never be confused with a text-generation behaviour, and each produces the matching OpenAI and
 * ElevenLabs payload shapes.
 *
 * - `transcription_valid_segments`: valid segment timestamps, contiguous and monotonic.
 * - `transcription_valid_words`: the same transcript with valid word timestamps requested.
 * - `transcription_multilingual_unicode`: Myanmar, Arabic, Devanagari, CJK, emoji and combining marks.
 * - `transcription_empty`: a successful transcript that contains no speech.
 * - `transcription_invalid_timestamps`: backwards and negative timestamps the adapters must reject.
 * - `transcription_malformed_response`: unparseable JSON with a `200`.
 * - `transcription_rate_limited` / `transcription_timeout`: retryable transport failures.
 * - `transcription_partial_chunk_failure`: only the first chunk of a longer source was transcribed.
 * - `transcription_unknown_outcome`: a `200` whose body names no transcript at all.
 * - `transcription_oversized`: a transcript larger than any caller's response ceiling.
 * - `transcription_unsupported_language` / `transcription_unsupported_model`: provider rejections.
 */
export type MockTranscriptionBehaviour =
  | 'transcription_valid_segments' | 'transcription_valid_words' | 'transcription_multilingual_unicode'
  | 'transcription_empty' | 'transcription_invalid_timestamps' | 'transcription_malformed_response'
  | 'transcription_rate_limited' | 'transcription_timeout' | 'transcription_partial_chunk_failure'
  | 'transcription_unknown_outcome' | 'transcription_oversized' | 'transcription_unsupported_language'
  | 'transcription_unsupported_model'

export const MOCK_TRANSCRIPTION_BEHAVIOURS: readonly MockTranscriptionBehaviour[] = [
  'transcription_valid_segments', 'transcription_valid_words', 'transcription_multilingual_unicode',
  'transcription_empty', 'transcription_invalid_timestamps', 'transcription_malformed_response',
  'transcription_rate_limited', 'transcription_timeout', 'transcription_partial_chunk_failure',
  'transcription_unknown_outcome', 'transcription_oversized', 'transcription_unsupported_language',
  'transcription_unsupported_model',
]

export function isMockTranscriptionBehaviour(value: string): value is MockTranscriptionBehaviour {
  return (MOCK_TRANSCRIPTION_BEHAVIOURS as readonly string[]).includes(value)
}

/** Text-generation behaviours, extended with every transcription fixture. */
export type MockBehaviour =
  | 'success' | 'structured' | 'invalid_credentials' | 'rate_limited' | 'timeout'
  | 'invalid_json' | 'oversized' | 'network_interruption' | 'unsupported_model' | 'server_error' | 'echo_usage'
  | MockTranscriptionBehaviour

export interface MockProviderOptions {
  behaviour?: MockBehaviour
  /** Transcription fixture, chosen independently of `behaviour`. Defaults to valid segments. */
  transcriptionBehaviour?: MockTranscriptionBehaviour
  /** Fixed port, used when a separate process must name this endpoint in an allowlist. */
  port?: number
  /** Delay applied before responding, used for timeout and cancellation tests. */
  delayMs?: number
  models?: string[]
}

export interface MockProvider {
  url: string
  host: string
  port: number
  /** Recorded calls. `body` is the parsed JSON body, or a multipart summary for audio endpoints. */
  requests: { method: string; path: string; authorized: boolean; body: unknown }[]
  /** Choose the text behaviour, or a transcription fixture (which then applies to audio endpoints). */
  setBehaviour(behaviour: MockBehaviour): void
  /** Choose the transcription fixture without changing the text behaviour. */
  setTranscriptionBehaviour(behaviour: MockTranscriptionBehaviour): void
  close(): Promise<void>
}

const credentials = new Set<string>(['test-mock-credential'])

/** Every mock transcript carries this marker so mock output can never be read as real output. */
export const MOCK_STT_MARKER = '[MOCK_STT_OUTPUT:test-data]'

const transcriptionPaths: Record<string, true> = { '/v1/audio/transcriptions': true, '/v1/speech-to-text': true }

/** A multipart request summarized for routing: field values plus the audio part's metadata only. */
export interface MockMultipartSummary {
  /** Non-file form fields in wire order; repeated fields (`timestamp_granularities[]`) become arrays. */
  fields: Record<string, string | string[]>
  /** The `file` part's metadata. Its bytes are counted and dropped, never retained. */
  file: { filename: string | null; mimeType: string | null; bytes: number } | null
}

/**
 * Summarize a multipart body just far enough to route a transcription request. No audio byte,
 * header value or credential is retained: only form field values and the file part's size.
 */
export function summarizeMultipart(body: Buffer, contentType: string): MockMultipartSummary {
  const summary: MockMultipartSummary = { fields: {}, file: null }
  if (!body.length) return summary
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;,\s]+))/i.exec(contentType)
  const boundary = (boundaryMatch?.[1] ?? boundaryMatch?.[2] ?? '').trim()
  if (!boundary) return summary
  const opener = Buffer.from(`--${boundary}`, 'latin1')
  // A real delimiter is preceded by CRLF, so audio bytes that happen to contain the boundary text
  // are not mistaken for the start of the next part.
  const separator = Buffer.from(`\r\n--${boundary}`, 'latin1')
  let cursor = body.subarray(0, opener.length).equals(opener) ? 0 : body.indexOf(separator)
  while (cursor !== -1) {
    let partStart = cursor + (cursor === 0 ? opener.length : separator.length)
    if (body[partStart] === 0x2d && body[partStart + 1] === 0x2d) break
    if (body[partStart] === 0x0d && body[partStart + 1] === 0x0a) partStart += 2
    const headerEnd = body.indexOf('\r\n\r\n', partStart)
    if (headerEnd === -1) break
    const contentStart = headerEnd + 4
    const nextSeparator = body.indexOf(separator, contentStart)
    const contentEnd = nextSeparator === -1 ? body.length : nextSeparator
    const headerText = body.subarray(partStart, headerEnd).toString('utf8')
    const name = /name="([^"]*)"/i.exec(headerText)?.[1] ?? ''
    const filename = /filename="([^"]*)"/i.exec(headerText)?.[1] ?? null
    if (filename !== null) {
      const mimeType = /content-type:\s*([^\r\n;]+)/i.exec(headerText)?.[1]?.trim() ?? null
      summary.file = { filename, mimeType, bytes: contentEnd - contentStart }
    } else if (name) {
      const value = body.subarray(contentStart, contentEnd).toString('utf8')
      const previous = summary.fields[name]
      summary.fields[name] = previous === undefined ? value : Array.isArray(previous) ? [...previous, value] : [previous, value]
    }
    cursor = nextSeparator
  }
  return summary
}

/** Read one form field, including repeated fields such as `timestamp_granularities[]`. */
function fieldValues(fields: MockMultipartSummary['fields'], name: string): string[] {
  const value = fields[name]
  if (value === undefined) return []
  return Array.isArray(value) ? value : [value]
}

interface SttFixtureWord { word: string; start: number; end: number }
interface SttFixtureSegment { start: number; end: number; text: string; speaker: string; words: SttFixtureWord[] }
interface SttFixture { language: string; languageCode: string; durationSeconds: number; segments: SttFixtureSegment[] }

/** Valid fixture: two segments, contiguous and monotonic, with word timings inside their segment. */
const STT_VALID: SttFixture = {
  language: 'english',
  languageCode: 'eng',
  durationSeconds: 5,
  segments: [
    {
      start: 0, end: 2.5, speaker: 'speaker_0', text: 'Mock transcription of test audio.',
      words: [
        { word: 'Mock', start: 0, end: 0.4 },
        { word: 'transcription', start: 0.5, end: 1.2 },
        { word: 'of', start: 1.3, end: 1.5 },
        { word: 'test', start: 1.6, end: 1.9 },
        { word: 'audio.', start: 2, end: 2.5 },
      ],
    },
    {
      start: 2.5, end: 5, speaker: 'speaker_1', text: 'Second deterministic segment.',
      words: [
        { word: 'Second', start: 2.5, end: 3 },
        { word: 'deterministic', start: 3.1, end: 3.9 },
        { word: 'segment.', start: 4, end: 4.4 },
      ],
    },
  ],
}

/**
 * Multilingual fixture. It deliberately mixes scripts and normalization forms (precomposed `café`
 * next to a decomposed `e`+U+0301) so a caller that corrupts Unicode is caught by its own tests.
 */
const STT_MULTILINGUAL: SttFixture = {
  language: 'myanmar',
  languageCode: 'mya',
  durationSeconds: 4,
  segments: [
    {
      start: 0, end: 1.8, speaker: 'speaker_0', text: 'မင်္ဂလာပါ ကမ္ဘာ.',
      words: [{ word: 'မင်္ဂလာပါ', start: 0, end: 0.9 }, { word: 'ကမ္ဘာ.', start: 1, end: 1.8 }],
    },
    {
      start: 1.8, end: 3, speaker: 'speaker_1', text: 'مرحبا 你好 नमस्ते 🎙️',
      words: [
        { word: 'مرحبا', start: 1.8, end: 2.2 },
        { word: '你好', start: 2.2, end: 2.5 },
        { word: 'नमस्ते', start: 2.5, end: 2.8 },
        { word: '🎙️', start: 2.8, end: 3 },
      ],
    },
    {
      start: 3, end: 4, speaker: 'speaker_0', text: 'naïve café e\u0301 👩🏽‍💻',
      words: [
        { word: 'naïve', start: 3, end: 3.4 },
        { word: 'café', start: 3.4, end: 3.7 },
        { word: 'e\u0301', start: 3.7, end: 3.9 },
        { word: '👩🏽‍💻', start: 3.9, end: 4 },
      ],
    },
  ],
}

/** Successful transcript that contains no speech, so `text` is legitimately empty. */
const STT_EMPTY: SttFixture = { language: 'english', languageCode: 'eng', durationSeconds: 0, segments: [] }

/** Timestamps that must be rejected: a backwards segment, a backwards word and a negative start. */
const STT_INVALID_TIMESTAMPS: SttFixture = {
  language: 'english',
  languageCode: 'eng',
  durationSeconds: 9,
  segments: [
    {
      start: 9, end: 1, speaker: 'speaker_0', text: 'backwards',
      words: [{ word: 'backwards', start: 9, end: 1 }, { word: 'negative', start: -1, end: 0.5 }],
    },
    { start: 0, end: 1, speaker: 'speaker_1', text: 'fine', words: [{ word: 'fine', start: 0, end: 1 }] },
  ],
}

/** Only the first chunk of a longer source was transcribed; the coverage gap is intentional. */
const STT_PARTIAL: SttFixture = {
  language: 'english',
  languageCode: 'eng',
  durationSeconds: 2.5,
  segments: [
    {
      start: 0, end: 2.5, speaker: 'speaker_0', text: 'Partial chunk one only.',
      words: [
        { word: 'Partial', start: 0, end: 0.6 },
        { word: 'chunk', start: 0.7, end: 1.2 },
        { word: 'one', start: 1.3, end: 1.6 },
        { word: 'only.', start: 1.7, end: 2.5 },
      ],
    },
  ],
}

const fixtureByBehaviour: Partial<Record<MockTranscriptionBehaviour, SttFixture>> = {
  transcription_multilingual_unicode: STT_MULTILINGUAL,
  transcription_empty: STT_EMPTY,
  transcription_invalid_timestamps: STT_INVALID_TIMESTAMPS,
  transcription_partial_chunk_failure: STT_PARTIAL,
}

/** Fixture bodies whose transcript text is valid; transport-failure fixtures fall back to valid text. */
function sttFixtureFor(behaviour: MockTranscriptionBehaviour): SttFixture {
  return fixtureByBehaviour[behaviour] ?? STT_VALID
}

/**
 * OpenAI `verbose_json` / `diarized_json` / `json` shapes, driven by the multipart fields received.
 * Word timings appear only when the caller asked for them, exactly as the documented contract does.
 */
function openAiTranscriptionPayload(behaviour: MockTranscriptionBehaviour, fields: MockMultipartSummary['fields']): Record<string, unknown> {
  const fixture = sttFixtureFor(behaviour)
  const format = fieldValues(fields, 'response_format')[0] ?? 'verbose_json'
  const diarized = format === 'diarized_json'
  // Word timings follow the request, except for the word-timestamp fixture, which always carries them
  // so a test can assert they are present without depending on how the request was formed.
  const wantsWords = !diarized && (behaviour === 'transcription_valid_words' || fieldValues(fields, 'timestamp_granularities[]').includes('word'))
  const words = fixture.segments.flatMap((segment) => segment.words.map((word) => ({ word: word.word, start: word.start, end: word.end })))
  const text = fixture.segments.length ? `${MOCK_STT_MARKER} ${fixture.segments.map((segment) => segment.text).join(' ')}` : ''
  // `mock_marker` restates the marker in the body, because an empty transcript has no text to mark.
  if (format === 'json') return { text, mock_marker: MOCK_STT_MARKER }
  return {
    mock_marker: MOCK_STT_MARKER,
    task: 'transcribe',
    language: fixture.language,
    duration: fixture.durationSeconds,
    text,
    segments: fixture.segments.map((segment, index) => ({
      id: index,
      start: segment.start,
      end: segment.end,
      text: segment.text,
      ...(diarized ? { speaker: segment.speaker } : {}),
      ...(wantsWords ? { words: segment.words.map((word) => ({ word: word.word, start: word.start, end: word.end })) } : {}),
    })),
    ...(wantsWords ? { words } : {}),
    usage: { type: 'duration', seconds: fixture.durationSeconds },
  }
}

/** ElevenLabs `SpeechToTextChunkResponseModel`: words plus spacing entries, no segment list. */
function elevenLabsTranscriptionPayload(behaviour: MockTranscriptionBehaviour, fields: MockMultipartSummary['fields']): Record<string, unknown> {
  const fixture = sttFixtureFor(behaviour)
  const diarize = fieldValues(fields, 'diarize')[0] === 'true'
  const words: Record<string, unknown>[] = []
  for (const segment of fixture.segments) {
    segment.words.forEach((word, index) => {
      words.push({
        text: word.word,
        type: 'word',
        start: word.start,
        end: word.end,
        ...(diarize ? { speaker_id: segment.speaker } : {}),
      })
      // Spacing entries carry timings but are not words; the adapter must never emit them as words.
      if (index < segment.words.length - 1) words.push({ text: ' ', type: 'spacing', start: word.end, end: Math.min(word.end + 0.04, segment.end) })
    })
  }
  return {
    mock_marker: MOCK_STT_MARKER,
    text: fixture.segments.length ? `${MOCK_STT_MARKER} ${fixture.segments.map((segment) => segment.text).join(' ')}` : '',
    language_code: fixture.languageCode,
    language_probability: 0.99,
    words,
    audio_duration_secs: fixture.durationSeconds,
  }
}

/** Unref'd wait that keeps the mock responsive to `close()` even while a timeout fixture is pending. */
function waitWithoutHoldingProcess(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>()
  const timer = setTimeout(resolve, ms)
  timer.unref()
  return promise
}

export async function startMockProvider(options: MockProviderOptions = {}): Promise<MockProvider> {
  const requested = options.behaviour ?? 'success'
  // A transcription fixture passed as `behaviour` selects the fixture and leaves text generation as-is.
  let behaviour: MockBehaviour = isMockTranscriptionBehaviour(requested) ? 'success' : requested
  let transcriptionBehaviour: MockTranscriptionBehaviour = options.transcriptionBehaviour
    ?? (isMockTranscriptionBehaviour(requested) ? requested : 'transcription_valid_segments')
  const requests: MockProvider['requests'] = []
  const models = options.models ?? ['mock-chat-1']
  const server: Server = createServer((request: IncomingMessage, response: ServerResponse) => {
    void handle(request, response)
  })

  async function handle(request: IncomingMessage, response: ServerResponse) {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk as Buffer)
    const raw = Buffer.concat(chunks)
    const pathname = (request.url ?? '/').split('?')[0]
    const multipart = transcriptionPaths[pathname] ? summarizeMultipart(raw, String(request.headers['content-type'] ?? '')) : null
    let body: unknown = multipart
    if (!multipart) {
      try { body = raw.length ? JSON.parse(raw.toString('utf8')) : null } catch { body = null }
    }
    const authorization = request.headers.authorization ?? ''
    requests.push({ method: request.method ?? '', path: request.url ?? '', authorized: authorization.length > 0 || Boolean(request.headers['xi-api-key']), body })
    const send = (status: number, payload: unknown, extra: Record<string, string> = {}) => {
      const text = typeof payload === 'string' ? payload : JSON.stringify(payload)
      response.writeHead(status, { 'content-type': 'application/json', 'x-mock-provider': 'true', ...extra })
      response.end(text)
    }
    if (behaviour === 'network_interruption') { request.socket.destroy(); return }
    if (options.delayMs) await waitWithoutHoldingProcess(options.delayMs)
    if (behaviour === 'timeout' && !transcriptionPaths[pathname]) { await waitWithoutHoldingProcess(5_000); send(200, { data: [] }); return }

    if (transcriptionPaths[pathname]) {
      const elevenLabs = pathname === '/v1/speech-to-text'
      const fields = multipart?.fields ?? {}
      const marker = { 'x-mock-stt-marker': MOCK_STT_MARKER }
      const reject = (status: number, code: string, message: string) => send(status, { error: { code, message: `${MOCK_STT_MARKER} ${message}` } }, marker)
      // Shared credentials/server failures apply to every protocol, exactly as on the text endpoints.
      if (behaviour === 'invalid_credentials') return reject(401, 'invalid_api_key', 'invalid api key')
      if (behaviour === 'server_error') return reject(500, 'internal_error', 'internal error')
      if (behaviour === 'rate_limited' || transcriptionBehaviour === 'transcription_rate_limited') {
        return send(429, { error: { code: 'rate_limit_exceeded', message: `${MOCK_STT_MARKER} rate limited` } }, { 'retry-after': '1', ...marker })
      }
      if (transcriptionBehaviour === 'transcription_unsupported_language') return reject(400, 'unsupported_language', 'unsupported language')
      if (transcriptionBehaviour === 'transcription_unsupported_model') return reject(404, 'model_not_found', 'model not found')
      if (transcriptionBehaviour === 'transcription_malformed_response') return send(200, `${MOCK_STT_MARKER}{not json`, marker)
      if (transcriptionBehaviour === 'transcription_oversized') return send(200, { text: `${MOCK_STT_MARKER} ${'x'.repeat(2 * 1024 * 1024)}` }, marker)
      // A 200 that names no transcript: the caller must fail closed instead of inventing one.
      if (transcriptionBehaviour === 'transcription_unknown_outcome') return send(200, { status: 'unknown', outcome: 'unknown', message: `${MOCK_STT_MARKER} unknown outcome` }, { ...marker, 'x-mock-outcome': 'unknown' })
      if (behaviour === 'timeout' || transcriptionBehaviour === 'transcription_timeout') await waitWithoutHoldingProcess(5_000)
      const partial = transcriptionBehaviour === 'transcription_partial_chunk_failure'
      const payload = elevenLabs
        ? elevenLabsTranscriptionPayload(transcriptionBehaviour, fields)
        : openAiTranscriptionPayload(transcriptionBehaviour, fields)
      return send(200, payload, { ...marker, ...(partial ? { 'x-mock-chunk-status': 'partial', 'x-mock-missing-chunks': '1' } : {}) })
    }

    if (request.url === '/v1/models' && request.method === 'GET') {
      if (behaviour === 'invalid_credentials' || !credentials.has(authorization.replace(/^Bearer /, ''))) return send(401, { error: { message: 'invalid api key', type: 'invalid_request_error' } })
      if (behaviour === 'rate_limited') return send(429, { error: { message: 'rate limited' } }, { 'retry-after': '1' })
      if (behaviour === 'server_error') return send(500, { error: { message: 'internal' } })
      return send(200, { object: 'list', data: models.map((id) => ({ id, object: 'model' })) })
    }
    if (request.url === '/v1/chat/completions' && request.method === 'POST') {
      if (behaviour === 'invalid_credentials') return send(401, { error: { message: 'invalid api key' } })
      if (behaviour === 'rate_limited') return send(429, { error: { message: 'rate limited' } }, { 'retry-after': '1' })
      if (behaviour === 'server_error') return send(500, { error: { message: 'internal' } })
      if (behaviour === 'unsupported_model') return send(404, { error: { message: 'model not found', code: 'model_not_found' } })
      if (behaviour === 'invalid_json') { response.writeHead(200, { 'content-type': 'application/json', 'x-mock-provider': 'true' }); response.end('{not json'); return }
      if (behaviour === 'oversized') return send(200, { choices: [{ message: { content: 'x'.repeat(2 * 1024 * 1024) } }], usage: { prompt_tokens: 1, completion_tokens: 1 } })
      const wantsJson = Boolean(body && typeof body === 'object' && 'response_format' in body)
      const content = wantsJson
        ? JSON.stringify({ mock: true, testData: true, purpose: 'structured' })
        : '[MOCK_AI_OUTPUT:test-data] This is deterministic test data, not commercial AI output.'
      return send(200, { id: `mock-${randomUUID()}`, object: 'chat.completion', model: models[0], choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }], usage: { prompt_tokens: 17, completion_tokens: 23, total_tokens: 40, cached_tokens: 5 } })
    }
    send(404, { error: { message: 'unsupported endpoint' } })
  }

  const { promise, resolve, reject } = Promise.withResolvers<void>()
  server.once('error', reject)
  server.listen(options.port ?? 0, '127.0.0.1', resolve)
  await promise
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Mock provider did not bind a port')
  return {
    url: `http://127.0.0.1:${address.port}`,
    host: '127.0.0.1',
    port: address.port,
    requests,
    setBehaviour(next: MockBehaviour) {
      if (isMockTranscriptionBehaviour(next)) { transcriptionBehaviour = next; return }
      behaviour = next
    },
    setTranscriptionBehaviour(next: MockTranscriptionBehaviour) { transcriptionBehaviour = next },
    close: async () => { const closing = Promise.withResolvers<void>(); server.close((error) => error ? closing.reject(error) : closing.resolve()); await closing.promise },
  }
}
