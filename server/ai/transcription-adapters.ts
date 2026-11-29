import { z } from 'zod'
import { isTranscriptionProtocol as isSharedTranscriptionProtocol, TRANSCRIPTION_PROTOCOLS, type TranscriptionProtocol } from '../../shared/ai.js'
import { assertDestination, DestinationError, joinProviderUrl, type DestinationPolicy } from './destination.js'

export const transcriptionProtocolSchema = z.enum(TRANSCRIPTION_PROTOCOLS)
export { TRANSCRIPTION_PROTOCOLS }
export type { TranscriptionProtocol }

/** Narrow an arbitrary stored protocol string to a protocol with a transcription contract. */
export function isTranscriptionProtocol(value: string): value is TranscriptionProtocol {
  return isSharedTranscriptionProtocol(value as TranscriptionProtocol)
}

/**
 * Provider-neutral speech-to-text adapters (Phase 4B).
 *
 * Only official, documented HTTP contracts are encoded here:
 * - `openai_transcriptions`: `POST /v1/audio/transcriptions`, multipart, bearer auth.
 * - `openai_compatible_transcriptions`: the same wire shape at an operator-configured base URL.
 * - `elevenlabs_transcriptions`: `POST /v1/speech-to-text`, multipart, `xi-api-key` auth.
 * - `mock_transcriptions`: deterministic in-process test protocol. It never touches the network and
 *   labels every payload as test data.
 *
 * The adapter never claims a capability on a model's behalf. Response format, timestamp
 * granularity, diarization and prompting are driven by capability flags supplied by the caller (the
 * `ai_models` row) and by what the caller asked for (`TranscriptionRequest`). Anything requested that
 * the declared capabilities cannot satisfy fails closed with `AI_REQUEST_INVALID` instead of being
 * silently dropped or downgraded.
 */

/** Audio container formats documented for the official OpenAI transcription endpoint. */
export const OPENAI_TRANSCRIPTION_AUDIO_FORMATS = ['flac', 'mp3', 'mp4', 'mpeg', 'mpga', 'm4a', 'ogg', 'wav', 'webm'] as const

/** Response formats that carry normalized structure. `text`, `srt` and `vtt` do not. */
export const NORMALIZABLE_RESPONSE_FORMATS = ['json', 'verbose_json', 'diarized_json'] as const
export type NormalizableResponseFormat = (typeof NORMALIZABLE_RESPONSE_FORMATS)[number]

const nonNegativeSeconds = z.number().finite().nonnegative()
const languageSchema = z.string().min(2).max(16).regex(/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/, 'Unsupported language code')

export const transcriptionWordSchema = z.object({
  word: z.string(),
  startSeconds: nonNegativeSeconds,
  endSeconds: nonNegativeSeconds,
  /** Present only when the provider itself labelled the speaker. */
  speaker: z.string().optional(),
}).strict().superRefine((value, ctx) => {
  if (value.endSeconds < value.startSeconds) ctx.addIssue({ code: 'custom', path: ['endSeconds'], message: 'Word ends before it starts' })
})
export type TranscriptionWord = z.infer<typeof transcriptionWordSchema>

export const transcriptionSegmentSchema = z.object({
  startSeconds: nonNegativeSeconds,
  endSeconds: nonNegativeSeconds,
  text: z.string(),
  words: z.array(transcriptionWordSchema).optional(),
  speaker: z.string().optional(),
}).strict().superRefine((value, ctx) => {
  if (value.endSeconds < value.startSeconds) ctx.addIssue({ code: 'custom', path: ['endSeconds'], message: 'Segment ends before it starts' })
})
export type TranscriptionSegment = z.infer<typeof transcriptionSegmentSchema>

export const transcriptionUsageSchema = z.object({
  /** Provider-reported billable audio duration in seconds, or null when the provider reported none. */
  audioSeconds: nonNegativeSeconds.nullable(),
  requestCount: z.literal(1),
  source: z.enum(['provider_reported', 'unavailable']),
}).strict()
export type TranscriptionUsage = z.infer<typeof transcriptionUsageSchema>

