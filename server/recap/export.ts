import type { RecapLine } from '../../shared/recap.js'
/** UTF-8 LF text: one narration paragraph per line, blank separators, final LF. */
export function exportRecapRevision(lines: readonly Pick<RecapLine, 'text'>[]): string {
 return lines.map(({ text }) => text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim()).join('\n\n') + '\n'
}
