import { z } from 'zod'

export const processingStatusSchema = z.enum(['queued', 'running', 'completed', 'failed', 'cancelling', 'cancelled'])
export const processingTypeSchema = z.enum(['media_probe', 'scene_detect', 'keyframe_extract', 'thumbnail_generate', 'audio_extract', 'waveform_generate', 'proxy_generate'])
export type ProcessingType = z.infer<typeof processingTypeSchema>
export const processingInputSchema = z.object({
  sceneThreshold: z.number().min(0.05).max(0.95).optional(), minSceneSeconds: z.number().min(0.2).max(30).optional(), maxScenes: z.number().int().min(1).max(120).optional(),
  frameCount: z.number().int().min(1).max(120).optional(), timeUs: z.number().int().nonnegative().safe().optional(), audioStreamIndex: z.number().int().nonnegative().max(127).optional(),
}).strict()
export type ProcessingInput = z.infer<typeof processingInputSchema>
export const processingJobSchema = z.object({
  id: z.string().uuid(), assetId: z.string().uuid(), projectId: z.string().uuid(), type: processingTypeSchema,
  status: processingStatusSchema, progress: z.number().int().min(0).max(100),
  attemptCount: z.number().int().nonnegative(), maxAttempts: z.number().int().positive(), retryable: z.boolean(),
  errorCode: z.string().nullable(), outputMetadata: z.record(z.string(), z.unknown()).nullable(),
  createdAt: z.string(), startedAt: z.string().nullable(), completedAt: z.string().nullable(), cancelRequestedAt: z.string().nullable(),
})
export type ProcessingJob = z.infer<typeof processingJobSchema>
export interface ProbeStream {
  index: number; type: string | null; codec: string | null; duration: number | null; startTime: number | null
  width: number | null; height: number | null; frameRate: number | null
  avgFrameRate: string | null; realFrameRate: string | null; bitrate: number | null
  sampleRate: number | null; channels: number | null; rotation: number | null
}
export interface ProbeMetadata {
  format: string | null; duration: number | null; size: number; videoCodec: string | null; audioCodec: string | null
  width: number | null; height: number | null; frameRate: number | null; bitrate: number | null
  sampleRate: number | null; channels: number | null; rotation: number | null; streams: ProbeStream[]
}

export interface GeneratedArtifact { id: string; kind: 'keyframe' | 'thumbnail' | 'audio' | 'proxy'; ordinal: number; mimeType: 'image/jpeg' | 'audio/wav' | 'video/mp4'; size: number; checksum: string; metadata: Record<string, unknown> }
export interface ProcessingManifest {
  version: 1; configVersion: 1; type: Exclude<ProcessingType, 'media_probe'>; sourceAssetId: string
  source: { durationUs: number; streams: ProbeStream[]; videoCodec: string | null; audioCodec: string | null; selectedAudioStreamIndex: number | null; selectedAudioStartUs: number | null }
  config: ProcessingInput; durationUs: number; partial: false
  scenes?: { id: string; startUs: number; endUs: number; durationUs: number; method: 'detected' | 'fallback'; score: number | null }[]
  frames?: { timeUs: number; artifactId: string; sceneId: string | null }[]
  waveform?: { sampleRate: number; samplesPerBucket: number; peaks: number[] }
  artifacts: GeneratedArtifact[]
}

const safeUs = z.number().int().nonnegative().safe()
export const generatedArtifactSchema = z.object({
  id: z.string().uuid(), kind: z.enum(['keyframe', 'thumbnail', 'audio', 'proxy']), ordinal: z.number().int().nonnegative(),
  mimeType: z.enum(['image/jpeg', 'audio/wav', 'video/mp4']), size: z.number().int().positive().safe(), checksum: z.string().regex(/^[A-Za-z0-9+/]{22}==$/), metadata: z.record(z.string(), z.unknown()),
})
export const processingManifestSchema = z.object({
  version: z.literal(1), configVersion: z.literal(1), type: processingTypeSchema.exclude(['media_probe']), sourceAssetId: z.string().uuid(),
  source: z.object({ durationUs: safeUs.positive(), streams: z.array(z.object({
    index: z.number().int(), type: z.string().nullable(), codec: z.string().nullable(), duration: z.number().nullable(), startTime: z.number().nullable(),
    width: z.number().nullable(), height: z.number().nullable(), frameRate: z.number().nullable(), avgFrameRate: z.string().nullable(), realFrameRate: z.string().nullable(),
    bitrate: z.number().nullable(), sampleRate: z.number().nullable(), channels: z.number().nullable(), rotation: z.number().nullable(),
  })).max(128), videoCodec: z.string().nullable(), audioCodec: z.string().nullable(), selectedAudioStreamIndex: z.number().int().nonnegative().nullable(), selectedAudioStartUs: safeUs.nullable() }),
  config: processingInputSchema, durationUs: safeUs.positive(), partial: z.literal(false),
  scenes: z.array(z.object({ id: z.string().min(1), startUs: safeUs, endUs: safeUs, durationUs: safeUs.positive(), method: z.enum(['detected', 'fallback']), score: z.number().min(0).max(1).nullable() })).max(120).optional(),
  frames: z.array(z.object({ timeUs: safeUs, artifactId: z.string().uuid(), sceneId: z.string().nullable() })).max(120).optional(),
  waveform: z.object({ sampleRate: z.literal(16000), samplesPerBucket: z.literal(1600), peaks: z.array(z.number().min(0).max(1)).max(72000).min(1) }).optional(),
  artifacts: z.array(generatedArtifactSchema).max(120),
}).superRefine((manifest, ctx) => {
  let previous = 0
  for (const scene of manifest.scenes ?? []) {
    if (scene.startUs !== previous || scene.endUs > manifest.durationUs || scene.endUs - scene.startUs !== scene.durationUs) ctx.addIssue({ code: 'custom', message: 'Invalid scene timeline' })
    previous = scene.endUs
  }
  if (manifest.scenes && previous !== manifest.durationUs) ctx.addIssue({ code: 'custom', message: 'Incomplete scene timeline' })
  if (manifest.frames?.some((frame) => !manifest.artifacts.some((artifact) => artifact.id === frame.artifactId))) ctx.addIssue({ code: 'custom', message: 'Missing frame artifact' })
  if (manifest.frames?.some((frame) => frame.timeUs >= manifest.durationUs)) ctx.addIssue({ code: 'custom', message: 'Frame outside source' })
  if (manifest.frames?.some((frame) => frame.sceneId && !manifest.scenes?.some((scene) => scene.id === frame.sceneId && frame.timeUs >= scene.startUs && frame.timeUs < scene.endUs))) ctx.addIssue({ code: 'custom', message: 'Frame scene mismatch' })
  if (manifest.type === 'scene_detect' && !manifest.scenes) ctx.addIssue({ code: 'custom', message: 'Missing scenes' })
  if ((manifest.type === 'keyframe_extract' || manifest.type === 'thumbnail_generate') && (!manifest.frames?.length || manifest.artifacts.length !== manifest.frames.length)) ctx.addIssue({ code: 'custom', message: 'Missing frames' })
  if (manifest.type === 'waveform_generate' && !manifest.waveform) ctx.addIssue({ code: 'custom', message: 'Missing waveform' })
  if ((manifest.type === 'audio_extract' || manifest.type === 'proxy_generate') && manifest.artifacts.length !== 1) ctx.addIssue({ code: 'custom', message: 'Missing media artifact' })
  if (manifest.durationUs !== manifest.source.durationUs) ctx.addIssue({ code: 'custom', message: 'Mismatched source duration' })
})