export const normalizedTranscriptionSchema = z.object({
  text: z.string(),
  language: z.string().nullable(),
  durationSeconds: nonNegativeSeconds.nullable(),
  segments: z.array(transcriptionSegmentSchema),
  words: z.array(transcriptionWordSchema).optional(),
  usage: transcriptionUsageSchema,
}).strict()
export type NormalizedTranscription = z.infer<typeof normalizedTranscriptionSchema>

/** Capability flags the caller reads from the model row. A missing flag means "unsupported". */
export const transcriptionCapabilitiesSchema = z.object({
  /** `response_format=verbose_json` with `timestamp_granularities[]` (for example `whisper-1`). */
  verboseJson: z.boolean().default(false),
  /** `response_format=diarized_json` with `segments[].speaker` (for example `gpt-4o-transcribe-diarize`). */
  diarizedJson: z.boolean().default(false),
  wordTimestamps: z.boolean().default(false),
  diarization: z.boolean().default(false),
  /** A `prompt` bias field is accepted. */
  prompt: z.boolean().default(false),
}).strict()
export type TranscriptionModelCapabilities = z.infer<typeof transcriptionCapabilitiesSchema>
export type TranscriptionCapabilityFlags = z.input<typeof transcriptionCapabilitiesSchema>

/** The STT columns the admin layer persists on `ai_models` (see `service.ts` model rows). */
export interface TranscriptionModelProfile {
  timestampGranularity: 'none' | 'segment' | 'word' | 'character' | null
  supportsDiarization: boolean
  /** Explicit response-format allowlist; when absent it is derived from the timestamp granularity. */
  supportedResponseFormats?: readonly NormalizableResponseFormat[]
  supportsPrompt?: boolean
}

/**
 * Derive the adapter's capability flags from persisted model fields. Nothing is guessed about a
 * model by name: the granularity and diarization flags are the operator's own declarations, and an
 * explicit `supportedResponseFormats` list always wins over the derived default.
 */
export function capabilitiesFromModelProfile(profile: TranscriptionModelProfile): TranscriptionModelCapabilities {
  const granularity = profile.timestampGranularity ?? 'none'
  const wordTimestamps = granularity === 'word' || granularity === 'character'
  const structured = granularity === 'segment' || wordTimestamps
  const formats = profile.supportedResponseFormats
  return transcriptionCapabilitiesSchema.parse({
    verboseJson: formats ? formats.includes('verbose_json') : structured,
    diarizedJson: formats ? formats.includes('diarized_json') : profile.supportsDiarization && granularity === 'segment',
    wordTimestamps,
    diarization: profile.supportsDiarization,
    prompt: profile.supportsPrompt ?? false,
  })
}

/** Provider-specific ElevenLabs knobs that have no normalized equivalent. */
export const elevenLabsOptionsSchema = z.object({
  tagAudioEvents: z.boolean().optional(),
  numSpeakers: z.number().int().min(1).max(100).optional(),
  /** Documented input-format hint: 16-bit PCM at 16 kHz, or anything else. */
  fileFormat: z.enum(['pcm_s16le_16', 'other']).optional(),
  timestampsGranularity: z.enum(['word', 'character']).optional(),
}).strict()
export type ElevenLabsOptions = z.infer<typeof elevenLabsOptionsSchema>

export const transcriptionJobSchema = z.object({
  filename: z.string().min(1).max(255),
  mimeType: z.string().min(1).max(128).optional(),
  language: languageSchema.optional(),
  prompt: z.string().max(2_048).optional(),
  granularities: z.array(z.enum(['segment', 'word'])).min(1).max(2).optional(),
  diarize: z.boolean().optional(),
  responseFormat: z.enum(NORMALIZABLE_RESPONSE_FORMATS).optional(),
  elevenLabs: elevenLabsOptionsSchema.optional(),
}).strict()
export type TranscriptionJobOptions = z.infer<typeof transcriptionJobSchema>

