import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { planTranslationBatches } from '../../server/translation/batching.js'
import { mergeTranslationBatch } from '../../server/translation/merge.js'
import { translationCreateSchema, translationEditSchema, type TranslationSegment } from '../../shared/translation.js'
import { exportTranslatedRevision } from '../../server/translation/export.js'

const source = (count: number, text = 'Hello') => Array.from({ length: count }, (_, ordinal) => ({ id: randomUUID(), ordinal, startUs: ordinal * 2000000 + 123, endUs: ordinal * 2000000 + 1000456, text }))
describe('translation batching and conservative merge', () => {
  it('partitions deterministically with complete source order and bounded calls', () => {
    const segments = source(97)
    const batches = planTranslationBatches(segments)
    expect(batches.map((batch) => batch.length)).toEqual([32, 32, 32, 1])
    expect(batches.flat()).toEqual(segments)
    expect(planTranslationBatches(segments)).toEqual(batches)
  })
  it('uses UTF8 bytes and model context rather than character count', () => {
    const segments = source(8, 'မြန်မာ'.repeat(500))
    const batches = planTranslationBatches(segments, { contextWindow: 20000, maxOutputTokens: 4000 })
    expect(batches.length).toBeGreaterThan(1)
    for (const batch of batches) expect(Buffer.byteLength(JSON.stringify(batch))).toBeLessThanOrEqual(13952)
    expect(() => planTranslationBatches(source(1, 'က'.repeat(12000)))).toThrowError('TRANSLATION_PROVIDER_LIMIT')
  })
  it('refuses duplicate identities, out-of-order source and invalid timelines', () => {
    const segments = source(2)
    expect(() => planTranslationBatches([segments[0], segments[0]])).toThrowError('TRANSLATION_SOURCE_UNREADY')
    expect(() => planTranslationBatches(segments.toReversed())).toThrowError('TRANSLATION_SOURCE_UNREADY')
    expect(() => planTranslationBatches([{ ...segments[0], endUs: 0 }])).toThrowError('TRANSLATION_SOURCE_UNREADY')
  })
  it('retains identical timing/count/order including repeated dialogue and Unicode', () => {
    const segments = source(3, 'Repeated dialogue')
    const translated = segments.map(({ id }) => ({ id, text: 'မင်္ဂလာပါ e\u0301 🎙️' }))
    const merged = mergeTranslationBatch(segments, translated)
    expect(merged.map(({ id, ordinal, startUs, endUs }) => ({ id, ordinal, startUs, endUs }))).toEqual(segments.map(({ id, ordinal, startUs, endUs }) => ({ id, ordinal, startUs, endUs })))
    expect(merged.map((segment) => segment.text)).toEqual(translated.map((segment) => segment.text))
    expect(merged.map((segment) => segment.sourceText)).toEqual(segments.map((segment) => segment.text))
  })
  it('rejects missing/extra/duplicate/reordered/blank output instead of guessing alignment', () => {
    const segments = source(3), output = segments.map(({ id }) => ({ id, text: 'Test translation' }))
    for (const invalid of [output.slice(1), [...output, output[0]], output.toReversed(), [output[0], output[0], output[2]], [{ ...output[0], text: ' ' }, ...output.slice(1)]]) expect(() => mergeTranslationBatch(segments, invalid)).toThrowError('AI_RESPONSE_INVALID')
  })
})
describe('language, human override and subtitle contract', () => {
  it('supports generic canonical language tags with EN/MY as a normal pair', () => {
    const request = { transcriptRunId: randomUUID(), sourceVersionId: randomUUID(), sourceLanguage: ' EN ', targetLanguage: 'MY-mm', consent: true, expectedProviderId: randomUUID() }
    expect(translationCreateSchema.parse(request)).toMatchObject({ sourceLanguage: 'en', targetLanguage: 'my-mm' })
    expect(translationCreateSchema.safeParse({ ...request, sourceLanguage: 'fr', targetLanguage: 'de' }).success).toBe(true)
    expect(translationCreateSchema.safeParse({ ...request, targetLanguage: 'en' }).success).toBe(false)
    expect(translationCreateSchema.safeParse({ ...request, consent: false }).success).toBe(false)
  })
  it('requires optimistic revision and permits text-only edits', () => {
    expect(translationEditSchema.parse({ text: ' မင်္ဂလာပါ ', expectedVersion: 2 })).toEqual({ text: 'မင်္ဂလာပါ', expectedVersion: 2 })
    expect(translationEditSchema.safeParse({ text: 'test' }).success).toBe(false)
    expect(translationEditSchema.safeParse({ text: 'test', expectedVersion: 1, startUs: 0 }).success).toBe(false)
  })
  it('exports UTF8 translation through the 4B renderer at source millisecond precision', () => {
    const segments: TranslationSegment[] = source(2).map((segment) => ({ ...segment, versionId: randomUUID(), sourceSegmentId: segment.id, sourceText: segment.text, provenance: 'manual', text: 'မင်္ဂလာပါ e\u0301' }))
    const srt = exportTranslatedRevision(segments, 2, 'my', 'srt')
    const vtt = exportTranslatedRevision(segments, 2, 'my', 'vtt')
    expect(srt).toContain('00:00:00,000 --> 00:00:01,000')
    expect(vtt).toContain('00:00:00.000 --> 00:00:01.000')
    expect(srt).toContain('မင်္ဂလာပါ e\u0301')
    expect(vtt).toMatch(/^WEBVTT/)
    expect(exportTranslatedRevision(segments, 2, 'my', 'srt')).toBe(srt)
  })
})
