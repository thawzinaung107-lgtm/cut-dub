import { translationSourceSegmentSchema, type TranslationSourceSegment } from '../../shared/translation.js'
import { translationInputBytes, TRANSLATION_PROMPT_OVERHEAD } from '../ai/translation-adapters.js'
import { TranslationError } from './schema.js'
export const TRANSLATION_BATCH_SEGMENTS = 32
export const TRANSLATION_BATCH_BYTES = 32768
export const TRANSLATION_MAX_SEGMENTS = 100000
/** Source JSON bytes are a conservative token upper bound, including identity/timing metadata. */
export function planTranslationBatches(source: readonly TranslationSourceSegment[], limits?: { contextWindow: number; maxOutputTokens: number }): TranslationSourceSegment[][] {
  if (!source.length || source.length > TRANSLATION_MAX_SEGMENTS) throw new TranslationError(409, 'TRANSLATION_SOURCE_UNREADY')
  const maxBytes = TRANSLATION_BATCH_BYTES
  const batches: TranslationSourceSegment[][] = []
  const ids = new Set<string>()
  const fitsContext = (segments: TranslationSourceSegment[]) => !limits || translationInputBytes({ sourceLanguage: 'a'.repeat(48), targetLanguage: 'a'.repeat(48), segments }) + TRANSLATION_PROMPT_OVERHEAD + limits.maxOutputTokens <= limits.contextWindow
  let batch: TranslationSourceSegment[] = [], bytes = 2, priorOrdinal = -1
  for (const raw of source) {
    const parsed = translationSourceSegmentSchema.safeParse(raw)
    if (!parsed.success || ids.has(raw.id) || raw.ordinal <= priorOrdinal) throw new TranslationError(409, 'TRANSLATION_SOURCE_UNREADY')
    ids.add(raw.id); priorOrdinal = raw.ordinal
    const size = Buffer.byteLength(JSON.stringify(raw), 'utf8')
    if (size + 2 > maxBytes || !fitsContext([raw])) throw new TranslationError(413, 'TRANSLATION_PROVIDER_LIMIT')
    if (batch.length && (batch.length >= TRANSLATION_BATCH_SEGMENTS || bytes + size + 1 > maxBytes || !fitsContext([...batch, raw]))) {
      batches.push(batch); batch = []; bytes = 2
    }
    batch.push(raw); bytes += size + (batch.length > 1 ? 1 : 0)
  }
  if (batch.length) batches.push(batch)
  return batches
}
