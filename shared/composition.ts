import { z } from 'zod'
export const COMPOSITION_ENGINE_VERSION = 'phase5-v1'
export const frameFromUs = (us: number, fps = 30) => Math.round(us * fps / 1_000_000)
const frame = z.number().int().nonnegative().max(108000)
export const clipSchema = z.object({ id: z.string().uuid(), assetId: z.string().uuid(), sourceStartFrame: frame, startFrame: frame, durationInFrames: frame.positive(), fit: z.enum(['contain', 'cover']) }).strict()
export const compositionSchema = z.object({
  schemaVersion: z.literal(1), engineVersion: z.literal(COMPOSITION_ENGINE_VERSION), fps: z.literal(30),
  width: z.union([z.literal(1280), z.literal(1920), z.literal(720), z.literal(1080)]), height: z.union([z.literal(720), z.literal(1080), z.literal(1280), z.literal(1920)]),
  durationInFrames: frame.positive(), clips: z.array(clipSchema).min(1).max(200),
  voice: z.object({ runId: z.string().uuid(), version: z.number().int().positive() }).strict().nullable(),
  originalVolume: z.number().min(0).max(1), voiceVolume: z.number().min(0).max(1),
  captions: z.object({ enabled: z.boolean(), cues: z.array(z.object({ id: z.string().uuid(), startFrame: frame, endFrame: frame, text: z.string().trim().min(1).max(4000) }).strict()).max(1000) }).strict(),
  output: z.object({ format: z.literal('mp4'), codec: z.literal('h264'), audioCodec: z.literal('aac') }).strict(),
}).strict().superRefine((doc, ctx) => {
  if (![[1280,720],[1920,1080],[720,1280],[1080,1920]].some(([w,h]) => w === doc.width && h === doc.height)) ctx.addIssue({ code: 'custom', message: 'Unsupported dimensions' })
  let end = 0
  const ids = new Set<string>()
  for (const clip of doc.clips) {
    if (clip.startFrame !== end || ids.has(clip.id)) ctx.addIssue({ code: 'custom', message: 'Clips must cover the timeline without gaps or overlaps; IDs must be unique' })
    ids.add(clip.id); end = clip.startFrame + clip.durationInFrames
  }
  if (end !== doc.durationInFrames) ctx.addIssue({ code: 'custom', message: 'Incomplete video timeline' })
   let captionEnd = 0
   const cueIds = new Set<string>()
   for (const cue of doc.captions.cues) {
     if (cue.endFrame <= cue.startFrame || cue.endFrame > end || cue.startFrame < captionEnd || cueIds.has(cue.id)) ctx.addIssue({ code: 'custom', message: 'Captions must have unique IDs, ordered non-overlapping timing, and fit the timeline' })
     captionEnd = cue.endFrame; cueIds.add(cue.id)
   }
})
export type CompositionDocument = z.infer<typeof compositionSchema>
export interface CompositionRevision { revision: number; document: CompositionDocument; createdAt: string }
export interface RenderJob { id: string; projectId: string; revision: number; state: 'queued' | 'rendering' | 'completed' | 'failed' | 'cancelled'; progress: number; error: string | null; attemptCount: number; createdAt: string; completedAt: string | null; manifest: Record<string, unknown> | null }
export type CompositionInput = { document: CompositionDocument; urls: Record<string, string>; fontUrl: string; latinFontUrl: string }