export interface TranscriptionRequest extends TranscriptionJobOptions {
  /** Audio bytes or blob taken from a verified media artifact. */
  audio: Uint8Array | ArrayBuffer | Blob
}

export interface TranscriptionProvider {
  protocol: TranscriptionProtocol
  baseUrl: string
  apiKey: string
  modelId: string
  capabilities?: TranscriptionCapabilityFlags
  requestTimeoutMs?: number
  maxResponseBytes?: number
  destinationPolicy?: DestinationPolicy
}

export interface TranscriptionCallOptions {
  signal?: AbortSignal
  /** Hard ceiling independent of the provider's configured timeout. */
  maxRequestMs?: number
  maxResponseBytes?: number
  correlationId?: string
  /** Test seam: replaces the global fetch. Production callers never set this. */
  fetchImpl?: typeof fetch
}

export type TranscriptionErrorCode =
  | 'AI_REQUEST_INVALID' | 'AI_CAPABILITY_UNSUPPORTED' | 'AI_DESTINATION_BLOCKED' | 'AI_CREDENTIAL_INVALID'
  | 'AI_RATE_LIMITED' | 'AI_PROVIDER_ERROR' | 'AI_RESPONSE_INVALID' | 'AI_TIMEOUT' | 'AI_CANCELLED'

export class TranscriptionAdapterError extends Error {
  constructor(public readonly code: TranscriptionErrorCode, public readonly retryable: boolean, public readonly status: number | null = null) {
    super(code)
    this.name = 'TranscriptionAdapterError'
  }
}

const requestInvalid = (): TranscriptionAdapterError => new TranscriptionAdapterError('AI_REQUEST_INVALID', false)
const responseInvalid = (status: number | null = 200): TranscriptionAdapterError => new TranscriptionAdapterError('AI_RESPONSE_INVALID', false, status)

function providerError(status: number): TranscriptionAdapterError {
  if (status === 401 || status === 403) return new TranscriptionAdapterError('AI_CREDENTIAL_INVALID', false, status)
  if (status === 429) return new TranscriptionAdapterError('AI_RATE_LIMITED', true, status)
  return new TranscriptionAdapterError('AI_PROVIDER_ERROR', status >= 500, status)
}

export interface PreparedTranscriptionRequest {
  endpoint: URL
  form: FormData
  headers: Record<string, string>
}

/**
 * Append the audio artifact as the multipart `file` part. A `Uint8Array` view is copied into an
 * `ArrayBuffer`-backed copy so the `BlobPart` overload is satisfied for any caller-supplied view
 * (a `Buffer`, a `SharedArrayBuffer` slice, or a `Uint8Array` over a pooled allocation).
 */
function appendAudio(form: FormData, request: TranscriptionRequest): void {
  if (request.audio instanceof Blob) { form.append('file', request.audio, request.filename); return }
  const mimeType = request.mimeType ?? 'application/octet-stream'
  // Copy the view so a pooled or shared buffer offset never leaks into the request body.
  const bytes = request.audio instanceof Uint8Array ? new Uint8Array(request.audio) : request.audio
  form.append('file', new Blob([bytes], { type: mimeType }), request.filename)
}

export interface ValidatedTranscriptionJob extends TranscriptionJobOptions {
  granularities: ('segment' | 'word')[]
}

/** Validate the caller's options and give them explicit defaults. */
export function validateTranscriptionRequest(request: TranscriptionRequest): ValidatedTranscriptionJob {
  const parsed = transcriptionJobSchema.safeParse({
    filename: request.filename,
    mimeType: request.mimeType,
    language: request.language,
    prompt: request.prompt,
    granularities: request.granularities,
    diarize: request.diarize,
    responseFormat: request.responseFormat,
    elevenLabs: request.elevenLabs,
  })
  if (!parsed.success) throw requestInvalid()
  return { ...parsed.data, granularities: parsed.data.granularities ?? ['segment'] }
}

