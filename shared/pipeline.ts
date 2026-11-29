import { z } from 'zod'
import { processingInputSchema, processingTypeSchema, type ProcessingInput } from './processing.js'

export const PIPELINE_VERSION = 1
export const MANIFEST_VERSION = 2
export const safeUs = z.number().int().nonnegative().safe()

export const pipelinePresetSchema = z.enum(['quick_analysis', 'full_analysis', 'audio_preparation'])
export type PipelinePreset = z.infer<typeof pipelinePresetSchema>
export const pipelineRunStateSchema = z.enum(['queued', 'running', 'cancelling', 'cancelled', 'completed', 'completed_with_warnings', 'failed'])
export type PipelineRunState = z.infer<typeof pipelineRunStateSchema>
export const pipelineStageStateSchema = z.enum(['pending', 'ready', 'queued', 'running', 'completed', 'failed', 'skipped', 'cancelled'])
export type PipelineStageState = z.infer<typeof pipelineStageStateSchema>
export const stageKindSchema = z.enum([
  'source_validation', 'media_probe', 'scene_detection', 'keyframe_extraction', 'thumbnail_generation',
  'audio_extraction', 'waveform_generation', 'proxy_generation', 'scene_thumbnails', 'manifest_assembly', 'readiness_validation',
])
export type StageKind = z.infer<typeof stageKindSchema>
export const stageConditionSchema = z.enum(['audio_present'])
export type StageCondition = z.infer<typeof stageConditionSchema>

/** Algorithm version per executed stage kind; any change invalidates artifact reuse. */
export const ALGORITHM_VERSIONS = Object.freeze({
  source_validation: 1, media_probe: 1, scene_detection: 1, keyframe_extraction: 1, thumbnail_generation: 1,
  audio_extraction: 1, waveform_generation: 1, proxy_generation: 1, scene_thumbnails: 1, manifest_assembly: 1, readiness_validation: 1,
} satisfies Record<StageKind, number>)
export type AlgorithmVersions = Record<StageKind, number>

export interface StageDefinition {
  kind: StageKind
  /** Processing job type executed by the fenced worker; null for orchestrator-internal stages. */
  jobType: z.infer<typeof processingTypeSchema> | null
  required: boolean
  weight: number
  dependsOn: StageKind[]
  condition: StageCondition | null
  /** Request-level configuration keys this stage accepts as validated overrides. */
  configKeys: (keyof PipelineInput)[]
}
export interface PresetDefinition {
  preset: PipelinePreset
  version: number
  stages: StageDefinition[]
}


function preset(presetName: PipelinePreset, stages: StageDefinition[]): PresetDefinition {
  return { preset: presetName, version: PIPELINE_VERSION, stages }
}

const SOURCE: StageDefinition = { kind: 'source_validation', jobType: null, required: true, weight: 1, dependsOn: [], condition: null, configKeys: [] }
const PROBE: StageDefinition = { kind: 'media_probe', jobType: 'media_probe', required: true, weight: 4, dependsOn: ['source_validation'], condition: null, configKeys: [] }
const SCENES: StageDefinition = { kind: 'scene_detection', jobType: 'scene_detect', required: true, weight: 20, dependsOn: ['media_probe'], condition: null, configKeys: ['sceneThreshold', 'minSceneSeconds', 'maxScenes'] }
const FRAMES: StageDefinition = { kind: 'keyframe_extraction', jobType: 'keyframe_extract', required: true, weight: 25, dependsOn: ['scene_detection'], condition: null, configKeys: ['frameCount'] }
const THUMBNAIL: StageDefinition = { kind: 'thumbnail_generation', jobType: 'thumbnail_generate', required: true, weight: 5, dependsOn: ['scene_detection'], condition: null, configKeys: [] }
const AUDIO: StageDefinition = { kind: 'audio_extraction', jobType: 'audio_extract', required: true, weight: 10, dependsOn: ['media_probe'], condition: 'audio_present', configKeys: ['audioStreamIndex'] }
const WAVEFORM: StageDefinition = { kind: 'waveform_generation', jobType: 'waveform_generate', required: true, weight: 5, dependsOn: ['audio_extraction'], condition: 'audio_present', configKeys: ['audioStreamIndex'] }
const MANIFEST: StageDefinition = { kind: 'manifest_assembly', jobType: null, required: true, weight: 1, dependsOn: [], condition: null, configKeys: [] }
const READINESS: StageDefinition = { kind: 'readiness_validation', jobType: null, required: true, weight: 1, dependsOn: ['manifest_assembly'], condition: null, configKeys: [] }

