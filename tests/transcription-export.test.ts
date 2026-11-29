import { describe, expect, it } from 'vitest'
import {
  TRANSCRIPT_EXPORT_JSON_VERSION, TRANSCRIPT_EXPORT_MAX_MS, TRANSCRIPT_EXPORT_MAX_US, TRANSCRIPT_MANIFEST_VERSION,
  TranscriptExportError,
  assembleTranscriptManifest, buildTranscriptJsonDocument, canonicalTranscriptManifest, escapeVttText,
  exportTranscript, formatSrtTimestamp, formatVttTimestamp, prepareTranscriptCues, renderPlainText,
  renderSrt, renderVtt, resolveTranscriptVersion, selectOverlappingSegments, selectTranscriptVersion,
  transcriptRevision, transcriptSegmentsChecksum, type TranscriptExportSegment, type TranscriptExportVersion,
} from '../server/transcription/export.js'

const segment = (startUs: number, endUs: number, text: string, extra: Partial<TranscriptExportSegment> = {}): TranscriptExportSegment => ({ startUs, endUs, text, ...extra })
const version = (revision: number, segments: readonly TranscriptExportSegment[], language: string | null = 'my'): TranscriptExportVersion => ({ revision, segments, language })

const MYANMAR = 'မင်္ဂလာပါ ကမ္ဘာလောက'
const COMBINING = 'e\u0301'

describe('transcript timestamp formatting', () => {
  it('renders SRT timestamps with a comma and VTT timestamps with a dot', () => {
    expect(formatSrtTimestamp(0)).toBe('00:00:00,000')
    expect(formatVttTimestamp(0)).toBe('00:00:00.000')
    expect(formatSrtTimestamp(1_500_000)).toBe('00:00:01,500')
    expect(formatVttTimestamp(1_500_000)).toBe('00:00:01.500')
    expect(formatSrtTimestamp(3_661_001_000)).toBe('01:01:01,001')
    expect(formatVttTimestamp(3_661_001_000)).toBe('01:01:01.001')
  })

  it('never emits a negative or over-wide timestamp', () => {
    expect(formatSrtTimestamp(-5_000_000)).toBe('00:00:00,000')
    expect(formatVttTimestamp(-1)).toBe('00:00:00.000')
    expect(formatSrtTimestamp(TRANSCRIPT_EXPORT_MAX_US)).toBe('99:59:59,999')
    expect(formatVttTimestamp(TRANSCRIPT_EXPORT_MAX_US * 40)).toBe('99:59:59.999')
  })

  it('rejects a non-finite timestamp instead of inventing a time', () => {
    expect(() => formatSrtTimestamp(Number.NaN)).toThrowError('TRANSCRIPT_TIMESTAMP_INVALID')
    expect(() => formatSrtTimestamp(Number.POSITIVE_INFINITY)).toThrowError(TranscriptExportError)
    expect(() => formatVttTimestamp(Number.NEGATIVE_INFINITY)).toThrowError('TRANSCRIPT_TIMESTAMP_INVALID')
  })
})

