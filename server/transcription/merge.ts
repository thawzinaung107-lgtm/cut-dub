/**
 * Deterministic cross-chunk transcript assembly.
 *
 * Chunks are transcribed independently, so every segment must be assigned to exactly one owner
 * before the transcript is published:
 *
 *  - Ownership is decided by the segment's midpoint against the chunk's owned span (the span no
 *    neighbour owns). A phrase that straddles a boundary is therefore kept whole by exactly one
 *    chunk instead of being clipped by both.
 *  - Each owned segment is clamped to the chunk's request span, which is where the audio actually
 *    came from, so a provider cannot place text outside the audio it was given.
 *  - Copies are collapsed only when the text and the boundaries agree within an explicit tolerance,
 *    or the provider gave the same segment id twice. Legitimate repeated dialogue at a different
 *    time is kept, and an ambiguous same-text overlap is kept but flagged, never guessed away.
 *
 * Nothing here rewrites, invents or translates text, and no timestamp is ever interpolated.
 */
import { deduplicateOverlappingSegments, type TranscriptSegment } from './chunking.js'

export interface MergeChunk {
  readonly id: string
  readonly ordinal: number
  /** Span this chunk solely owns; a segment whose midpoint falls here belongs to it. */
  readonly ownedStartUs: number
  readonly ownedEndUs: number
  /** Span the provider actually received, used to reject text the audio could not contain. */
  readonly requestStartUs: number
  readonly requestEndUs: number
}

export interface MergeInput {
  readonly chunks: readonly MergeChunk[]
  readonly segmentsByChunk: ReadonlyMap<string, readonly TranscriptSegment[]>
  /** Boundary slack for recognising a duplicated copy. Callers pass a small explicit value. */
  readonly toleranceUs?: number
}

export interface MergedSegment extends TranscriptSegment {
  readonly chunkId: string
}

export interface MergeResult {
  readonly segments: MergedSegment[]
  /** Chunks that produced no usable segment, or whose provider result was missing entirely. */
  readonly emptyChunkIds: string[]
  /** True when a boundary decision had to be made without unambiguous evidence. */
  readonly uncertain: boolean
}

const midpoint = (startUs: number, endUs: number): number => startUs + Math.floor((endUs - startUs) / 2)

/** Whether a segment was produced from audio this chunk actually sent. */
function touchesRequestSpan(segment: TranscriptSegment, chunk: MergeChunk): boolean {
  return segment.endUs > chunk.requestStartUs && segment.startUs < chunk.requestEndUs
}

export function mergeChunkSegments(input: MergeInput): MergeResult {
  const toleranceUs = input.toleranceUs ?? 0
  if (!Number.isSafeInteger(toleranceUs) || toleranceUs < 0) throw new Error('invalid toleranceUs')
  const ordered = [...input.chunks].sort((a, b) => a.ordinal - b.ordinal)
  const chunkById = new Map(ordered.map((chunk) => [chunk.id, chunk]))
  const emptyChunkIds: string[] = []
  const owned: MergedSegment[] = []
  const textKey = (text: string) => text.trim().replace(/\s+/g, ' ').toLocaleLowerCase()
  const byText = new Map<string, { chunkId: string; segment: TranscriptSegment }[]>()
  for (const chunk of ordered) for (const segment of input.segmentsByChunk.get(chunk.id) ?? []) {
    const key = textKey(segment.text)
    const matches = byText.get(key) ?? []
    matches.push({ chunkId: chunk.id, segment })
    byText.set(key, matches)
  }
  for (const chunk of ordered) {
    const segments = input.segmentsByChunk.get(chunk.id) ?? []
    const kept: MergedSegment[] = []
    for (const segment of segments) {
      if (!Number.isSafeInteger(segment.startUs) || !Number.isSafeInteger(segment.endUs) || segment.endUs <= segment.startUs) continue
      if (!touchesRequestSpan(segment, chunk)) continue
      const middle = midpoint(segment.startUs, segment.endUs)
      const owns = middle >= chunk.ownedStartUs && middle < chunk.ownedEndUs
      // Drop an overlap copy only when the owning neighbour actually reported it. Missing or failed
      // neighbours must not erase dialogue we already have; keep that boundary uncertain for review.
      if (!owns && byText.get(textKey(segment.text))?.some((other) => {
        if (other.chunkId === chunk.id) return false
        const owner = chunkById.get(other.chunkId)
        return owner && middle >= owner.ownedStartUs && middle < owner.ownedEndUs
          && Math.abs(other.segment.startUs - segment.startUs) <= toleranceUs
          && Math.abs(other.segment.endUs - segment.endUs) <= toleranceUs
      })) continue
      const startUs = Math.max(segment.startUs, chunk.requestStartUs)
      const endUs = Math.min(segment.endUs, chunk.requestEndUs)
      if (endUs <= startUs) continue
      kept.push({
        ...segment, startUs, endUs, chunkId: chunk.id,
        uncertainBoundary: segment.uncertainBoundary || !owns || startUs !== segment.startUs || endUs !== segment.endUs,
        words: segment.words?.filter((word) => word.startUs >= startUs && word.endUs <= endUs && word.endUs > word.startUs),
      })
    }
    kept.sort((a, b) => a.startUs - b.startUs || a.endUs - b.endUs || a.text.localeCompare(b.text))
    if (kept.length === 0) emptyChunkIds.push(chunk.id)
    for (const segment of kept) owned.push(segment)
  }
  owned.sort((a, b) => a.startUs - b.startUs || a.endUs - b.endUs || a.text.localeCompare(b.text))

  const merged = deduplicateOverlappingSegments(owned, { overlapToleranceUs: toleranceUs }) as MergedSegment[]
  return { segments: merged, emptyChunkIds, uncertain: merged.some((segment) => segment.uncertainBoundary) || emptyChunkIds.length > 0 }
}

/** Stable per-segment identity for one run/version pair, derived only from its place in the order. */
export function segmentOrdinal(index: number): number {
  if (!Number.isInteger(index) || index < 0) throw new Error('invalid segment index')
  return index
}
