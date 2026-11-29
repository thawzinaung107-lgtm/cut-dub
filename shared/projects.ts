import { z } from 'zod'

export const projectTypes = ['movie_recap', 'subtitles', 'voice_dubbing', 'video_editor', 'thumbnail'] as const
export const projectTypeSchema = z.enum(projectTypes)
export type ProjectType = z.infer<typeof projectTypeSchema>
export const workflowStatusSchema = z.enum(['draft', 'in_progress', 'ready'])
export const settingsSchema = z.object({
  sourceLanguage: z.enum(['en', 'my', 'auto']).default('auto'),
  targetLanguage: z.enum(['en', 'my']).default('my'),
  aspectRatio: z.enum(['9:16', '16:9', '1:1']).default('9:16'),
  resolution: z.enum(['720p', '1080p', '2160p']).default('1080p'),
}).strict()
export type ProjectSettings = z.infer<typeof settingsSchema>

export const editorSchema = z.object({
  timeline: z.object({ fps: z.number().int().min(1).max(120), durationFrames: z.number().int().min(1).max(10000000), zoom: z.number().min(50).max(200) }).strict(),
  tracks: z.array(z.object({ id: z.string().uuid(), kind: z.enum(['video', 'audio', 'caption']), name: z.string().max(100), clips: z.array(z.object({ id: z.string().uuid(), assetId: z.string().uuid(), startFrame: z.number().int().nonnegative(), durationFrames: z.number().int().positive() }).strict()).max(500) }).strict()).max(100),
  captions: z.object({ enabled: z.boolean(), style: z.enum(['Clean', 'Cinematic', 'Bold']), cues: z.array(z.object({ id: z.string().uuid(), text: z.string().max(5000), startFrame: z.number().int().nonnegative(), endFrame: z.number().int().positive() }).strict()).max(1000) }).strict(),
  audio: z.object({ muted: z.boolean(), volume: z.number().min(0).max(1), voiceTrackIds: z.array(z.string().uuid()).max(100) }).strict(),
  preview: z.object({ frame: z.number().int().nonnegative(), speed: z.enum(['0.5', '1.0', '1.5', '2.0']) }).strict(),
  canvas: z.object({ width: z.number().int().min(1).max(7680), height: z.number().int().min(1).max(7680) }).strict(),
  preferences: z.object({ snap: z.boolean(), showSafeArea: z.boolean() }).strict(),
}).strict()
export type EditorState = z.infer<typeof editorSchema>
export const projectStateSchema = z.object({
  schemaVersion: z.literal(1),
  screen: z.enum(['create', 'editor']),
  wizard: z.object({ currentStep: z.number().int().min(1).max(5), fileName: z.string().max(255), fileSize: z.string().max(50), sourceState: z.enum(['local_pending_upload', 'uploaded']), sourceAssetId: z.string().uuid().transform((value) => value.toLowerCase()).nullable().optional(), script: z.string().max(50000), voice: z.enum(['Roger', 'Adam', 'Bella', 'Sarah']), style: z.enum(['Clean', 'Cinematic', 'Bold']) }).strict(),
  editor: editorSchema,
}).strict()
export type PersistedProjectState = z.infer<typeof projectStateSchema>
export const defaultProjectState: PersistedProjectState = {
  schemaVersion: 1, screen: 'create',
  wizard: { currentStep: 1, fileName: '', fileSize: '', sourceState: 'local_pending_upload', script: '', voice: 'Roger', style: 'Clean' },
  editor: { timeline: { fps: 30, durationFrames: 2700, zoom: 100 }, tracks: [], captions: { enabled: true, style: 'Clean', cues: [] }, audio: { muted: false, volume: 1, voiceTrackIds: [] }, preview: { frame: 0, speed: '1.0' }, canvas: { width: 1080, height: 1920 }, preferences: { snap: true, showSafeArea: false } },
}
export const defaultSettings: ProjectSettings = { sourceLanguage: 'auto', targetLanguage: 'my', aspectRatio: '9:16', resolution: '1080p' }
export const projectSchema = z.object({
  id: z.string().uuid(), ownerId: z.string().uuid(), title: z.string().min(1).max(160), description: z.string().max(2000).nullable(), type: projectTypeSchema, status: workflowStatusSchema,
  revision: z.number().int().positive(), createdAt: z.string(), updatedAt: z.string(), lastOpenedAt: z.string().nullable(), archivedAt: z.string().nullable(), deletedAt: z.string().nullable(),
})
export type Project = z.infer<typeof projectSchema>
export const projectDetailSchema = z.object({ project: projectSchema, settings: settingsSchema, state: projectStateSchema })
export type ProjectDetail = z.infer<typeof projectDetailSchema>
export const createProjectSchema = z.object({ title: z.string().trim().min(1).max(160), type: projectTypeSchema, description: z.string().max(2000).optional() }).strict()
export const saveDraftSchema = z.object({ expectedRevision: z.number().int().positive(), title: z.string().trim().min(1).max(160), description: z.string().max(2000).nullable(), status: workflowStatusSchema, settings: settingsSchema, state: projectStateSchema }).strict()
export type SaveDraft = z.infer<typeof saveDraftSchema>
export const projectListSchema = z.object({ projects: z.array(projectSchema), total: z.number(), page: z.number(), pageSize: z.number() })
export const revisionListSchema = z.object({ revisions: z.array(z.object({ revision: z.number(), createdAt: z.string() })) })
export type ProjectView = 'recent' | 'all' | 'archived' | 'trash'