describe('transcript cue preparation', () => {
  it('orders unordered segments, numbers them from one and drops unusable timing', () => {
    const cues = prepareTranscriptCues([
      segment(4_000_000, 5_000_000, 'third'),
      segment(1_000_000, 2_000_000, 'first'),
      segment(2_000_000, 4_000_000, 'second'),
      segment(3_000_000, 3_000_000, 'zero length'),
      segment(6_000_000, 5_000_000, 'reversed'),
      segment(1_000_000, 2_000_000, '   '),
    ])
    expect(cues.map((cue) => cue.text)).toEqual(['first', 'second', 'third'])
    expect(cues.map((cue) => cue.index)).toEqual([1, 2, 3])
  })

  it('orders same-start cues by end time and then by original position', () => {
    const cues = prepareTranscriptCues([
      segment(1_000_000, 3_000_000, 'later end'),
      segment(1_000_000, 2_000_000, 'earlier end'),
      segment(1_000_000, 2_000_000, 'same timing'),
    ])
    expect(cues.map((cue) => cue.text)).toEqual(['earlier end', 'same timing', 'later end'])
  })

  it('clamps out-of-range timestamps without shifting other cues', () => {
    const cues = prepareTranscriptCues([
      segment(-2_000_000, 1_000_000, 'negative start'),
      segment(2_000_000, TRANSCRIPT_EXPORT_MAX_US + 60_000_000, 'past the maximum'),
    ])
    expect(cues[0]).toMatchObject({ startUs: 0, endUs: 1_000_000, startMs: 0, endMs: 1000 })
    expect(cues[1]?.startUs).toBe(2_000_000)
    expect(formatSrtTimestamp(cues[1]?.endUs ?? 0)).toBe('99:59:59,999')
  })

  it('keeps a sub-millisecond cue instead of collapsing it to zero duration', () => {
    const cues = prepareTranscriptCues([segment(1_000_000, 1_000_400, 'short')])
    expect(cues[0]).toMatchObject({ startMs: 1000, endMs: 1001 })
  })

  it('preserves Myanmar text and decomposed combining marks unchanged', () => {
    const cues = prepareTranscriptCues([segment(0, 1_000_000, `${MYANMAR}\n${COMBINING}`)])
    expect(cues[0]?.text).toBe(`${MYANMAR}\n${COMBINING}`)
    expect(cues[0]?.lines).toEqual([MYANMAR, COMBINING])
    expect(exportTranscript(version(1, [segment(0, 1_000_000, MYANMAR)]), { format: 'srt' })).toContain(MYANMAR)
    expect(exportTranscript(version(1, [segment(0, 1_000_000, MYANMAR)]), { format: 'vtt' })).toContain(MYANMAR)
    expect(exportTranscript(version(1, [segment(0, 1_000_000, COMBINING)]), { format: 'txt' })).toBe(`${COMBINING}\n`)
  })

  it('strips control characters and blank lines that would break cue framing', () => {
    const cues = prepareTranscriptCues([segment(0, 1_000_000, 'line one\u0000\r\n\r\nline two   ')])
    expect(cues[0]?.lines).toEqual(['line one', 'line two'])
    expect(cues[0]?.text).not.toContain('\u0000')
    const srt = renderSrt(cues)
    expect(srt.split('\n\n')).toHaveLength(1)
  })

  it('retains optional provenance fields for the JSON export only', () => {
    const cues = prepareTranscriptCues([segment(0, 1_000_000, 'hello', {
      id: 'seg-1', speaker: 'SPEAKER_00', provenance: 'provider', confidence: 0.9,
      words: [{ startUs: 0, endUs: 500_000, text: 'hello' }, { startUs: 500_000, endUs: 500_000, text: 'invalid' }],
    })])
    expect(cues[0]).toMatchObject({ id: 'seg-1', speaker: 'SPEAKER_00', provenance: 'provider', confidence: 0.9 })
    expect(cues[0]?.words).toEqual([{ startUs: 0, endUs: 500_000, text: 'hello' }])
    expect(renderSrt(cues)).toBe('1\n00:00:00,000 --> 00:00:01,000\nhello\n')
  })
})

describe('SRT export', () => {
  const cues = prepareTranscriptCues([
    segment(0, 1_500_000, 'First line'),
    segment(1_500_000, 3_000_000, 'Second line\nwrapped'),
  ])

  it('numbers cues sequentially from one and separates them with a blank line', () => {
    const srt = renderSrt(cues)
    expect(srt).toBe('1\n00:00:00,000 --> 00:00:01,500\nFirst line\n\n2\n00:00:01,500 --> 00:00:03,000\nSecond line\nwrapped\n')
    expect(srt.endsWith('\n')).toBe(true)
    expect(srt.endsWith('\n\n')).toBe(false)
  })

  it('produces cues that parse back to their own timings', () => {
    const blocks = renderSrt(cues).trimEnd().split('\n\n')
    expect(blocks.map((block) => block.split('\n')[0])).toEqual(['1', '2'])
    for (const block of blocks) {
      const [, timing] = block.split('\n')
      const match = /^(\d{2}):(\d{2}):(\d{2}),(\d{3}) --> (\d{2}):(\d{2}):(\d{2}),(\d{3})$/.exec(timing ?? '')
      expect(match).not.toBeNull()
      const toMs = (h: string, m: string, s: string, ms: string) => Number(h) * 3_600_000 + Number(m) * 60_000 + Number(s) * 1000 + Number(ms)
      expect(toMs(...(match!.slice(5, 9) as [string, string, string, string]))).toBeGreaterThan(toMs(...(match!.slice(1, 5) as [string, string, string, string])))
    }
  })

  it('renders an empty transcript as an empty document', () => {
    expect(renderSrt(prepareTranscriptCues([]))).toBe('')
    expect(renderPlainText(prepareTranscriptCues([]))).toBe('')
  })
})