/** Preset catalogue. Required/optional flags are development processing definitions, not subscription tiers. */
export const PRESETS: Readonly<Record<PipelinePreset, PresetDefinition>> = Object.freeze({
  quick_analysis: preset('quick_analysis', [
    SOURCE, PROBE, SCENES, FRAMES, THUMBNAIL, AUDIO,
    { ...MANIFEST, dependsOn: ['keyframe_extraction', 'thumbnail_generation', 'audio_extraction'] },
    READINESS,
  ]),
  full_analysis: preset('full_analysis', [
    SOURCE, PROBE, SCENES, FRAMES, THUMBNAIL, AUDIO,
    { kind: 'scene_thumbnails', jobType: 'keyframe_extract', required: false, weight: 15, dependsOn: ['scene_detection'], condition: null, configKeys: [] },
    WAVEFORM,
    { kind: 'proxy_generation', jobType: 'proxy_generate', required: true, weight: 25, dependsOn: ['media_probe'], condition: null, configKeys: ['audioStreamIndex'] },
    { ...MANIFEST, dependsOn: ['keyframe_extraction', 'thumbnail_generation', 'scene_thumbnails', 'audio_extraction', 'waveform_generation', 'proxy_generation'] },
    READINESS,
  ]),
  audio_preparation: preset('audio_preparation', [
    SOURCE, PROBE,
    { ...AUDIO, weight: 20, condition: null },
    { ...WAVEFORM, weight: 10, dependsOn: ['audio_extraction'], condition: null },
    { ...MANIFEST, dependsOn: ['audio_extraction', 'waveform_generation'] },
    READINESS,
  ]),
})

export const PRESET_LABELS: Readonly<Record<PipelinePreset, string>> = { quick_analysis: 'quick', full_analysis: 'full', audio_preparation: 'audio' }
export function presetDefinition(preset: PipelinePreset): PresetDefinition { return PRESETS[preset] }
export function stageKey(kind: StageKind): string { return kind }
export const INTERNAL_STAGES: ReadonlySet<StageKind> = new Set(['source_validation', 'manifest_assembly', 'readiness_validation'])
/** Canonical definition text. Hashing is a server concern (see server/pipeline/service.ts). */
export function definitionCanonical(definition: PresetDefinition): string {
  return JSON.stringify({ preset: definition.preset, version: definition.version, stages: definition.stages.map((stage) => ({ ...stage, dependsOn: [...stage.dependsOn].sort() })) })
}
export const allowedConfigKeys = (preset: PipelinePreset): Set<keyof PipelineInput> =>
  new Set(PRESETS[preset].stages.flatMap((stage) => stage.configKeys))

export type PipelineInput = z.infer<typeof processingInputSchema>
export const pipelineConfigSchema = processingInputSchema

/** Deterministic per-stage job configuration derived from validated request overrides. */
export function stageInput(kind: StageKind, config: PipelineInput, descriptor: { durationUs?: number; sceneCount?: number } = {}): ProcessingInput {
  const definition = Object.values(PRESETS).flatMap((value) => value.stages).find((stage) => stage.kind === kind)
  if (!definition) return {}
  const input: Record<string, unknown> = {}
  for (const key of definition.configKeys) if (config[key] !== undefined) input[key] = config[key]
  const result = processingInputSchema.parse(input)
  if (kind === 'thumbnail_generation' && descriptor.durationUs && result.timeUs === undefined) result.timeUs = Math.min(Math.floor(descriptor.durationUs / 2), descriptor.durationUs - 1)
  if (kind === 'scene_thumbnails') {
    const scenes = descriptor.sceneCount ?? 12
    result.frameCount = Math.max(1, Math.min(60, scenes))
    delete result.sceneThreshold; delete result.minSceneSeconds; delete result.maxScenes
  }
  return result
}

