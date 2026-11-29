import { describe, expect, it } from 'vitest'
import {
  ALGORITHM_VERSIONS, PRESETS, analysisManifestSchema, assertRunTransition, assertStageTransition, assetCanonical,
  configCanonical, algorithms, definitionCanonical, readinessReport, stageInput,
  type AnalysisManifest, type PipelineRunState, type StageKind,
} from '../../shared/pipeline.js'

const artifact = (kind: 'keyframe' | 'thumbnail' | 'audio' | 'waveform' | 'proxy', ordinal: number, id: string) => ({ id, kind, ordinal, mimeType: kind === 'audio' ? 'audio/wav' as const : kind === 'proxy' ? 'video/mp4' as const : 'image/jpeg' as const, size: 1024, checksum: 'AAAAAAAAAAAAAAAAAAAAAA==', stageKey: 'stage', metadata: {} })
const uuid = (value: number) => `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`

function manifest(overrides: Partial<AnalysisManifest> = {}): AnalysisManifest {
  return {
    version: 2, kind: 'media_analysis', runId: uuid(1), preset: 'quick_analysis', presetVersion: 1, generatedAt: new Date().toISOString(),
    source: { assetId: uuid(2), container: 'mov,mp4', durationUs: 6_000_000, fingerprint: 'a'.repeat(64), videoCodec: 'h264', audioCodec: 'aac', width: 320, height: 180, frameRate: 12, rotation: null, streams: [], selectedAudioStreamIndex: 1, selectedAudioStartUs: 0, sizeBytes: 4096 },
    config: {}, artifacts: [], integrity: { algorithm: 'md5-base64', verified: true, artifacts: [] },
    availability: { requiredComplete: true, missingOptional: [], warnings: [] },
    versions: { manifest: 2, pipeline: 1, preset: 1, algorithms: { ...ALGORITHM_VERSIONS } },
    readiness: readinessReport({ durationUs: 6_000_000, scenes: false, frames: false, audio: false, waveform: false, proxy: false }), partial: false,
    ...overrides,
  }
}

describe('pipeline preset definitions', () => {
  it('declares explicit dependencies that are acyclic and reference declared stages', () => {
    for (const definition of Object.values(PRESETS)) {
      const kinds = definition.stages.map((stage) => stage.kind)
      expect(new Set(kinds).size).toBe(kinds.length)
      for (const stage of definition.stages) for (const dependency of stage.dependsOn) {
        expect(kinds).toContain(dependency)
        expect(kinds.indexOf(dependency)).toBeLessThan(kinds.indexOf(stage.kind))
      }
    }
  })

  it('orders scene-dependent and audio-dependent work behind its real prerequisite', () => {
    const quick = new Map(PRESETS.quick_analysis.stages.map((stage) => [stage.kind, stage.dependsOn]))
    expect(quick.get('scene_detection')).toEqual(['media_probe'])
    expect(quick.get('keyframe_extraction')).toEqual(['scene_detection'])
    expect(quick.get('thumbnail_generation')).toEqual(['scene_detection'])
    expect(quick.get('audio_extraction')).toEqual(['media_probe'])
    expect(quick.get('readiness_validation')).toEqual(['manifest_assembly'])
    const full = new Map(PRESETS.full_analysis.stages.map((stage) => [stage.kind, stage.dependsOn]))
    expect(full.get('proxy_generation')).toEqual(['media_probe'])
    expect(full.get('waveform_generation')).toEqual(['audio_extraction'])
    const audio = PRESETS.audio_preparation.stages.map((stage) => stage.kind)
    expect(audio).not.toContain('scene_detection')
    expect(audio).not.toContain('proxy_generation')
    expect(audio).toContain('waveform_generation')
  })

  it('marks scene thumbnails optional and never omits a required stage', () => {
    const optional = PRESETS.full_analysis.stages.filter((stage) => !stage.required).map((stage) => stage.kind)
    expect(optional).toEqual(['scene_thumbnails'])
    for (const definition of Object.values(PRESETS)) {
      for (const kind of ['source_validation', 'media_probe', 'manifest_assembly', 'readiness_validation'] as StageKind[]) expect(definition.stages.find((stage) => stage.kind === kind)?.required).toBe(true)
    }
  })

  it('derives version-specific configuration checksums and per-stage job inputs', () => {
    expect(definitionCanonical(PRESETS.quick_analysis)).toContain('"preset":"quick_analysis"')
    expect(definitionCanonical(PRESETS.quick_analysis)).not.toBe(definitionCanonical(PRESETS.full_analysis))
    expect(stageInput('scene_detection', { sceneThreshold: 0.4, frameCount: 4 })).toEqual({ sceneThreshold: 0.4 })
    expect(stageInput('keyframe_extraction', { frameCount: 4 })).toEqual({ frameCount: 4 })
    expect(stageInput('scene_thumbnails', { frameCount: 3 }, { sceneCount: 7 })).toEqual({ frameCount: 7 })
    expect(stageInput('thumbnail_generation', {}, { durationUs: 4_000_000 })).toEqual({ timeUs: 2_000_000 })
    expect(configCanonical('quick_analysis', {}, algorithms())).not.toBe(configCanonical('quick_analysis', { frameCount: 4 }, algorithms()))
    expect(configCanonical('quick_analysis', {}, algorithms())).not.toBe(configCanonical('quick_analysis', {}, { ...ALGORITHM_VERSIONS, scene_detection: 2 }))
  })

  it('captures source identity so a replaced upload cannot reuse old artifacts', () => {
    const base = { id: uuid(3), finalEtag: 'etag-a', size: 100, checksum: 'AAAAAAAAAAAAAAAAAAAAAA==', mediaType: 'video' }
    expect(assetCanonical(base)).toBe(assetCanonical({ ...base }))
    expect(assetCanonical(base)).not.toBe(assetCanonical({ ...base, finalEtag: 'etag-b' }))
    expect(assetCanonical(base)).not.toBe(assetCanonical({ ...base, checksum: 'BBBBBBBBBBBBBBBBBBBBBB==' }))
    expect(assetCanonical(base)).not.toBe(assetCanonical({ ...base, size: '101' }))
    // Probe-written media properties must not look like a replaced upload.
    expect(assetCanonical(base)).toBe(assetCanonical({ ...base, duration: 12 }))
  })
})