describe('WebVTT export', () => {
  it('starts with the WEBVTT header and uses dot-separated timestamps', () => {
    const vtt = renderVtt(prepareTranscriptCues([segment(0, 1_000_000, 'Hello')]), { language: 'my' })
    expect(vtt.startsWith('WEBVTT\n')).toBe(true)
    expect(vtt).toContain('Kind: captions')
    expect(vtt).toContain('Language: my')
    expect(vtt).toContain('00:00:00.000 --> 00:00:01.000')
    expect(vtt).toMatch(/\n\n00:00:00\.000 --> 00:00:01\.000\nHello\n$/)
    expect(vtt.slice(vtt.indexOf('\n\n') + 2)).not.toContain(',')
  })

  it('escapes &, < and > without touching Myanmar or combining marks', () => {
    expect(escapeVttText('a & b < c > d')).toBe('a &amp; b &lt; c &gt; d')
    expect(escapeVttText(MYANMAR)).toBe(MYANMAR)
    expect(escapeVttText(COMBINING)).toBe(COMBINING)
    const vtt = renderVtt(prepareTranscriptCues([segment(0, 1_000_000, `${MYANMAR} <b> & done`)]))
    expect(vtt).toContain(`${MYANMAR} &lt;b&gt; &amp; done`)
    expect(renderSrt(prepareTranscriptCues([segment(0, 1_000_000, 'a < b & c')]))).toContain('a < b & c')
  })

  it('keeps an empty transcript a valid header-only document', () => {
    const vtt = renderVtt(prepareTranscriptCues([]))
    expect(vtt.startsWith('WEBVTT\n')).toBe(true)
    expect(vtt.trimEnd().split('\n\n')).toHaveLength(1)
  })
})

describe('plain text export', () => {
  it('emits cue text without numbers or timings', () => {
    const text = renderPlainText(prepareTranscriptCues([
      segment(0, 1_000_000, 'First'),
      segment(1_000_000, 2_000_000, 'Second\nwrapped'),
    ]))
    expect(text).toBe('First\nSecond\nwrapped\n')
    expect(text).not.toMatch(/\d{2}:\d{2}:\d{2}/)
  })
})

describe('versioned JSON export', () => {
  it('carries the export version, selected revision and stable field order', () => {
    const document = buildTranscriptJsonDocument(prepareTranscriptCues([segment(0, 1_000_000, 'Hello', { id: 'seg-1' })]), { revision: 3, language: 'en' })
    expect(document).toMatchObject({ format: 'capdub-transcript', exportVersion: TRANSCRIPT_EXPORT_JSON_VERSION, revision: 3, language: 'en', segmentCount: 1 })
    expect(Object.keys(document)).toEqual(['format', 'exportVersion', 'revision', 'language', 'segmentCount', 'segments'])
    expect(Object.keys(document.segments[0] ?? {})).toEqual(['index', 'id', 'startUs', 'endUs', 'text', 'words', 'speaker', 'provenance', 'confidence'])
    expect(document.segments[0]).toMatchObject({ index: 1, startUs: 0, endUs: 1_000_000, text: 'Hello', words: [], speaker: null })
  })

  it('serializes to a parseable document with the declared version', () => {
    const parsed = JSON.parse(exportTranscript(version(2, [segment(0, 1_000_000, MYANMAR)]), { format: 'json' })) as Record<string, unknown>
    expect(parsed.exportVersion).toBe(1)
    expect(parsed.revision).toBe(2)
    expect(parsed.segmentCount).toBe(1)
    expect((parsed.segments as Array<{ text: string }>)[0]?.text).toBe(MYANMAR)
  })
})

describe('selected revision export', () => {
  const history: TranscriptExportVersion[] = [
    version(1, [segment(0, 1_000_000, 'original draft')]),
    version(2, [segment(0, 1_000_000, 'corrected text')]),
    version(3, [segment(0, 1_000_000, 'latest text')]),
  ]

  it('exports exactly the requested revision in every format', () => {
    expect(exportTranscript(history, { format: 'srt', revision: 2 })).toContain('corrected text')
    expect(exportTranscript(history, { format: 'srt', revision: 2 })).not.toContain('latest text')
    expect(exportTranscript(history, { format: 'txt', revision: 1 })).toBe('original draft\n')
    expect(JSON.parse(exportTranscript(history, { format: 'json', revision: 3 })).revision).toBe(3)
  })

  it('requires an explicit revision when a history is supplied', () => {
    expect(() => exportTranscript(history, { format: 'srt' })).toThrowError('TRANSCRIPT_REVISION_REQUIRED')
    expect(() => selectTranscriptVersion(history, 9)).toThrowError('TRANSCRIPT_REVISION_NOT_FOUND')
    expect(() => selectTranscriptVersion([version(1, []), version(1, [])], 1)).toThrowError('TRANSCRIPT_REVISION_AMBIGUOUS')
    expect(() => selectTranscriptVersion(history, -1)).toThrowError('TRANSCRIPT_REVISION_INVALID')
  })

  it('accepts a single stored version and rejects a mismatched revision request', () => {
    expect(exportTranscript(version(4, [segment(0, 1_000_000, 'only')]), { format: 'txt', revision: 4 })).toBe('only\n')
    expect(() => resolveTranscriptVersion(version(4, [segment(0, 1_000_000, 'only')]), 3)).toThrowError('TRANSCRIPT_REVISION_NOT_FOUND')
    expect(transcriptRevision({ version: 7, segments: [] })).toBe(7)
    expect(() => transcriptRevision({ segments: [] })).toThrowError('TRANSCRIPT_REVISION_INVALID')
  })

  it('never mixes segments from two revisions', () => {
    const mixed = exportTranscript(history, { format: 'json', revision: 2 })
    expect(JSON.parse(mixed).segments).toHaveLength(1)
    expect(mixed).not.toContain('original draft')
  })
})

