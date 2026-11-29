import { createHash } from 'node:crypto'
import {
  TRANSCRIPT_MANIFEST_VERSION, canonicalTranscriptManifest, transcriptManifestV1Schema,
  type TranscriptExportFormat, type TranscriptManifestV1,
} from '../../shared/transcription.js'

export { TRANSCRIPT_MANIFEST_VERSION, canonicalTranscriptManifest }

/**
 * Deterministic export of one selected transcript revision.
 *
 * Everything here is pure: no storage, no database, no clock and no network. The same revision
 * always produces byte-identical SRT, WebVTT, plain-text and JSON output, so a downloaded artifact
 * can be reproduced and compared.
 *
 * Rules the renderers rely on:
 * - All timeline values are integer microseconds, matching `shared/transcription.ts`.
 * - Timestamps are clamped into `[0, 359_999_999_000]`, so no format receives a negative value or an
 *   hour field wider than two digits. Clamping is the only timeline rewrite: nothing is shifted or
 *   scaled, and a segment that cannot form a positive-duration cue is dropped rather than given an
 *   invented duration.
 * - Text is preserved as Unicode. It is never transliterated, case-folded, Unicode-normalized or
 *   truncated, so Myanmar text keeps its code points and combining marks. Only control characters
 *   that would corrupt a subtitle file are removed.
 * - Cues are emitted in transcript order (start, end, input position), re-sorted when the input
 *   arrives unordered. SRT numbering follows that order and starts at 1.
 *
 * Overlap selection and transcript manifest assembly are not duplicated here; both live in
 * `shared/transcription.ts` so the API, the studio and exports apply one rule.
 */

/** The JSON export envelope version. Bumping it is the only way the JSON field set may change. */
export const TRANSCRIPT_EXPORT_JSON_VERSION = 1
/** Widest timestamp any exporter emits: 99:59:59,999. */
export const TRANSCRIPT_EXPORT_MAX_MS = 359_999_999
export const TRANSCRIPT_EXPORT_MAX_US = TRANSCRIPT_EXPORT_MAX_MS * 1000

export type { TranscriptExportFormat }

export type TranscriptExportErrorCode =
  | 'TRANSCRIPT_TIMESTAMP_INVALID'
  | 'TRANSCRIPT_REVISION_REQUIRED'
  | 'TRANSCRIPT_REVISION_INVALID'
  | 'TRANSCRIPT_REVISION_NOT_FOUND'
  | 'TRANSCRIPT_REVISION_AMBIGUOUS'
  | 'TRANSCRIPT_FORMAT_INVALID'
  | 'TRANSCRIPT_WINDOW_INVALID'
  | 'TRANSCRIPT_MANIFEST_INVALID'

export class TranscriptExportError extends Error {
  constructor(public readonly code: TranscriptExportErrorCode) {
    super(code)
    this.name = 'TranscriptExportError'
  }
}

/**
 * Input a renderer accepts. It is the shared `ExportSegment` cue shape, with `speakerLabel`
 * optional so a caller can pass a bare timing triple, and a stored `TranscriptSegment` satisfies it
 * unchanged. No field outside this shape reaches an export.
 */
export interface TranscriptExportInput {
  readonly startUs: number
  readonly endUs: number
  readonly text: string
  /** Stored segment identity and provenance, carried into the JSON export only. */
  readonly id?: string | null
  readonly speakerLabel?: string | null
  readonly speaker?: string | null
  readonly provenance?: string | null
  readonly confidence?: number | null
  readonly words?: readonly { readonly startUs: number; readonly endUs: number; readonly text: string }[]
}

export interface TranscriptCueWord {
  readonly startUs: number
  readonly endUs: number
  readonly text: string
}

/** A segment ready for rendering: clamped, ordered, sanitized and assigned output numbering. */
export interface TranscriptCue {
  /** 1-based cue number in output order; the SRT index. */
  readonly index: number
  readonly startUs: number
  readonly endUs: number
  /** Display timestamps, floored to whole milliseconds and widened to a minimum of 1 ms. */
  readonly startMs: number
  readonly endMs: number
  /** Sanitized text; lines are separated by `\n` and contain no blank line. */
  readonly text: string
  readonly lines: readonly string[]
  readonly id: string | null
  /** Speaker label as stored; the JSON export emits it as `speaker`. */
  readonly speaker: string | null
  /** Stored provenance and confidence; renderers outside JSON never emit them. */
  readonly provenance: string | null
  readonly confidence: number | null
  readonly words: readonly TranscriptCueWord[]
}

