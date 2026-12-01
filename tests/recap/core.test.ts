import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { planRecapBatches, RECAP_BATCH_BYTES } from '../../server/recap/batching.js'
import { recapCreateSchema, recapEditSchema } from '../../shared/recap.js'
import { exportRecapRevision } from '../../server/recap/export.js'

const source = (count: number, text = 'Synthetic source dialogue') => Array.from({ length: count }, (_, ordinal) => ({ id: randomUUID(), ordinal, startUs: ordinal * 2000000 + 123, endUs: ordinal * 2000000 + 1500456, text }))
describe('bounded recap inputs and revision requests', () => {
  it('partitions complete source ranges deterministically without changing identities or timing', () => {
    const segments = source(97), batches = planRecapBatches(segments)
    expect(batches.map((b) => b.length)).toEqual([32, 32, 32, 1])
    expect(batches.flat()).toEqual(segments); expect(planRecapBatches(segments)).toEqual(batches)
    for (const batch of batches) expect(Buffer.byteLength(JSON.stringify(batch))).toBeLessThanOrEqual(RECAP_BATCH_BYTES)
  })
  it('bounds Unicode by UTF8 bytes and model context, refusing a single oversized segment', () => {
    const batches = planRecapBatches(source(8, 'က'.repeat(1500)), { contextWindow: 14000, maxOutputTokens: 4000 })
    expect(batches.length).toBeGreaterThan(1)
    expect(() => planRecapBatches(source(1, 'က'.repeat(12000)))).toThrowError('RECAP_PROVIDER_LIMIT')
    expect(() => planRecapBatches(source(1), { contextWindow: 2050, maxOutputTokens: 2000 })).toThrowError('RECAP_PROVIDER_LIMIT')
    // Double-escaped source data can exceed the wire cap before raw source JSON does.
    expect(() => planRecapBatches(source(1, '"'.repeat(10000)))).toThrowError('RECAP_PROVIDER_LIMIT')
  })
  it('refuses empty source, duplicate identities, invalid order and invalid source spans', () => {
    const segments = source(2)
    for (const invalid of [[], [segments[0]!, segments[0]!], segments.toReversed(), [{ ...segments[0]!, endUs: 0 }]]) expect(() => planRecapBatches(invalid)).toThrowError('RECAP_SOURCE_UNREADY')
  })
  it('defaults validated styles and lengths and supports target/source being the same language', () => {
    const body = { sourceKind: 'transcript', sourceRunId: randomUUID(), sourceVersionId: randomUUID(), targetLanguage: ' EN-us ', consent: true, expectedProviderId: randomUUID() }
    expect(recapCreateSchema.parse(body)).toMatchObject({ targetLanguage: 'en-us', style: 'neutral', length: 'standard' })
    for (const invalid of [{ ...body, style: 'arbitrary' }, { ...body, length: 'unlimited' }, { ...body, consent: false }, { ...body, sourceKind: 'recap' }, { ...body, sourceLanguage: 'en' }]) expect(recapCreateSchema.safeParse(invalid).success).toBe(false)
  })
  it('requires revision fencing and honest unique source references for inserted lines', () => {
    expect(recapEditSchema.safeParse({ op: 'text', lineId: randomUUID(), text: 'Human text' }).success).toBe(false)
    const id = randomUUID(), base = { op: 'insert', expectedVersion: 1, index: 0, text: 'Human transition', sourceSegmentIds: [], grounding: 'connective' }
    expect(recapEditSchema.safeParse(base).success).toBe(true)
    for (const invalid of [{ ...base, grounding: 'source' }, { ...base, sourceSegmentIds: [id] }, { ...base, grounding: 'source', sourceSegmentIds: [id, id] }]) expect(recapEditSchema.safeParse(invalid).success).toBe(false)
    expect(recapEditSchema.safeParse({ op: 'reorder', expectedVersion: 1, lineIds: [id, id] }).success).toBe(false)
  })
  it('exports only selected narration paragraphs with normalized controls and deterministic final LF', () => {
    const lines = [{ text: 'First\r\nparagraph\u0000' }, { text: 'Second\tparagraph e\u0301 🎙️' }]
    expect(exportRecapRevision(lines)).toBe('First paragraph\n\nSecond paragraph e\u0301 🎙️\n')
    expect(exportRecapRevision(lines)).toBe(exportRecapRevision(lines))
  })
})