describe('pipeline state machine', () => {
  it('allows only declared run transitions and keeps terminal states terminal', () => {
    for (const [from, allowed] of Object.entries({ queued: ['running', 'cancelling', 'cancelled', 'failed'], running: ['cancelling', 'completed', 'completed_with_warnings', 'failed'], cancelling: ['cancelled'], cancelled: ['running'], completed: [], completed_with_warnings: [], failed: ['running'] }) as [PipelineRunState, PipelineRunState[]][]) {
      for (const to of ['queued', 'running', 'cancelling', 'cancelled', 'completed', 'completed_with_warnings', 'failed'] as PipelineRunState[]) {
        if (to === from) expect(() => assertRunTransition(from, to)).not.toThrow()
        else if (allowed.includes(to)) expect(() => assertRunTransition(from, to)).not.toThrow()
        else expect(() => assertRunTransition(from, to)).toThrow(/INVALID_PIPELINE_TRANSITION/)
      }
    }
  })

  it('never lets a completed stage restart or a pending stage jump to running', () => {
    expect(() => assertStageTransition('completed', 'running')).toThrow(/INVALID_PIPELINE_TRANSITION/)
    expect(() => assertStageTransition('pending', 'running')).toThrow(/INVALID_PIPELINE_TRANSITION/)
    expect(() => assertStageTransition('ready', 'queued')).not.toThrow()
    expect(() => assertStageTransition('failed', 'ready')).not.toThrow()
  })
})

describe('analysis manifest validation', () => {
  it('accepts a well-formed manifest and reports ready AI tasks from real artifacts only', () => {
    const audio = artifact('audio', 0, uuid(10)), proxy = artifact('proxy', 0, uuid(11))
    const value = manifest({
      artifacts: [audio, proxy], integrity: { algorithm: 'md5-base64', verified: true, artifacts: [{ id: audio.id, checksum: audio.checksum, size: audio.size, sizeVerified: true }, { id: proxy.id, checksum: proxy.checksum, size: proxy.size, sizeVerified: true }] },
      audio: { artifactId: audio.id, sampleRate: 16000, channels: 1, durationUs: 6_000_000, streamIndex: 1 },
      proxy: { artifactId: proxy.id, width: 320, height: 180, frameRate: 12, durationUs: 6_000_000, audioCodec: 'aac', timeline: { mapping: 'linear', speedFactor: 1, sourceStartUs: 0, sourceDurationUs: 6_000_000 } },
      readiness: readinessReport({ durationUs: 6_000_000, scenes: true, frames: true, audio: true, waveform: true, proxy: true }),
    })
    expect(analysisManifestSchema.safeParse(value).success).toBe(true)
    expect(value.readiness.transcription.status).toBe('ready')
    expect(value.readiness.clip_selection.status).toBe('ready')
  })

  it('rejects gaps, unordered scenes, dangling frame references and false partial claims', () => {
    const frame = artifact('keyframe', 0, uuid(20))
    const scenes = [{ id: 'scene-0001', startUs: 0, endUs: 2_000_000, durationUs: 2_000_000, method: 'detected' as const, score: null }, { id: 'scene-0002', startUs: 3_000_000, endUs: 6_000_000, durationUs: 3_000_000, method: 'detected' as const, score: null }]
    const base = { artifacts: [frame], integrity: { algorithm: 'md5-base64' as const, verified: true, artifacts: [{ id: frame.id, checksum: frame.checksum, size: frame.size, sizeVerified: true }] } }
    expect(analysisManifestSchema.safeParse(manifest({ ...base, scenes })).success).toBe(false)
    expect(analysisManifestSchema.safeParse(manifest({ ...base, frames: [{ timeUs: 1_000_000, artifactId: uuid(99), sceneId: null }] })).success).toBe(false)
    expect(analysisManifestSchema.safeParse(manifest({ ...base, frames: [{ timeUs: 1_000_000, artifactId: frame.id, sceneId: 'scene-0002' }] })).success).toBe(false)
    expect(analysisManifestSchema.safeParse(manifest({ partial: true })).success).toBe(false)
    expect(analysisManifestSchema.safeParse(manifest({ availability: { requiredComplete: false, missingOptional: ['scene_thumbnails'], warnings: [] } })).success).toBe(false)
    expect(analysisManifestSchema.safeParse(manifest({ partial: true, availability: { requiredComplete: false, missingOptional: ['scene_thumbnails'], warnings: [] } })).success).toBe(true)
  })

  it('refuses to mark readiness ready without the artifact it requires', () => {
    const report = readinessReport({ durationUs: 6_000_000, scenes: true, frames: false, audio: false, waveform: false, proxy: false })
    expect(report.transcription).toEqual({ status: 'blocked', requires: ['verified_duration', 'audio_stream', 'audio_artifact'], missing: ['audio_stream', 'audio_artifact'] })
    expect(report.visual_analysis.status).toBe('blocked')
    expect(report.recap_generation.status).toBe('blocked')
    expect(report.clip_selection.status).toBe('blocked')
  })
})