const C0_CONTROLS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g
const TRAILING_SPACE = /[ \t]+$/gm
const VTT_UNSAFE = /[&<>]/g

function clampUsOrNull(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  const rounded = Math.round(value)
  if (!Number.isSafeInteger(rounded)) return null
  if (rounded <= 0) return 0
  return Math.min(rounded, TRANSCRIPT_EXPORT_MAX_US)
}

/** Clamps an arbitrary microsecond value into the exportable range. Throws instead of guessing. */
export function clampTranscriptTimestamp(value: number): number {
  const clamped = clampUsOrNull(value)
  if (clamped === null) throw new TranscriptExportError('TRANSCRIPT_TIMESTAMP_INVALID')
  return clamped
}

function optionalNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function optionalString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null
}

function clockText(ms: number, separator: ',' | '.'): string {
  const safe = Math.min(Math.max(Math.floor(ms), 0), TRANSCRIPT_EXPORT_MAX_MS)
  const hours = String(Math.floor(safe / 3_600_000)).padStart(2, '0')
  const minutes = String(Math.floor((safe % 3_600_000) / 60_000)).padStart(2, '0')
  const seconds = String(Math.floor((safe % 60_000) / 1000)).padStart(2, '0')
  const milliseconds = String(safe % 1000).padStart(3, '0')
  return `${hours}:${minutes}:${seconds}${separator}${milliseconds}`
}

/**
 * `HH:MM:SS,mmm` for SRT. Negative values clamp to zero and absurd values clamp to `99:59:59,999`;
 * a non-finite value is a caller bug and throws rather than rendering an invented time.
 */
export function formatSrtTimestamp(us: number): string {
  return clockText(Math.floor(clampTranscriptTimestamp(us) / 1000), ',')
}

/** `HH:MM:SS.mmm` for WebVTT, with the same clamping as {@link formatSrtTimestamp}. */
export function formatVttTimestamp(us: number): string {
  return clockText(Math.floor(clampTranscriptTimestamp(us) / 1000), '.')
}

/**
 * Splits transcript text into renderable lines. Control characters and a byte-order mark are
 * removed, carriage returns are normalized and empty lines are dropped, because a blank line inside
 * a cue ends an SRT cue and a WebVTT block. No other character is touched, so Unicode, including
 * Myanmar script and combining marks, survives unchanged.
 */
export function sanitizeTranscriptText(raw: string): string[] {
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(C0_CONTROLS, '')
    .replace(/\uFEFF/g, '')
    .replace(/\t/g, ' ')
    .split('\n')
    .map((line) => line.replace(TRAILING_SPACE, ''))
    .filter((line) => line.trim().length > 0)
}

function normalizeWords(words: TranscriptExportInput['words']): TranscriptCueWord[] {
  if (!Array.isArray(words)) return []
  const output: TranscriptCueWord[] = []
  for (const word of words) {
    if (!word || typeof word !== 'object' || typeof word.text !== 'string') continue
    const startUs = clampUsOrNull(word.startUs)
    const endUs = clampUsOrNull(word.endUs)
    if (startUs === null || endUs === null || endUs <= startUs) continue
    const text = sanitizeTranscriptText(word.text).join(' ')
    if (!text) continue
    output.push({ startUs, endUs, text })
  }
  return output
}

/**
 * Converts segments into renderable cues: clamps timestamps, drops segments that cannot be exported
 * (invalid timing, zero or negative duration, empty text), sanitizes text and sorts into transcript
 * order. Duplicate-looking segments are never merged here; deduplication is the merge step's job and
 * an export runs no similarity heuristics.
 */
export function prepareTranscriptCues(segments: readonly TranscriptExportInput[]): TranscriptCue[] {
  const ordered: Array<{ cue: TranscriptCue; order: number }> = []
  segments.forEach((segment, order) => {
    if (!segment || typeof segment !== 'object' || typeof segment.text !== 'string') return
    const startUs = clampUsOrNull(segment.startUs)
    const endUs = clampUsOrNull(segment.endUs)
    if (startUs === null || endUs === null || endUs <= startUs) return
    const lines = sanitizeTranscriptText(segment.text)
    if (!lines.length) return
    const startMs = Math.min(Math.floor(startUs / 1000), TRANSCRIPT_EXPORT_MAX_MS - 1)
    const endMs = Math.min(Math.floor(endUs / 1000), TRANSCRIPT_EXPORT_MAX_MS)
    ordered.push({
      order,
      cue: {
        index: 0,
        startUs,
        endUs,
        startMs,
        // SRT and WebVTT both need a positive cue duration. A sub-millisecond cue keeps its flushed
        // milliseconds and gains exactly one displayed millisecond instead of vanishing.
        endMs: Math.max(endMs, startMs + 1),
        text: lines.join('\n'),
        lines,
        id: optionalString(segment.id),
        speaker: optionalString(segment.speaker ?? segment.speakerLabel),
        provenance: optionalString(segment.provenance),
        confidence: optionalNumber(segment.confidence),
        words: normalizeWords(segment.words),
      },
    })
  })
  ordered.sort((a, b) => a.cue.startUs - b.cue.startUs || a.cue.endUs - b.cue.endUs || a.order - b.order)
  return ordered.map((item, position) => ({ ...item.cue, index: position + 1 }))
}