const RUN_TRANSITIONS: Readonly<Record<PipelineRunState, readonly PipelineRunState[]>> = Object.freeze({
  queued: ['running', 'cancelling', 'cancelled', 'failed'],
  running: ['cancelling', 'completed', 'completed_with_warnings', 'failed'],
  cancelling: ['cancelled'],
  // A cancelled run is terminal for normal execution but explicitly resumable by its owner.
  cancelled: ['running'],
  completed: [], completed_with_warnings: [],
  failed: ['running'],
})
const STAGE_TRANSITIONS: Readonly<Record<PipelineStageState, readonly PipelineStageState[]>> = Object.freeze({
  pending: ['ready', 'skipped', 'cancelled'],
  ready: ['queued', 'skipped', 'cancelled'],
  // A stage job may complete or fail between two scheduler ticks, so queued may reach any
  // terminal state directly; the intermediate running state is not guaranteed to be observed.
  queued: ['running', 'completed', 'failed', 'cancelled'],
  running: ['completed', 'failed', 'cancelled'],
  failed: ['queued', 'ready', 'cancelled'],
  completed: [], skipped: [],
  // A cancelled stage can only be re-entered by an explicit owner resume of the whole run.
  cancelled: ['ready'],
})
export class PipelineTransitionError extends Error {
  constructor(public readonly from: string, public readonly to: string) { super(`INVALID_PIPELINE_TRANSITION:${from}->${to}`); this.name = 'PipelineTransitionError' }
}
export function assertRunTransition(from: PipelineRunState, to: PipelineRunState): void {
  if (from === to) return
  if (!RUN_TRANSITIONS[from].includes(to)) throw new PipelineTransitionError(from, to)
}
export function assertStageTransition(from: PipelineStageState, to: PipelineStageState): void {
  if (from === to) return
  if (!STAGE_TRANSITIONS[from].includes(to)) throw new PipelineTransitionError(from, to)
}
export const runTerminal = (state: PipelineRunState) => ['cancelled', 'completed', 'completed_with_warnings', 'failed'].includes(state)
export const stageTerminal = (state: PipelineStageState) => ['completed', 'skipped', 'cancelled', 'failed'].includes(state)

const streamSchema = z.object({
  index: z.number().int(), type: z.string().nullable(), codec: z.string().nullable(), duration: z.number().nullable(), startTime: z.number().nullable(),
  width: z.number().nullable(), height: z.number().nullable(), frameRate: z.number().nullable(), avgFrameRate: z.string().nullable(), realFrameRate: z.string().nullable(),
  bitrate: z.number().nullable(), sampleRate: z.number().nullable(), channels: z.number().nullable(), rotation: z.number().nullable(),
})
const artifactRefSchema = z.object({
  id: z.string().uuid(), kind: z.enum(['keyframe', 'thumbnail', 'audio', 'waveform', 'proxy']), ordinal: z.number().int().nonnegative(),
  mimeType: z.enum(['image/jpeg', 'audio/wav', 'video/mp4', 'application/json']), size: z.number().int().positive().safe(),
  checksum: z.string().regex(/^[A-Za-z0-9+/]{22}==$/), stageKey: z.string().min(1), metadata: z.record(z.string(), z.unknown()),
})
const sceneSchema = z.object({ id: z.string().min(1), startUs: safeUs, endUs: safeUs, durationUs: safeUs.positive(), method: z.enum(['detected', 'fallback']), score: z.number().min(0).max(1).nullable() })
export const aiTaskSchema = z.enum(['transcription', 'visual_analysis', 'subtitle_generation', 'recap_generation', 'translation', 'dubbing', 'clip_selection'])
export type AiTask = z.infer<typeof aiTaskSchema>
const readinessSchema = z.object({ status: z.enum(['ready', 'blocked']), requires: z.array(z.string()).max(16), missing: z.array(z.string()).max(16) })