/** The official OpenAI endpoint documents an explicit input-format list, so gate on it. */
function assertOpenAiAudioFormat(filename: string): void {
  const match = /\.([A-Za-z0-9]+)$/.exec(filename)
  const extension = match ? match[1].toLowerCase() : ''
  if (!(OPENAI_TRANSCRIPTION_AUDIO_FORMATS as readonly string[]).includes(extension)) throw requestInvalid()
}

export interface ResponseFormatSelection {
  capabilities: TranscriptionModelCapabilities
  job: ValidatedTranscriptionJob
}

/**
 * Choose the OpenAI `response_format`. It never asks for a richer format than the caller declared
 * the model supports, and never drops a requirement that cannot be satisfied.
 */
export function selectOpenAiResponseFormat(selection: ResponseFormatSelection): NormalizableResponseFormat {
  const { capabilities, job } = selection
  const wantsWords = job.granularities.includes('word')
  if (wantsWords && !(capabilities.wordTimestamps && capabilities.verboseJson)) throw requestInvalid()
  if (job.diarize && !capabilities.diarization) throw requestInvalid()
  if (job.responseFormat === 'verbose_json' && !capabilities.verboseJson) throw requestInvalid()
  if (job.responseFormat === 'diarized_json' && !capabilities.diarizedJson) throw requestInvalid()
  if (wantsWords && job.responseFormat !== undefined && job.responseFormat !== 'verbose_json') throw requestInvalid()
  if (job.responseFormat) return job.responseFormat
  if (job.diarize && capabilities.diarizedJson) return 'diarized_json'
  return capabilities.verboseJson ? 'verbose_json' : 'json'
}

/** Build the OpenAI / OpenAI-compatible multipart request without performing any I/O. */
export function prepareOpenAiTranscriptionRequest(provider: TranscriptionProvider, request: TranscriptionRequest): PreparedTranscriptionRequest {
  const capabilities = transcriptionCapabilitiesSchema.parse(provider.capabilities ?? {})
  const job = validateTranscriptionRequest(request)
  if (provider.protocol === 'openai_transcriptions') assertOpenAiAudioFormat(job.filename)
  if (job.prompt !== undefined && !capabilities.prompt) throw requestInvalid()
  const responseFormat = selectOpenAiResponseFormat({ capabilities, job })
  const form = new FormData()
  appendAudio(form, request)
  form.append('model', provider.modelId)
  form.append('response_format', responseFormat)
  if (job.language) form.append('language', job.language)
  if (job.prompt !== undefined) form.append('prompt', job.prompt)
  // Documented requirement: diarized transcripts are produced with automatic chunking.
  if (responseFormat === 'diarized_json') form.append('chunking_strategy', 'auto')
  // `timestamp_granularities[]` is only valid together with `verbose_json`.
  if (responseFormat === 'verbose_json') {
    for (const granularity of ['segment', 'word'] as const) if (job.granularities.includes(granularity)) form.append('timestamp_granularities[]', granularity)
  }
  return {
    endpoint: joinProviderUrl(new URL(provider.baseUrl), '/v1/audio/transcriptions'),
    form,
    headers: { authorization: `Bearer ${provider.apiKey}` },
  }
}

/** Build the ElevenLabs multipart request without performing any I/O. */
export function prepareElevenLabsTranscriptionRequest(provider: TranscriptionProvider, request: TranscriptionRequest): PreparedTranscriptionRequest {
  const capabilities = transcriptionCapabilitiesSchema.parse(provider.capabilities ?? {})
  const job = validateTranscriptionRequest(request)
  const options = job.elevenLabs ?? {}
  if (job.prompt !== undefined || job.responseFormat !== undefined) throw requestInvalid()
  if (job.diarize && !capabilities.diarization) throw requestInvalid()
  if (options.numSpeakers !== undefined && !job.diarize) throw requestInvalid()
  if (options.timestampsGranularity !== undefined && !capabilities.wordTimestamps) throw requestInvalid()
  const form = new FormData()
  appendAudio(form, request)
  form.append('model_id', provider.modelId)
  if (job.language) form.append('language_code', job.language)
  if (job.diarize !== undefined) form.append('diarize', String(job.diarize))
  if (options.numSpeakers !== undefined) form.append('num_speakers', String(options.numSpeakers))
  if (options.tagAudioEvents !== undefined) form.append('tag_audio_events', String(options.tagAudioEvents))
  if (options.fileFormat !== undefined) form.append('file_format', options.fileFormat)
  if (options.timestampsGranularity !== undefined) form.append('timestamps_granularity', options.timestampsGranularity)
  return {
    endpoint: joinProviderUrl(new URL(provider.baseUrl), '/v1/speech-to-text'),
    form,
    headers: { 'xi-api-key': provider.apiKey },
  }
}