/**
 * Reads the integer revision of a stored version. The shared DTO names it `version`; `revision` is
 * accepted because an editor draft may already carry that name.
 */
export function transcriptRevision(version: { readonly version?: number; readonly revision?: number }): number {
  const value = version?.version ?? version?.revision
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new TranscriptExportError('TRANSCRIPT_REVISION_INVALID')
  return value
}

/** Selects exactly one stored revision. Ambiguity is an error: an export never picks silently. */
export function selectTranscriptVersion<T extends TranscriptExportRevision>(versions: readonly T[], revision: number): T {
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) throw new TranscriptExportError('TRANSCRIPT_REVISION_INVALID')
  const matches = versions.filter((version) => transcriptRevision(version) === revision)
  if (!matches.length) throw new TranscriptExportError('TRANSCRIPT_REVISION_NOT_FOUND')
  if (matches.length > 1) throw new TranscriptExportError('TRANSCRIPT_REVISION_AMBIGUOUS')
  return matches[0]
}

/** A stored version plus the segments fetched for it; the export never mixes two revisions. */
export interface TranscriptExportRevision {
  /** Stored revision number; `revision` is accepted when a caller already uses that name. */
  readonly version?: number
  readonly revision?: number
  readonly language?: string | null
  readonly segments: readonly TranscriptExportInput[]
}

/** Resolves the single revision an export uses, requiring an explicit revision for a history. */
export function resolveTranscriptVersion<T extends TranscriptExportRevision>(
  source: T | readonly T[],
  revision?: number,
): T {
  if (Array.isArray(source)) {
    if (revision === undefined) throw new TranscriptExportError('TRANSCRIPT_REVISION_REQUIRED')
    const matches = (source as readonly T[]).filter((candidate) => transcriptRevision(candidate) === revision)
    if (!matches.length) throw new TranscriptExportError('TRANSCRIPT_REVISION_NOT_FOUND')
    if (matches.length > 1) throw new TranscriptExportError('TRANSCRIPT_REVISION_AMBIGUOUS')
    return matches[0]
  }
  if (revision !== undefined && transcriptRevision(source as T) !== revision) throw new TranscriptExportError('TRANSCRIPT_REVISION_NOT_FOUND')
  return source as T
}

/** Escapes cue payload text for WebVTT: `&`, `<` and `>` become entities. */
export function escapeVttText(text: string): string {
  return text.replace(VTT_UNSAFE, (character) => (character === '&' ? '&amp;' : character === '<' ? '&lt;' : '&gt;'))
}

/** Renders SRT: sequential numbering from 1, comma decimal separator, blank line between cues. */
export function renderSrt(cues: readonly TranscriptCue[]): string {
  const blocks = cues.map((cue) => `${cue.index}\n${clockText(cue.startMs, ',')} --> ${clockText(cue.endMs, ',')}\n${cue.lines.join('\n')}`)
  return blocks.length ? `${blocks.join('\n\n')}\n` : ''
}

/** Renders WebVTT: `WEBVTT` header, optional language metadata, dot decimal separator. */
export function renderVtt(cues: readonly TranscriptCue[], options: { readonly language?: string | null } = {}): string {
  const header = ['WEBVTT', 'Kind: captions']
  const language = optionalString(options.language)
  if (language) header.push(`Language: ${language}`)
  const blocks = cues.map((cue) => `${clockText(cue.startMs, '.')} --> ${clockText(cue.endMs, '.')}\n${cue.lines.map(escapeVttText).join('\n')}`)
  const body = blocks.length ? `${blocks.join('\n\n')}\n` : ''
  return `${header.join('\n')}\n\n${body}`
}