describe('overlap selection', () => {
  const segments = [
    segment(10_000_000, 20_000_000, 'leading'),
    segment(20_000_000, 30_000_000, 'inside'),
    segment(30_000_000, 40_000_000, 'trailing'),
    segment(40_000_000, 50_000_000, 'outside'),
    segment(45_000_000, 45_000_000, 'zero length'),
  ]

  it('returns whole segments that overlap the half-open window in transcript order', () => {
    expect(selectOverlappingSegments(segments, { startUs: 15_000_000, endUs: 35_000_000 }).map((item) => item.text))
      .toEqual(['leading', 'inside', 'trailing'])
  })

  it('treats touching boundaries as non-overlapping unless zero tolerance is requested', () => {
    expect(selectOverlappingSegments(segments, { startUs: 20_000_000, endUs: 30_000_000 }).map((item) => item.text)).toEqual(['inside'])
    expect(selectOverlappingSegments(segments, { startUs: 20_000_000, endUs: 20_000_000 }).map((item) => item.text)).toEqual([])
    expect(selectOverlappingSegments(segments, { startUs: 40_000_000, endUs: 40_000_000 }, { minOverlapUs: 0 }).map((item) => item.text))
      .toEqual(['trailing', 'outside'])
  })

  it('honours an explicit minimum overlap', () => {
    expect(selectOverlappingSegments(segments, { startUs: 10_000_000, endUs: 15_000_000 }, { minOverlapUs: 5_000_000 }).map((item) => item.text))
      .toEqual(['leading'])
    expect(selectOverlappingSegments(segments, { startUs: 10_000_000, endUs: 15_000_000 }, { minOverlapUs: 5_000_001 })).toEqual([])
  })

  it('rejects an invalid window instead of guessing one', () => {
    expect(() => selectOverlappingSegments(segments, { startUs: 30_000_000, endUs: 10_000_000 })).toThrowError('TRANSCRIPT_WINDOW_INVALID')
    expect(() => selectOverlappingSegments(segments, { startUs: Number.NaN, endUs: 1 })).toThrowError('TRANSCRIPT_WINDOW_INVALID')
    expect(() => selectOverlappingSegments(segments, { startUs: 0, endUs: 1 }, { minOverlapUs: -1 })).toThrowError('TRANSCRIPT_WINDOW_INVALID')
  })
})

describe('export determinism and format rejection', () => {
  it('produces byte-identical output for repeated exports of one revision', () => {
    const history = [version(1, [segment(0, 1_000_000, MYANMAR), segment(1_000_000, 2_500_000, 'two')])]
    for (const format of ['srt', 'vtt', 'txt', 'json'] as const) {
      expect(exportTranscript(history, { format, revision: 1 })).toBe(exportTranscript(history, { format, revision: 1 }))
    }
  })

  it('rejects an unknown format', () => {
    expect(() => exportTranscript(version(1, []), { format: 'ass' as 'srt' })).toThrowError('TRANSCRIPT_FORMAT_INVALID')
  })

  it('keeps the maximum exportable timestamp aligned with the formatted maximum', () => {
    expect(TRANSCRIPT_EXPORT_MAX_MS).toBe(359_999_999)
    expect(TRANSCRIPT_EXPORT_MAX_US).toBe(TRANSCRIPT_EXPORT_MAX_MS * 1000)
  })
})