const rawWordSchema = z.object({
  word: z.string().optional(),
  text: z.string().optional(),
  start: nonNegativeSeconds,
  end: nonNegativeSeconds,
  speaker: z.string().nullable().optional(),
  speaker_id: z.string().nullable().optional(),
}).passthrough()

const rawSegmentSchema = z.object({
  start: nonNegativeSeconds,
  end: nonNegativeSeconds,
  text: z.string(),
  words: z.array(rawWordSchema).optional(),
  speaker: z.string().nullable().optional(),
}).passthrough()

const rawUsageSchema = z.object({
  /** `{ type: 'duration', seconds }` for the newer transcription models. */
  type: z.string().optional(),
  seconds: nonNegativeSeconds.optional(),
  audio_seconds: nonNegativeSeconds.optional(),
}).passthrough()

const openAiResponseSchema = z.object({
  text: z.string(),
  language: z.string().optional(),
  duration: nonNegativeSeconds.nullable().optional(),
  segments: z.array(rawSegmentSchema).optional(),
  words: z.array(rawWordSchema).optional(),
  usage: rawUsageSchema.nullable().optional(),
}).passthrough()

const elevenLabsWordSchema = z.object({
  text: z.string(),
  type: z.enum(['word', 'spacing', 'audio_event']).optional(),
  start: nonNegativeSeconds.nullable().optional(),
  end: nonNegativeSeconds.nullable().optional(),
  speaker_id: z.string().nullable().optional(),
}).passthrough()

const elevenLabsResponseSchema = z.object({
  text: z.string(),
  language_code: z.string().nullable().optional(),
  language_probability: z.number().finite().optional(),
  words: z.array(elevenLabsWordSchema).optional(),
  audio_duration_secs: nonNegativeSeconds.nullable().optional(),
}).passthrough()

function normalizeWord(raw: z.infer<typeof rawWordSchema>): TranscriptionWord {
  const word = raw.word ?? raw.text
  const speaker = raw.speaker ?? raw.speaker_id ?? undefined
  if (word === undefined) throw responseInvalid()
  const parsed = transcriptionWordSchema.safeParse({ word, startSeconds: raw.start, endSeconds: raw.end, ...(speaker ? { speaker } : {}) })
  if (!parsed.success) throw responseInvalid()
  return parsed.data
}

function normalizeSegment(raw: z.infer<typeof rawSegmentSchema>): TranscriptionSegment {
  const words = raw.words?.map(normalizeWord)
  const speaker = raw.speaker ?? undefined
  const parsed = transcriptionSegmentSchema.safeParse({ startSeconds: raw.start, endSeconds: raw.end, text: raw.text, ...(speaker ? { speaker } : {}), ...(words ? { words } : {}) })
  if (!parsed.success) throw responseInvalid()
  return parsed.data
}

function lastEndSeconds(segments: readonly TranscriptionSegment[], words: readonly TranscriptionWord[]): number | null {
  if (segments.length) return segments[segments.length - 1].endSeconds
  if (words.length) return words[words.length - 1].endSeconds
  return null
}

/**
 * Normalize an OpenAI / OpenAI-compatible transcript. `json`, `verbose_json` and `diarized_json`
 * payloads are accepted; optional sections that the provider omitted are never invented.
 */