/** Renders plain text: one cue per line, in transcript order, no timestamps or numbering. */
export function renderPlainText(cues: readonly TranscriptCue[]): string {
  const lines = cues.flatMap((cue) => cue.lines)
  return lines.length ? `${lines.join('\n')}\n` : ''
}

/** Versioned JSON document. Field order is fixed, so repeated exports stay byte-identical. */
export interface TranscriptJsonDocument {
  readonly format: 'capdub-transcript'
  readonly exportVersion: typeof TRANSCRIPT_EXPORT_JSON_VERSION
  readonly revision: number
  readonly language: string | null
  readonly segmentCount: number
  readonly segments: readonly TranscriptJsonSegment[]
}

/** Flat JSON cue: no storage keys, URLs or credentials, and no nested words beyond text+timing. */
export interface TranscriptJsonSegment {
  readonly index: number
  readonly id: string | null
  readonly startUs: number
  readonly endUs: number
  readonly text: string
  readonly words: readonly TranscriptCueWord[]
  readonly speaker: string | null
  readonly provenance: string | null
  readonly confidence: number | null
}

export function buildTranscriptJsonDocument(
  cues: readonly TranscriptCue[],
  options: { readonly revision: number; readonly language?: string | null },
): TranscriptJsonDocument {
  return {
    format: 'capdub-transcript',
    exportVersion: TRANSCRIPT_EXPORT_JSON_VERSION,
    revision: options.revision,
    language: optionalString(options.language),
    segmentCount: cues.length,
    segments: cues.map((cue) => ({
      index: cue.index,
      id: cue.id,
      startUs: cue.startUs,
      endUs: cue.endUs,
      text: cue.text,
      words: cue.words.map((word) => ({ ...word })),
      speaker: cue.speaker,
      provenance: cue.provenance,
      confidence: cue.confidence,
    })),
  }
}

export interface TranscriptExportOptions {
  readonly format: TranscriptExportFormat
  /** Required when a revision history is supplied; a single revision must match it when given. */
  readonly revision?: number
  /** Overrides the revision's language metadata (WebVTT header and JSON field). */
  readonly language?: string | null
}

export const TRANSCRIPT_EXPORT_MIME_TYPES: Readonly<Record<TranscriptExportFormat, string>> = Object.freeze({
  srt: 'application/x-subrip',
  vtt: 'text/vtt; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  json: 'application/json; charset=utf-8',
})

export const TRANSCRIPT_EXPORT_EXTENSIONS: Readonly<Record<TranscriptExportFormat, string>> = Object.freeze({
  srt: 'srt',
  vtt: 'vtt',
  txt: 'txt',
  json: 'json',
})

/**
 * Exports exactly one transcript revision in the requested format. Pass `revision` with a history to
 * select it explicitly; the newest or highest revision is never guessed.
 */
export function exportTranscript(
  source: TranscriptExportRevision | readonly TranscriptExportRevision[],
  options: TranscriptExportOptions,
): string {
  const revision = resolveTranscriptVersion(source, options.revision)
  const cues = prepareTranscriptCues(revision.segments ?? [])
  const language = options.language !== undefined ? options.language : revision.language ?? null
  switch (options.format) {
    case 'srt': return renderSrt(cues)
    case 'vtt': return renderVtt(cues, { language })
    case 'txt': return renderPlainText(cues)
    case 'json': return `${JSON.stringify(buildTranscriptJsonDocument(cues, { revision: transcriptRevision(revision), language }), null, 2)}\n`
    default: throw new TranscriptExportError('TRANSCRIPT_FORMAT_INVALID')
  }
}


/**
 * One segment a transcript manifest describes. Storage-only fields are accepted and ignored, so a
 * stored segment passes straight through; `ordinal` is assigned by assembly order.
 */
export interface TranscriptManifestSegmentInput {
  readonly id?: string | null
  readonly startUs: number
  readonly endUs: number
  readonly text: string
  readonly speakerLabel?: string | null
  readonly speaker?: string | null
  readonly words?: readonly TranscriptCueWord[]
  readonly uncertainBoundary?: boolean
  readonly provenance?: string | null
  readonly revision?: number
}

export interface TranscriptManifestInput {
  readonly runId: string
  readonly sourceAssetId: string
  readonly versionId: string
  readonly transcriptVersion: number
  readonly language: string | null
  readonly durationUs: number
  readonly generatedAt: string
  readonly provenance?: 'provider' | 'derived' | 'manual'
  readonly chunkCount?: number
  readonly segments: readonly TranscriptManifestSegmentInput[]
}