export const analysisManifestSchema = z.object({
  version: z.literal(MANIFEST_VERSION), kind: z.literal('media_analysis'), runId: z.string().uuid(),
  preset: pipelinePresetSchema, presetVersion: z.number().int().positive(), generatedAt: z.string(),
  source: z.object({
    assetId: z.string().uuid(), container: z.string().nullable(), durationUs: safeUs.positive(), fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
    videoCodec: z.string().nullable(), audioCodec: z.string().nullable(), width: z.number().nullable(), height: z.number().nullable(),
    frameRate: z.number().nullable(), rotation: z.number().nullable(), streams: z.array(streamSchema).max(128),
    selectedAudioStreamIndex: z.number().int().nonnegative().nullable(), selectedAudioStartUs: safeUs.nullable(),
    sizeBytes: z.number().int().positive().safe(),
  }).strict(),
  config: processingInputSchema,
  scenes: z.array(sceneSchema).max(120).optional(),
  frames: z.array(z.object({ timeUs: safeUs, artifactId: z.string().uuid(), sceneId: z.string().nullable() })).max(120).optional(),
  thumbnails: z.array(z.object({ timeUs: safeUs, artifactId: z.string().uuid() })).max(8).optional(),
  sceneThumbnails: z.array(z.object({ timeUs: safeUs, artifactId: z.string().uuid(), sceneId: z.string().nullable() })).max(60).optional(),
  audio: z.object({ artifactId: z.string().uuid(), sampleRate: z.literal(16000), channels: z.literal(1), durationUs: safeUs.positive(), streamIndex: z.number().int().nonnegative() }).strict().optional(),
  waveform: z.object({ sampleRate: z.literal(16000), samplesPerBucket: z.literal(1600), peaks: z.array(z.number().min(0).max(1)).min(1).max(72000) }).strict().optional(),
  proxy: z.object({
    artifactId: z.string().uuid(), width: z.number().int().positive(), height: z.number().int().positive(), frameRate: z.number().positive().nullable(),
    durationUs: safeUs.positive(), audioCodec: z.string().nullable(), timeline: z.object({ mapping: z.enum(['linear', 'unknown']), speedFactor: z.number().positive(), sourceStartUs: safeUs, sourceDurationUs: safeUs.positive() }).strict(),
  }).strict().optional(),
  artifacts: z.array(artifactRefSchema).max(200),
  integrity: z.object({ algorithm: z.literal('md5-base64'), verified: z.boolean(), artifacts: z.array(z.object({ id: z.string().uuid(), checksum: z.string(), size: z.number().int().positive().safe(), sizeVerified: z.boolean() })).max(200) }).strict(),
  availability: z.object({ requiredComplete: z.boolean(), missingOptional: z.array(stageKindSchema).max(16), warnings: z.array(z.object({ stageKey: z.string().min(1), code: z.string().min(1) })).max(32) }).strict(),
  versions: z.object({ manifest: z.literal(MANIFEST_VERSION), pipeline: z.number().int().positive(), preset: z.number().int().positive(), algorithms: z.record(z.string(), z.number().int().positive()) }).strict(),
  readiness: z.record(aiTaskSchema, readinessSchema),
  partial: z.boolean(),
}).strict().superRefine((manifest, ctx) => {
  const issue = (message: string) => ctx.addIssue({ code: 'custom', message })
  const artifactIds = new Set(manifest.artifacts.map((artifact) => artifact.id))
  let previous = 0
  for (const scene of manifest.scenes ?? []) {
    if (scene.startUs !== previous || scene.endUs > manifest.source.durationUs || scene.endUs - scene.startUs !== scene.durationUs) issue('Invalid scene timeline')
    previous = scene.endUs
  }
  if (manifest.scenes && previous !== manifest.source.durationUs) issue('Incomplete scene timeline')
  if (manifest.scenes && manifest.scenes.length > 1) for (let index = 1; index < manifest.scenes.length; index += 1) if (manifest.scenes[index].startUs !== manifest.scenes[index - 1].endUs) issue('Scene ordering')
  for (const frame of manifest.frames ?? []) {
    if (!artifactIds.has(frame.artifactId)) issue('Frame artifact missing')
    if (frame.timeUs >= manifest.source.durationUs) issue('Frame outside source')
    if (frame.sceneId && !manifest.scenes?.some((scene) => scene.id === frame.sceneId && frame.timeUs >= scene.startUs && frame.timeUs < scene.endUs)) issue('Frame scene mismatch')
  }
  for (const thumbnail of manifest.thumbnails ?? []) if (!artifactIds.has(thumbnail.artifactId) || thumbnail.timeUs >= manifest.source.durationUs) issue('Thumbnail reference invalid')
  for (const thumbnail of manifest.sceneThumbnails ?? []) if (!artifactIds.has(thumbnail.artifactId) || thumbnail.timeUs >= manifest.source.durationUs) issue('Scene thumbnail reference invalid')
  if (manifest.proxy && (!artifactIds.has(manifest.proxy.artifactId) || manifest.artifacts.find((artifact) => artifact.id === manifest.proxy!.artifactId)?.kind !== 'proxy')) issue('Proxy artifact invalid')
  if (manifest.proxy && Math.abs(manifest.proxy.durationUs - manifest.proxy.timeline.sourceDurationUs) > Math.max(500_000, manifest.proxy.timeline.sourceDurationUs * 0.1)) issue('Proxy timeline mismatch')
  if (manifest.proxy && Math.abs(manifest.proxy.timeline.speedFactor - 1) > 0.001) issue('Unexpected proxy speed factor')
  if (manifest.integrity.artifacts.length !== manifest.artifacts.length) issue('Integrity coverage mismatch')
  for (const artifact of manifest.integrity.artifacts) if (!artifactIds.has(artifact.id)) issue('Integrity artifact unknown')
  if (manifest.partial === manifest.availability.requiredComplete) issue(manifest.partial ? 'Partial manifest cannot be required-complete' : 'Complete manifest must satisfy required artifacts')
  if (manifest.audio && manifest.source.selectedAudioStreamIndex === null) issue('Audio artifact without selected stream')
  if (manifest.audio && !manifest.artifacts.some((artifact) => artifact.id === manifest.audio!.artifactId && artifact.kind === 'audio')) issue('Audio artifact invalid')
})
export type AnalysisManifest = z.infer<typeof analysisManifestSchema>