export function normalizeOpenAiTranscription(value: unknown): NormalizedTranscription {
  const parsed = openAiResponseSchema.safeParse(value)
  if (!parsed.success) throw responseInvalid()
  let segments: TranscriptionSegment[]
  let words: TranscriptionWord[] | undefined
  try {
    segments = parsed.data.segments?.map(normalizeSegment) ?? []
    words = parsed.data.words?.map(normalizeWord)
  } catch { throw responseInvalid() }
  const reportedSeconds = parsed.data.usage?.seconds ?? parsed.data.usage?.audio_seconds
  return normalizedTranscriptionSchema.parse({
    text: parsed.data.text,
    language: parsed.data.language ?? null,
    durationSeconds: parsed.data.duration ?? lastEndSeconds(segments, words ?? []),
    segments,
    ...(words ? { words } : {}),
    usage: { audioSeconds: reportedSeconds ?? null, requestCount: 1, source: reportedSeconds === undefined ? 'unavailable' : 'provider_reported' },
  })
}

/** Group timed words into utterances, starting a new one only where the provider marked a speaker change. */
function segmentsFromWords(words: readonly TranscriptionWord[]): TranscriptionSegment[] {
  const segments: TranscriptionSegment[] = []
  for (const word of words) {
    const previous = segments[segments.length - 1]
    if (previous && previous.speaker === word.speaker) {
      segments[segments.length - 1] = { ...previous, endSeconds: word.endSeconds, text: `${previous.text} ${word.word}`, words: [...(previous.words ?? []), word] }
      continue
    }
    segments.push({ startSeconds: word.startSeconds, endSeconds: word.endSeconds, text: word.word, words: [word], ...(word.speaker ? { speaker: word.speaker } : {}) })
  }
  return segments
}

/**
 * Normalize ElevenLabs' `SpeechToTextChunkResponseModel`. Spacing and audio-event entries are not
 * words, so they never become word timestamps, and speaker labels appear only when the provider
 * supplied them (diarization requested).
 */
export function normalizeElevenLabsTranscription(value: unknown): NormalizedTranscription {
  const parsed = elevenLabsResponseSchema.safeParse(value)
  if (!parsed.success) throw responseInvalid()
  const words: TranscriptionWord[] = []
  for (const raw of parsed.data.words ?? []) {
    if (raw.type === 'spacing' || raw.type === 'audio_event') continue
    if (raw.start === undefined || raw.end === undefined) continue
    if (raw.start === null || raw.end === null) throw responseInvalid()
    words.push(normalizeWord({ word: raw.text, start: raw.start, end: raw.end, speaker_id: raw.speaker_id }))
  }
  const segments = segmentsFromWords(words)
  return normalizedTranscriptionSchema.parse({
    text: parsed.data.text,
    language: parsed.data.language_code ?? null,
    durationSeconds: parsed.data.audio_duration_secs ?? lastEndSeconds(segments, words),
    segments,
    ...(words.length ? { words } : {}),
    usage: { audioSeconds: parsed.data.audio_duration_secs ?? null, requestCount: 1, source: parsed.data.audio_duration_secs === undefined || parsed.data.audio_duration_secs === null ? 'unavailable' : 'provider_reported' },
  })
}

/**
 * Read a response body under a hard byte ceiling. The declared `content-length` is checked first so a
 * misconfigured provider cannot make the process buffer an oversized payload, and the streamed total
 * is enforced too because that header is advisory.
 */
async function readBoundedBody(response: Response, maxBytes: number): Promise<Uint8Array> {
  const declared = Number(response.headers.get('content-length') ?? Number.NaN)
  if (Number.isFinite(declared) && declared > maxBytes) throw responseInvalid(response.status)
  if (!response.body) return new Uint8Array(await response.arrayBuffer())
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) throw responseInvalid(response.status)
      chunks.push(value)
    }
  } finally { reader.releaseLock() }
  return new Uint8Array(Buffer.concat(chunks, total))
}