describe('transcript manifest v1 assembly', () => {
  const runId = '11111111-1111-4111-8111-111111111111'
  const sourceAssetId = '22222222-2222-4222-8222-222222222222'
  const versionId = '33333333-3333-4333-8333-333333333333'
  const input = {
    runId,
    sourceAssetId,
    versionId,
    transcriptVersion: 3,
    language: 'my',
    provenance: 'provider' as const,
    generatedAt: '2026-11-28T10:00:00.000Z',
    chunkCount: 2,
    durationUs: 10_000_000,
    segments: [
      segment(0, 1_500_000, MYANMAR, { words: [{ startUs: 0, endUs: 1_500_000, text: MYANMAR }] }),
      segment(1_500_000, 3_000_000, 'second'),
    ],
  }

  it('describes the selected revision with resolved counts, coverage and provenance', () => {
    const manifest = assembleTranscriptManifest(input)
    expect(manifest).toMatchObject({
      version: TRANSCRIPT_MANIFEST_VERSION, kind: 'transcript', runId, sourceAssetId, versionId,
      transcriptVersion: 3, language: 'my', durationUs: 3_000_000, provenance: 'provider',
      counts: { segments: 2, words: 1, chunks: 2 },
    })
    expect(manifest.segments.map((entry) => entry.ordinal)).toEqual([0, 1])
    expect(manifest.segments[0]).toMatchObject({ startUs: 0, endUs: 1_500_000, text: MYANMAR, speakerLabel: null })
  })

  it('is deterministic for identical input and independent of key order', () => {
    expect(canonicalTranscriptManifest(assembleTranscriptManifest(input))).toBe(canonicalTranscriptManifest(assembleTranscriptManifest(input)))
    const reordered = { segments: input.segments, generatedAt: input.generatedAt, provenance: input.provenance, versionId, sourceAssetId, runId, transcriptVersion: 3, language: 'my', chunkCount: 2, durationUs: 10_000_000 } as typeof input
    expect(canonicalTranscriptManifest(assembleTranscriptManifest(reordered))).toBe(canonicalTranscriptManifest(assembleTranscriptManifest(input)))
    expect(canonicalTranscriptManifest(assembleTranscriptManifest({ ...input, segments: [segment(0, 1_000_000, 'other')] })))
      .not.toBe(canonicalTranscriptManifest(assembleTranscriptManifest(input)))
  })

  it('checksums the ordered sanitized segments of one revision', () => {
    expect(transcriptSegmentsChecksum(input.segments)).toMatch(/^[0-9a-f]{64}$/)
    expect(transcriptSegmentsChecksum(input.segments)).toBe(transcriptSegmentsChecksum([...input.segments].reverse()))
    expect(transcriptSegmentsChecksum(input.segments)).not.toBe(transcriptSegmentsChecksum([segment(0, 1_500_000, MYANMAR)]))
  })

  it('carries uncertainty flags and per-segment provenance from the stored segments', () => {
    const manifest = assembleTranscriptManifest({ ...input, segments: [segment(0, 1_000_000, 'clipped', { uncertainBoundary: true, provenance: 'manual' })] })
    expect(manifest.segments[0]).toMatchObject({ uncertainBoundary: true, provenance: 'manual' })
    expect(manifest.segments[0]?.provenance).not.toBe(manifest.provenance)
  })

  it('refuses an invalid identity, stamp, provenance or impossible timeline', () => {
    expect(() => assembleTranscriptManifest({ ...input, runId: 'not-a-uuid' })).toThrowError('TRANSCRIPT_MANIFEST_INVALID')
    expect(() => assembleTranscriptManifest({ ...input, versionId: '' })).toThrowError('TRANSCRIPT_MANIFEST_INVALID')
    expect(() => assembleTranscriptManifest({ ...input, transcriptVersion: -1 })).toThrowError('TRANSCRIPT_MANIFEST_INVALID')
    expect(() => assembleTranscriptManifest({ ...input, generatedAt: 'yesterday' })).toThrowError('TRANSCRIPT_MANIFEST_INVALID')
    expect(() => assembleTranscriptManifest({ ...input, provenance: 'guessed' as 'provider' })).toThrowError('TRANSCRIPT_MANIFEST_INVALID')
    expect(() => assembleTranscriptManifest({ ...input, durationUs: 1_000_000 })).toThrowError('TRANSCRIPT_MANIFEST_INVALID')
    expect(() => assembleTranscriptManifest({ ...input, chunkCount: -1 })).toThrowError('TRANSCRIPT_MANIFEST_INVALID')
  })

  it('carries no storage keys, URLs or credentials', () => {
    const serialized = canonicalTranscriptManifest(assembleTranscriptManifest(input))
    expect(serialized).not.toMatch(/objectKey|https?:|signedUrl|apiKey|secret/i)
  })
})
