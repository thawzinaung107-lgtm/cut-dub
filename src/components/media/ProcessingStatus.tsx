import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { MediaApiError, mediaErrorCode, type Asset } from '../../lib/media'
import { processingApi, type ProcessingJob, type ProcessingType } from '../../lib/processing'

const active = (job: ProcessingJob) => ['queued', 'running', 'cancelling'].includes(job.status)
type Operation = 'probe' | 'retry' | 'cancel' | 'inspect' | 'generate'
export interface ProcessingState { jobs: Record<string, ProcessingJob>; byType: Record<string, ProcessingJob>; results: Record<string, Record<string, unknown>>; busy: string | null; error: string; loaded: boolean; run: (assetId: string, operation: Operation, type?: ProcessingType) => void }
interface PollState { jobs: Record<string, ProcessingJob>; byType: Record<string, ProcessingJob>; results: Record<string, Record<string, unknown>>; busy: string | null; error: string; loaded: boolean }
export function useProcessingJobs(projectId: string) {
  const [state, setState] = useState<PollState>({ jobs: {}, byType: {}, results: {}, busy: null, error: '', loaded: false })
  const control = useRef<{ run: (assetId: string, operation: Operation, type?: ProcessingType) => void } | null>(null)
  useEffect(() => {
    let disposed = false
    let stopped = false
    let running = false
    let failures = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    let controller: AbortController | undefined
    let jobs: Record<string, ProcessingJob> = {}
    let byType: Record<string, ProcessingJob> = {}
    let results: Record<string, Record<string, unknown>> = {}
    let pending: { assetId: string; operation: Operation; type: ProcessingType } | undefined
    const submissionKeys = new Map<string, string>()
    const publish = (update: Partial<PollState>) => { if (!disposed) setState((previous) => ({ ...previous, ...update })) }
    const merge = (job: ProcessingJob) => {
      const key = `${job.assetId}:${job.type}`
      const previous = byType[key]
      if (!previous || previous.id === job.id || previous.createdAt < job.createdAt || (previous.createdAt === job.createdAt && previous.id < job.id)) {
        byType = { ...byType, [key]: job }
        if (job.type === 'media_probe') jobs = { ...jobs, [job.assetId]: job }
      }
    }
    const schedule = (delay: number) => {
      if (disposed || stopped || document.hidden) return
      clearTimeout(timer)
      timer = setTimeout(() => void tick(), delay)
    }
    const tick = async () => {
      if (disposed || stopped || running || document.hidden) return
      running = true
      controller = new AbortController()
      const signal = controller.signal
      const operation = pending
      pending = undefined
      try {
        if (operation) {
          const job = byType[`${operation.assetId}:${operation.type}`]
          const submissionKey = `${operation.assetId}:${operation.type}`
          const key = submissionKeys.get(submissionKey) ?? crypto.randomUUID()
          if (operation.operation === 'probe' || operation.operation === 'generate') submissionKeys.set(submissionKey, key)
          const response = operation.operation === 'probe' || operation.operation === 'generate' ? await processingApi.create(projectId, operation.assetId, signal, key, operation.type)
            : job && operation.operation === 'retry' ? await processingApi.retry(job.id, signal)
              : job && operation.operation === 'cancel' ? await processingApi.cancel(job.id, signal)
                : job ? await processingApi.results(job.id, signal) : null
          if (response) {
            merge(response.job)
            if (operation.operation === 'probe' || operation.operation === 'generate') submissionKeys.delete(submissionKey)
            if (operation.operation === 'inspect' && 'result' in response && response.result && typeof response.result === 'object' && !Array.isArray(response.result)) results = { ...results, [response.job.id]: response.result as Record<string, unknown> }
          }
        } else {
          let page = 1
          let count = 0
          do {
            const listing = await processingApi.list(projectId, signal, page)
            for (const job of listing.jobs) merge(job)
            count += listing.jobs.length
            if (!listing.jobs.length || count >= listing.total) break
            page += 1
          } while (page <= 10)
        }
        if (signal.aborted) return
        failures = 0
        publish({ jobs, byType, results, busy: null, error: '', loaded: true })
      } catch (error) {
        if (signal.aborted) return
        failures += 1
        if (operation && (operation.operation === 'probe' || operation.operation === 'generate') && error instanceof MediaApiError && error.status >= 400 && error.status < 500 && ![408, 429].includes(error.status)) submissionKeys.delete(`${operation.assetId}:${operation.type}`)
        stopped = error instanceof MediaApiError && [401, 403].includes(error.status)
        publish({ error: mediaErrorCode(error), busy: null })
      } finally {
        running = false
        if (!disposed) {
          if (pending) schedule(0)
          else schedule(failures ? Math.min(10000, 2000 * 2 ** failures) : Object.values(byType).some(active) ? 2000 : 10000)
        }
      }
    }
    control.current = { run: (assetId, operation, type = 'media_probe') => {
      if (disposed || stopped || pending) return
      pending = { assetId, operation, type }
      publish({ busy: assetId, error: '' })
      schedule(0)
    } }
    const visibility = () => {
      clearTimeout(timer)
      if (!document.hidden) schedule(0)
      // Let an in-flight mutation settle; no further background polls are scheduled.
    }
    document.addEventListener('visibilitychange', visibility)
    schedule(0)
    return () => {
      disposed = true
      clearTimeout(timer)
      controller?.abort()
      control.current = null
      document.removeEventListener('visibilitychange', visibility)
    }
  }, [projectId])
  const run = useCallback((assetId: string, operation: Operation, type?: ProcessingType) => control.current?.run(assetId, operation, type), [])
  return { ...state, run }
}

function metadataRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}
export default function ProcessingStatus({ asset, processing }: { asset: Asset; processing: ProcessingState }) {
  const { t, i18n } = useTranslation('media')
  const job = processing.jobs[asset.id]
  const [inspecting, setInspecting] = useState(false)
  const completed = metadataRecord(job?.outputMetadata)?.probe ?? asset.codecMetadata?.probe
  const metadata = metadataRecord(completed)
  const status = job?.status ?? (metadata ? 'completed' : 'unprobed')
  const busy = processing.busy !== null
  const number = (value: number) => new Intl.NumberFormat(i18n.language === 'my' ? 'my-MM' : 'en', { maximumFractionDigits: 2 }).format(value)
  const fields = metadata ? ['format', 'duration', 'size', 'videoCodec', 'audioCodec', 'width', 'height', 'frameRate', 'bitrate', 'sampleRate', 'channels', 'rotation', 'streams'].flatMap((key) => {
    const value = metadata[key]
    const text = key === 'streams' && Array.isArray(value) ? number(value.length) : typeof value === 'number' && Number.isFinite(value) ? number(value) : typeof value === 'string' ? value : null
    return text === null ? [] : [{ key, text }]
  }) : []
  return <section className="media-processing" data-testid={`processing-${asset.id}`} data-status={status} aria-label={t('processing.title')}>
    <p className="media-processing-status" role="status">{t(`processing.status.${status}`)}{job && active(job) ? ` · ${number(job.progress)}%` : ''}</p>
    {job && active(job) && <progress max={100} value={job.progress} aria-label={t('processing.progress')} />}
    {job?.status === 'failed' && <p className="media-error">{t(`processing.errors.${job.errorCode}`, { defaultValue: t('processing.errors.REQUEST_FAILED') })}</p>}
    <div className="media-actions">
      {!job && !metadata && <button type="button" className="media-button" disabled={busy || !processing.loaded} onClick={() => processing.run(asset.id, 'probe')}>{t('processing.probe')}</button>}
      {(job || metadata) && <button type="button" className="media-button" disabled={busy} aria-expanded={inspecting} onClick={() => { setInspecting(!inspecting); if (!inspecting && job?.status === 'completed') processing.run(asset.id, 'inspect') }}>{t('processing.inspect')}</button>}
      {job?.status === 'failed' && job.retryable && <button type="button" className="media-button" disabled={busy} onClick={() => processing.run(asset.id, 'retry')}>{t('processing.retry')}</button>}
      {job && ['queued', 'running', 'cancelling'].includes(job.status) && <button type="button" className="media-button" disabled={busy || job.status === 'cancelling'} onClick={() => processing.run(asset.id, 'cancel')}>{t(job.status === 'cancelling' ? 'processing.cancelling' : 'processing.cancel')}</button>}
      {job?.status === 'cancelled' && <button type="button" className="media-button" disabled={busy} onClick={() => processing.run(asset.id, 'probe')}>{t('processing.probe')}</button>}
    </div>
    {inspecting && <div className="media-processing-details">
      {job && <p>{t('processing.attempts', { count: job.attemptCount, max: job.maxAttempts })}</p>}
      {fields.length > 0 ? <><p>{t('processing.verified')}</p><dl>{fields.map(({ key, text }) => <div key={key}><dt>{t(`processing.metadata.${key}`)}</dt><dd>{text}</dd></div>)}</dl></> : <p>{t('processing.noMetadata')}</p>}
    </div>}
  </section>
}
