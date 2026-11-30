import { exportTranscript } from '../transcription/export.js'
import type { TranslationSegment } from '../../shared/translation.js'

/** Same cue renderer as transcription: selected revision, UTF-8, millisecond subtitle precision. */
export function exportTranslatedRevision(segments: readonly TranslationSegment[], version: number, language: string, format: 'srt' | 'vtt'): string {
  return exportTranscript({ version, language, segments }, { format, revision: version, language })
}