/**
 * Orders segments deterministically (start, end, id) and reports the counts the schema requires.
 * A manifest that cannot be satisfied — overlapping segments, a segment past the source duration, an
 * unknown provenance, a non-integer revision — throws rather than being written with an invented fix.
 */
export function assembleTranscriptManifest(input: TranscriptManifestInput): TranscriptManifestV1 {
  const coverageUs = input.segments.reduce((furthest, segment) => Math.max(furthest, segment.endUs), 0)
  if (coverageUs > input.durationUs) throw new TranscriptExportError('TRANSCRIPT_MANIFEST_INVALID')
  const segments = [...input.segments]
    .sort((left, right) => left.startUs - right.startUs || left.endUs - right.endUs || (left.id ?? '').localeCompare(right.id ?? ''))
    .map((segment, ordinal) => ({
      id: segment.id ?? null,
      ordinal,
      startUs: segment.startUs,
      endUs: segment.endUs,
      text: segment.text,
      confidence: null,
      speakerLabel: segment.speakerLabel ?? segment.speaker ?? null,
      words: (segment.words ?? []).map((word) => ({ startUs: word.startUs, endUs: word.endUs, text: word.text })),
      uncertainBoundary: segment.uncertainBoundary === true,
      provenance: segment.provenance ?? input.provenance ?? 'provider',
      revision: segment.revision ?? 1,
    }))
  const parsed = transcriptManifestV1Schema.safeParse({
    version: TRANSCRIPT_MANIFEST_VERSION, kind: 'transcript', runId: input.runId, sourceAssetId: input.sourceAssetId,
    versionId: input.versionId, transcriptVersion: input.transcriptVersion, language: input.language,
    durationUs: coverageUs > 0 ? coverageUs : input.durationUs, generatedAt: input.generatedAt, provenance: input.provenance ?? 'provider',
    counts: {
      segments: segments.length,
      words: segments.reduce((total, segment) => total + segment.words.length, 0),
      // The caller's own chunk count is authoritative; absent, the distinct chunk ids in the
      // segments are counted instead of assuming one chunk.
      chunks: input.chunkCount ?? new Set((input.segments as readonly { chunkId?: string | null }[]).map((segment) => segment.chunkId).filter(Boolean)).size,
    },
    segments,
  })
  if (!parsed.success) throw new TranscriptExportError('TRANSCRIPT_MANIFEST_INVALID')
  return parsed.data
}

/** Stable sha256 over the ordered, sanitized segments of one revision. */
export function transcriptSegmentsChecksum(segments: readonly TranscriptManifestSegmentInput[]): string {
  const ordered = [...segments]
    .map((segment) => ({
      id: segment.id ?? null, startUs: segment.startUs, endUs: segment.endUs,
      text: sanitizeTranscriptText(segment.text).join('\n'),
      speaker: segment.speakerLabel ?? segment.speaker ?? null,
      provenance: segment.provenance ?? 'provider',
    }))
    .sort((left, right) => left.startUs - right.startUs || left.endUs - right.endUs || (left.id ?? '').localeCompare(right.id ?? ''))
  return createHash('sha256').update(JSON.stringify(ordered)).digest('hex')
}

/**
 * Half-open overlap selection: a segment is returned when it intersects `[startUs, endUs)`.
 * Touching boundaries do not overlap, and `minOverlapUs` requires that many microseconds of shared
 * time, so a caller can ask for "more than a shared instant".
 */
export function selectOverlappingSegments<T extends { startUs: number; endUs: number }>(
  segments: readonly T[],
  query: { startUs: number; endUs: number },
  options: { minOverlapUs?: number } = {},
): T[] {
  const { startUs, endUs } = query
  const minOverlapUs = options.minOverlapUs ?? 1
  if (!Number.isSafeInteger(startUs) || !Number.isSafeInteger(endUs) || startUs < 0 || endUs < 0) throw new TranscriptExportError('TRANSCRIPT_WINDOW_INVALID')
  if (!Number.isSafeInteger(minOverlapUs) || minOverlapUs < 0) throw new TranscriptExportError('TRANSCRIPT_WINDOW_INVALID')
  if (endUs < startUs) throw new TranscriptExportError('TRANSCRIPT_WINDOW_INVALID')
  if (minOverlapUs === 0) return segments.filter((segment) => segment.startUs <= endUs && segment.endUs >= startUs)
  return segments.filter((segment) => Math.min(endUs, segment.endUs) - Math.max(startUs, segment.startUs) >= minOverlapUs)
}
export const selectOverlap = selectOverlappingSegments
