import { recapSourceSegmentSchema, type RecapSourceSegment } from '../../shared/recap.js'
import { recapInputBytes, RECAP_PROMPT_OVERHEAD, MAX_RECAP_INPUT_BYTES } from '../ai/recap-adapters.js'
import { RecapError } from './schema.js'
export const RECAP_BATCH_SEGMENTS = 32
export const RECAP_BATCH_BYTES = 32768
export const RECAP_MAX_SEGMENTS = 100000
/** Source JSON bytes conservatively bound tokens, including identity and timing metadata. */
export function planRecapBatches(source: readonly RecapSourceSegment[], limits?: { contextWindow: number; maxOutputTokens: number }): RecapSourceSegment[][] {
 if (!source.length || source.length > RECAP_MAX_SEGMENTS) throw new RecapError(409, 'RECAP_SOURCE_UNREADY')
 const batches: RecapSourceSegment[][] = [], ids = new Set<string>()
 const fitsContext = (segments: RecapSourceSegment[]) => {
  const inputBytes = recapInputBytes({ sourceLanguage: 'a'.repeat(48), targetLanguage: 'a'.repeat(48), style: 'dramatic', length: 'detailed', segments })
  return inputBytes <= MAX_RECAP_INPUT_BYTES && (!limits || inputBytes + RECAP_PROMPT_OVERHEAD + limits.maxOutputTokens <= limits.contextWindow)
 }
 let batch: RecapSourceSegment[] = [], bytes = 2, priorOrdinal = -1
 for (const raw of source) {
  if (!recapSourceSegmentSchema.safeParse(raw).success || ids.has(raw.id) || raw.ordinal <= priorOrdinal) throw new RecapError(409, 'RECAP_SOURCE_UNREADY')
  ids.add(raw.id); priorOrdinal = raw.ordinal
  const size = Buffer.byteLength(JSON.stringify(raw), 'utf8')
  if (size + 2 > RECAP_BATCH_BYTES || !fitsContext([raw])) throw new RecapError(413, 'RECAP_PROVIDER_LIMIT')
  if (batch.length && (batch.length >= RECAP_BATCH_SEGMENTS || bytes + size + 1 > RECAP_BATCH_BYTES || !fitsContext([...batch, raw]))) { batches.push(batch); batch = []; bytes = 2 }
  batch.push(raw); bytes += size + (batch.length > 1 ? 1 : 0)
 }
 if (batch.length) batches.push(batch)
 return batches
}
