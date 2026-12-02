import type { VoiceLineInput, VoicePlacement } from '../../shared/voice.js'
import { exportTranscript } from '../transcription/export.js'

export const VOICE_GAP_US = 200_000

type MeasuredLine = VoiceLineInput & Pick<VoicePlacement, 'rawArtifactId' | 'normalizedArtifactId' | 'durationUs' | 'synthetic'>
const microseconds = (value: number) => Number.isSafeInteger(value) && value >= 0

/** Script order is authoritative; advisory windows never shorten or retime speech. */
export function placeVoiceLines(lines: MeasuredLine[], gapUs: number): VoicePlacement[] {
  if (!microseconds(gapUs)) throw new Error('INVALID_VOICE_REQUEST')
  const identities = new Set<string>()
  let previousEnd = 0
  return lines.map((line, index) => {
    if (!line.lineId || identities.has(line.lineId) || !Number.isSafeInteger(line.ordinal) || line.ordinal < 0 || (index > 0 && line.ordinal <= lines[index - 1]!.ordinal) || !microseconds(line.durationUs) || line.durationUs === 0 || !line.rawArtifactId || !line.normalizedArtifactId || (line.advisoryStartUs !== null && !microseconds(line.advisoryStartUs)) || (line.advisoryEndUs !== null && (!microseconds(line.advisoryEndUs) || line.advisoryEndUs < (line.advisoryStartUs ?? 0)))) throw new Error('INVALID_VOICE_REQUEST')
    identities.add(line.lineId)
    const earliest = index === 0 ? 0 : previousEnd + gapUs
    const startUs = Math.max(earliest, line.advisoryStartUs ?? 0)
    const endUs = startUs + line.durationUs
    if (!microseconds(earliest) || !microseconds(endUs)) throw new Error('INVALID_VOICE_REQUEST')
    previousEnd = endUs
    return { ...line, startUs, endUs, overflowUs: line.advisoryEndUs === null ? 0 : Math.max(0, endUs - line.advisoryEndUs) }
  })
}

/** Reuse the transcript renderer's millisecond precision, Unicode sanitation and VTT escaping. */
export function voiceCaptions(placements: VoicePlacement[], format: 'srt' | 'vtt'): string {
  return exportTranscript({ version: 1, segments: placements }, { revision: 1, format })
}
