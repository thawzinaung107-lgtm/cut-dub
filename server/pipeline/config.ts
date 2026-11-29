import { getProcessingConfig, type ProcessingConfig } from '../processing/config.js'

export interface PipelineConfig {
  processing: ProcessingConfig
  /** The Postgres partial unique index enforces one active run per owner; keep this equal to that invariant. */
  maxActiveRunsPerOwner: number
  /** Bounded global admission: refuse new runs beyond this many queued+running pipelines. */
  maxQueuedRuns: number
  /** Heavy FFmpeg stage jobs kept active per worker; the processing queue stays single-concurrency. */
  heavyConcurrency: number
  /** Minimum measured completed stages before reporting an estimated remaining time. */
  etaMinimumSamples: number
  progressPollMs: number
}

function integer(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]
  if (raw === undefined) return fallback
  const value = Number(raw)
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < min || value > max) throw new Error(`Invalid pipeline configuration: ${name}`)
  return value
}

export function getPipelineConfig(env: NodeJS.ProcessEnv = process.env): PipelineConfig {
  return {
    processing: getProcessingConfig(env),
    // One active pipeline per owner mirrors the processing_jobs active-owner invariant.
    maxActiveRunsPerOwner: 1,
    maxQueuedRuns: integer(env, 'PROCESSING_PIPELINE_MAX_QUEUED', 32, 1, 512),
    heavyConcurrency: integer(env, 'PROCESSING_PIPELINE_HEAVY_CONCURRENCY', 1, 1, 4),
    etaMinimumSamples: 2,
    progressPollMs: integer(env, 'PROCESSING_PIPELINE_PROGRESS_POLL_MS', 1000, 250, 10000),
  }
}
