import { describe, expect, it } from 'vitest'
import { placeVoiceLines, voiceCaptions, VOICE_GAP_US } from '../../server/voice/timeline.js'
import type { VoicePlacement } from '../../shared/voice.js'

const line = (ordinal: number, overrides: Partial<VoicePlacement> = {}) => ({
  lineId: `line-${ordinal}`, ordinal, text: `Narration ${ordinal}`, advisoryStartUs: null, advisoryEndUs: null,
  rawArtifactId: `raw-${ordinal}`, normalizedArtifactId: `normalized-${ordinal}`, durationUs: 1_000_000, synthetic: true, ...overrides,
})

describe('measured voice placement', () => {
  it('starts the first untimed line at zero without a leading inter-line gap', () => {
    expect(placeVoiceLines([line(0)], VOICE_GAP_US)).toEqual([{ ...line(0), startUs: 0, endUs: 1_000_000, overflowUs: 0 }])
    expect(placeVoiceLines([], VOICE_GAP_US)).toEqual([])
  })
  it('honors a first advisory start and places successors after the exact measured end plus gap', () => {
    const result = placeVoiceLines([
      line(0, { advisoryStartUs: 5_000_123, advisoryEndUs: 5_300_000, durationUs: 700_456 }),
      line(1, { advisoryStartUs: 5_100_000, advisoryEndUs: 6_000_000, durationUs: 900_789 }),
      line(2, { advisoryStartUs: 10_000_000, advisoryEndUs: 12_000_000 }),
    ], VOICE_GAP_US)
    expect(result.map(({ startUs, endUs, overflowUs }) => ({ startUs, endUs, overflowUs }))).toEqual([
      { startUs: 5_000_123, endUs: 5_700_579, overflowUs: 400_579 },
      { startUs: 5_900_579, endUs: 6_801_368, overflowUs: 801_368 },
      { startUs: 10_000_000, endUs: 11_000_000, overflowUs: 0 },
    ])
  })
  it('allows zero gap and never pads, trims, or retimes a short or overflowing line', () => {
    const result = placeVoiceLines([line(0, { durationUs: 1, advisoryEndUs: 1_000_000 }), line(1, { durationUs: 9_000_001, advisoryEndUs: 2 })], 0)
    expect(result.map(({ startUs, endUs, durationUs, overflowUs }) => [startUs, endUs, durationUs, overflowUs])).toEqual([[0, 1, 1, 0], [1, 9_000_002, 9_000_001, 9_000_000]])
  })
  it('preserves script identities, text, artifact provenance and order without mutating input', () => {
    const input = [line(4, { text: 'မြန်မာ narration', synthetic: false }), line(8)]
    const snapshot = structuredClone(input)
    const result = placeVoiceLines(input, VOICE_GAP_US)
    expect(input).toEqual(snapshot)
    expect(result.map(({ lineId, ordinal, text, rawArtifactId, normalizedArtifactId, synthetic }) => ({ lineId, ordinal, text, rawArtifactId, normalizedArtifactId, synthetic }))).toEqual(input.map(({ lineId, ordinal, text, rawArtifactId, normalizedArtifactId, synthetic }) => ({ lineId, ordinal, text, rawArtifactId, normalizedArtifactId, synthetic })))
    expect(placeVoiceLines(input, VOICE_GAP_US)).toEqual(result)
  })
  it('rejects duplicate identities and nonincreasing script ordinals rather than silently sorting', () => {
    for (const invalid of [[line(0), line(0)], [line(2), line(1)], [line(0), line(1, { lineId: 'line-0' })]]) expect(() => placeVoiceLines(invalid, VOICE_GAP_US)).toThrow('INVALID_VOICE_REQUEST')
  })
  it('refuses invalid measured durations, advisory spans, gap and unsafe arithmetic', () => {
    for (const durationUs of [0, -1, 1.5, Infinity, NaN]) expect(() => placeVoiceLines([line(0, { durationUs })], VOICE_GAP_US)).toThrow('INVALID_VOICE_REQUEST')
    for (const gap of [-1, 0.1, Infinity, NaN]) expect(() => placeVoiceLines([line(0)], gap)).toThrow('INVALID_VOICE_REQUEST')
    for (const overrides of [{ advisoryStartUs: -1 }, { advisoryEndUs: -1 }, { advisoryStartUs: 2, advisoryEndUs: 1 }, { advisoryStartUs: Number.MAX_SAFE_INTEGER }]) expect(() => placeVoiceLines([line(0, overrides)], 0)).toThrow('INVALID_VOICE_REQUEST')
    expect(() => placeVoiceLines([line(0, { durationUs: Number.MAX_SAFE_INTEGER }), line(1)], 1)).toThrow('INVALID_VOICE_REQUEST')
  })
})

describe('voiceover-synced caption exports', () => {
  it('uses measured placements instead of advisory windows and floors microseconds to subtitle milliseconds', () => {
    const placements = placeVoiceLines([line(0, { text: 'First', advisoryStartUs: 1_234_567, advisoryEndUs: 1_300_000, durationUs: 2_000_999 }), line(1, { text: 'Second', durationUs: 400_000 })], VOICE_GAP_US)
    expect(voiceCaptions(placements, 'srt')).toBe('1\n00:00:01,234 --> 00:00:03,235\nFirst\n\n2\n00:00:03,435 --> 00:00:03,835\nSecond\n')
    expect(voiceCaptions(placements, 'vtt')).toBe('WEBVTT\nKind: captions\n\n00:00:01.234 --> 00:00:03.235\nFirst\n\n00:00:03.435 --> 00:00:03.835\nSecond\n')
  })
  it('handles hour boundaries without rounding into the next second', () => {
    const placements = placeVoiceLines([line(0, { advisoryStartUs: 3_599_999_999, durationUs: 1_000_002 })], 0)
    expect(voiceCaptions(placements, 'srt')).toContain('00:59:59,999 --> 01:00:01,000')
  })
  it('retains a one-microsecond line as a positive displayed cue', () => {
    expect(voiceCaptions(placeVoiceLines([line(0, { durationUs: 1 })], 0), 'srt')).toContain('00:00:00,000 --> 00:00:00,001')
  })
  it('retains Unicode while sanitizing controls and escaping VTT text', () => {
    const placements = placeVoiceLines([line(0, { text: 'မြန်မာ & <tag>\r\nNext\u0000\tline 🎙️' })], 0)
    expect(voiceCaptions(placements, 'vtt')).toContain('မြန်မာ &amp; &lt;tag&gt;\nNext line 🎙️\n')
    expect(voiceCaptions(placements, 'srt')).toContain('မြန်မာ & <tag>\nNext line 🎙️\n')
  })
  it('exports empty timelines deterministically without artifact identifiers or storage keys', () => {
    expect(voiceCaptions([], 'srt')).toBe('')
    expect(voiceCaptions([], 'vtt')).toBe('WEBVTT\nKind: captions\n\n')
    const captions = voiceCaptions(placeVoiceLines([line(0)], 0), 'srt')
    expect(captions).not.toContain('raw-0')
    expect(captions).not.toContain('normalized-0')
    expect(captions).toBe(voiceCaptions(placeVoiceLines([line(0)], 0), 'srt'))
  })
})