export const pipelineStageDtoSchema = z.object({
  key: z.string().min(1), kind: stageKindSchema, ordinal: z.number().int().nonnegative(), required: z.boolean(), weight: z.number().int().positive(),
  state: pipelineStageStateSchema, jobId: z.string().uuid().nullable(), jobType: z.string().nullable(), progress: z.number().int().min(0).max(100).nullable(),
  indeterminate: z.boolean(), errorCode: z.string().nullable(), retryable: z.boolean(), dependsOn: z.array(z.string()),
  startedAt: z.string().nullable(), completedAt: z.string().nullable(), durationMs: z.number().int().nonnegative().nullable(),
})
export type PipelineStageDto = z.infer<typeof pipelineStageDtoSchema>
export const pipelineRunDtoSchema = z.object({
  id: z.string().uuid(), projectId: z.string().uuid(), assetId: z.string().uuid(), preset: pipelinePresetSchema, presetVersion: z.number().int().positive(),
  state: pipelineRunStateSchema, progress: z.number().int().min(0).max(100), currentStage: z.string().nullable(), indeterminate: z.boolean(),
  projectTitle: z.string(), sourceName: z.string(), requiredStages: z.array(z.string()), optionalStages: z.array(z.string()),
  counts: z.object({ total: z.number().int().nonnegative(), pending: z.number().int().nonnegative(), ready: z.number().int().nonnegative(), queued: z.number().int().nonnegative(), running: z.number().int().nonnegative(), completed: z.number().int().nonnegative(), failed: z.number().int().nonnegative(), skipped: z.number().int().nonnegative(), cancelled: z.number().int().nonnegative() }),
  config: processingInputSchema, createdAt: z.string(), startedAt: z.string().nullable(), completedAt: z.string().nullable(), cancelRequestedAt: z.string().nullable(),
  elapsedMs: z.number().int().nonnegative().nullable(), estimatedRemainingMs: z.number().int().nonnegative().nullable(),
  failure: z.object({ code: z.string(), retryable: z.boolean() }).nullable(),
  manifestId: z.string().uuid().nullable(), reusedFromRunId: z.string().uuid().nullable(), stageCount: z.number().int().positive(),
})
export type PipelineRunDto = z.infer<typeof pipelineRunDtoSchema>
export const pipelineDetailSchema = pipelineRunDtoSchema.extend({ stages: z.array(pipelineStageDtoSchema) })
export type PipelineDetailDto = z.infer<typeof pipelineDetailSchema>
export const pipelineEnvelopeSchema = z.object({ run: pipelineRunDtoSchema, replayed: z.boolean().optional() })
export const pipelineListSchema = z.object({ runs: z.array(pipelineRunDtoSchema), total: z.number().int().nonnegative(), page: z.number().int().positive(), pageSize: z.number().int().positive(), concurrency: z.number().int().positive() })
export const pipelineEventSchema = z.object({ id: z.number().int(), runId: z.string().uuid(), stageKey: z.string().nullable(), type: z.string(), detail: z.record(z.string(), z.unknown()).nullable(), createdAt: z.string() })
export const pipelineHistorySchema = z.object({ runId: z.string().uuid(), events: z.array(pipelineEventSchema) })
export const pipelineManifestEnvelopeSchema = z.object({ run: pipelineRunDtoSchema, manifest: analysisManifestSchema.nullable() })
export const pipelinePresetSummarySchema = z.object({ preset: pipelinePresetSchema, version: z.number().int().positive(), requiredStages: z.array(stageKindSchema), optionalStages: z.array(stageKindSchema), stages: z.array(z.object({ kind: stageKindSchema, required: z.boolean(), weight: z.number().int().positive(), dependsOn: z.array(stageKindSchema), conditional: z.boolean() })) })
export const pipelineCatalogueSchema = z.object({ presets: z.array(pipelinePresetSummarySchema), limits: z.object({ maxActivePipelines: z.number().int().positive(), maxQueuedPipelines: z.number().int().positive(), concurrency: z.number().int().positive(), maxDurationSeconds: z.number().int().positive(), maxInputBytes: z.number().int().positive() }) })
export type PipelineCatalogue = z.infer<typeof pipelineCatalogueSchema>