/** Read a bounded JSON body, mapping every transport outcome onto a stable error code. */
async function postForm(prepared: PreparedTranscriptionRequest, provider: TranscriptionProvider, options: TranscriptionCallOptions): Promise<unknown> {
  try {
    await assertDestination(prepared.endpoint.toString(), provider.destinationPolicy ?? { allowlist: [] })
  } catch (error) {
    if (error instanceof DestinationError) throw new TranscriptionAdapterError('AI_DESTINATION_BLOCKED', false)
    throw new TranscriptionAdapterError('AI_PROVIDER_ERROR', false)
  }
  if (options.signal?.aborted) throw new TranscriptionAdapterError('AI_CANCELLED', false)
  const controller = new AbortController()
  let timedOut = false
  const abortFromCaller = () => controller.abort()
  options.signal?.addEventListener('abort', abortFromCaller, { once: true })
  const timeoutMs = Math.min(provider.requestTimeoutMs ?? 120_000, options.maxRequestMs ?? Number.POSITIVE_INFINITY)
  const timer = setTimeout(() => { timedOut = true; controller.abort() }, timeoutMs)
  timer.unref()
  const maxBytes = options.maxResponseBytes ?? provider.maxResponseBytes ?? 1_048_576
  const headers: Record<string, string> = { accept: 'application/json', ...prepared.headers }
  if (options.correlationId) headers['x-correlation-id'] = options.correlationId
  try {
    const response = await (options.fetchImpl ?? fetch)(prepared.endpoint, { method: 'POST', headers, body: prepared.form, redirect: 'error', signal: controller.signal })
    // A failure status is classified from the status alone: provider error bodies are never parsed or logged.
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      throw providerError(response.status)
    }
    const body = await readBoundedBody(response, maxBytes)
    try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)) } catch { throw responseInvalid(response.status) }
  } catch (error) {
    if (error instanceof TranscriptionAdapterError) throw error
    if (timedOut) throw new TranscriptionAdapterError('AI_TIMEOUT', true)
    if (options.signal?.aborted) throw new TranscriptionAdapterError('AI_CANCELLED', false)
    throw new TranscriptionAdapterError('AI_PROVIDER_ERROR', true)
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', abortFromCaller)
  }
}

export interface TranscriptionAdapter {
  transcribe(request: TranscriptionRequest, options?: TranscriptionCallOptions): Promise<NormalizedTranscription>
}

class HttpTranscriptionAdapter implements TranscriptionAdapter {
  constructor(private readonly provider: TranscriptionProvider) {}

  async transcribe(request: TranscriptionRequest, options: TranscriptionCallOptions = {}): Promise<NormalizedTranscription> {
    if (this.provider.protocol === 'elevenlabs_transcriptions') {
      const prepared = prepareElevenLabsTranscriptionRequest(this.provider, request)
      return normalizeElevenLabsTranscription(await postForm(prepared, this.provider, options))
    }
    const prepared = prepareOpenAiTranscriptionRequest(this.provider, request)
    return normalizeOpenAiTranscription(await postForm(prepared, this.provider, options))
  }
}

/** Deterministic in-process protocol for automated tests. It never contacts a provider. */
class MockTranscriptionAdapter implements TranscriptionAdapter {
  async transcribe(request: TranscriptionRequest): Promise<NormalizedTranscription> {
    const job = validateTranscriptionRequest(request)
    return {
      text: `[MOCK_TRANSCRIPTION_TEST_DATA:${job.filename}] Synthesized test data. No provider was contacted.`,
      language: job.language ?? null,
      durationSeconds: null,
      segments: [],
      usage: { audioSeconds: null, requestCount: 1, source: 'unavailable' },
    }
  }
}

/** Create the adapter for a configured provider. Unsupported protocols fail before any I/O. */
export function createTranscriptionAdapter(provider: TranscriptionProvider): TranscriptionAdapter {
  if (!isTranscriptionProtocol(provider.protocol)) throw new TranscriptionAdapterError('AI_CAPABILITY_UNSUPPORTED', false)
  if (provider.protocol === 'mock_transcriptions') return new MockTranscriptionAdapter()
  if (!provider.apiKey || !provider.modelId) throw new TranscriptionAdapterError('AI_CREDENTIAL_INVALID', false)
  return new HttpTranscriptionAdapter(provider)
}
