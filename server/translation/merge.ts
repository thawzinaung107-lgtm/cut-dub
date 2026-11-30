import { translationOutputSegmentSchema, type TranslationOutputSegment, type TranslationSourceSegment } from '../../shared/translation.js'
import { TranslationError } from './schema.js'
/** Exact identity/order/count validation. Providers never control timeline or source text. */
export function mergeTranslationBatch(source: readonly TranslationSourceSegment[], output: readonly TranslationOutputSegment[]) {
  if (source.length !== output.length) throw new TranslationError(409, 'AI_RESPONSE_INVALID')
  return source.map((segment, index) => {
    const parsed = translationOutputSegmentSchema.safeParse(output[index])
    if (!parsed.success || parsed.data.id !== segment.id || !parsed.data.text.trim()) throw new TranslationError(409, 'AI_RESPONSE_INVALID')
    return { ...segment, sourceText: segment.text, text: parsed.data.text }
  })
}