export const pipelineListQuerySchema = z.object({ page: z.coerce.number().int().min(1).max(100000).default(1), pageSize: z.coerce.number().int().min(1).max(50).default(10), scope: z.enum(['account', 'project']).default('project'), state: z.enum(['active', 'terminal', 'all']).default('all') }).strict()
export const pipelineCreateSchema = z.object({ assetId: z.string().uuid().transform((value) => value.toLowerCase()), preset: pipelinePresetSchema, config: pipelineConfigSchema.optional() }).strict()
export const rerunStageSchema = z.object({ stage: stageKindSchema.optional() }).strict()
export const relinkSchema = z.object({ stages: z.array(z.string().min(1).max(40)).max(16) }).strict()

/**
 * Canonical uploaded-bytes identity. Only immutable upload facts participate: the asset id, pinned
 * final ETag, size, checksum and declared media type. Probing *writes* duration/dimensions onto the
 * asset row, so including them here would make a source look replaced as soon as it was analysed.
 */
export function assetCanonical(asset: { id: string; finalEtag: string | null; size: number | bigint; checksum: string | null; mediaType: string }): string {
  return JSON.stringify({ id: asset.id, etag: asset.finalEtag, size: Number(asset.size), checksum: asset.checksum, mediaType: asset.mediaType })
}
export function configCanonical(preset: PipelinePreset, config: PipelineInput, algorithms: Algorithms): string {
  return JSON.stringify({ preset, version: PRESETS[preset].version, config: Object.entries(config).sort(), algorithms })
}
export type Algorithms = Record<StageKind, number>
export const algorithms = (): Algorithms => ({ ...ALGORITHM_VERSIONS })

/** Analyse preset readiness against present artifacts. Never invents AI results or confidence. */
export function readinessReport(input: { durationUs: number; scenes: boolean; frames: boolean; audio: boolean; waveform: boolean; proxy: boolean }): Record<AiTask, z.infer<typeof readinessSchema>> {
  const entry = (requires: string[], present: boolean[]) => {
    const missing = requires.filter((_, index) => !present[index])
    return { status: missing.length ? 'blocked' as const : 'ready' as const, requires, missing }
  }
  const audio = entry(['verified_duration', 'audio_stream', 'audio_artifact'], [input.durationUs > 0, input.audio, input.audio])
  const visual = entry(['verified_duration', 'scenes', 'representative_frames'], [input.durationUs > 0, input.scenes, input.frames])
  return {
    transcription: audio,
    visual_analysis: visual,
    subtitle_generation: entry(['verified_duration', 'audio_artifact', 'scenes'], [input.durationUs > 0, input.audio, input.scenes]),
    recap_generation: entry(['verified_duration', 'scenes', 'representative_frames'], [input.durationUs > 0, input.scenes, input.frames]),
    translation: entry(['verified_duration', 'audio_artifact', 'scenes'], [input.durationUs > 0, input.audio, input.scenes]),
    dubbing: entry(['verified_duration', 'audio_artifact', 'waveform'], [input.durationUs > 0, input.audio, input.waveform]),
    clip_selection: entry(['verified_duration', 'scenes', 'proxy'], [input.durationUs > 0, input.scenes, input.proxy]),
  }
}
