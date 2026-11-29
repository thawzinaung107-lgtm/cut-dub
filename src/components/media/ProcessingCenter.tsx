import '../../lib/mediaLocale'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { MediaApiError, mediaErrorCode } from '../../lib/media'
import { pipelineActive, pipelineApi, type PipelineRunDto } from '../../lib/pipeline'
import './pipeline.css'

type Filter = 'all' | 'active' | 'terminal'
const pageSize = 10
const seconds = (ms: number | null, language: string) => ms === null ? '—' : new Intl.NumberFormat(language === 'my' ? 'my-MM' : 'en', { maximumFractionDigits: 0 }).format(Math.ceil(ms / 1000))

export interface ProcessingCenterProps { projectId?: string; onOpenProject: (id: string) => void }
export default function ProcessingCenter({ projectId, onOpenProject }: ProcessingCenterProps) {
  const { t, i18n } = useTranslation('media')
  const [filter, setFilter] = useState<Filter>('all')
  const [runs, setRuns] = useState<PipelineRunDto[]>([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const life = useRef<AbortController | null>(null)
  const load = useCallback(async (target: number, state: Filter, signal: AbortSignal) => {
    setLoading(true)
    try {
      const scope = projectId ? { projectId } : {}
      const listing = await pipelineApi.list(scope, state === 'all' ? 'all' : state, target, signal)
      if (signal.aborted) return
      setRuns(listing.runs); setTotal(listing.total); setPage(listing.page); setError('')
    } catch (failure) { if (!signal.aborted) setError(mediaErrorCode(failure)) }
    finally { if (!signal.aborted) setLoading(false) }
  }, [projectId])
  useEffect(() => {
    const controller = new AbortController()
    life.current = controller
    void load(1, filter, controller.signal)
    return () => controller.abort()
  }, [load, filter])
  useEffect(() => {
    if (!runs.some((run) => pipelineActive(run.state))) return
    const controller = new AbortController()
    const timer = window.setTimeout(() => { if (!document.hidden) void load(page, filter, controller.signal) }, 4000)
    const visibility = () => { if (!document.hidden) void load(page, filter, controller.signal) }
    document.addEventListener('visibilitychange', visibility)
    return () => { controller.abort(); window.clearTimeout(timer); document.removeEventListener('visibilitychange', visibility) }
  }, [runs, page, filter, load])
  async function act(run: PipelineRunDto, operation: 'cancel' | 'retry' | 'resume') {
    if (busy) return
    setBusy(run.id); setError('')
    const controller = new AbortController()
    try { if (operation === 'cancel') await pipelineApi.cancel(run.id, controller.signal); else if (operation === 'retry') await pipelineApi.retry(run.id, controller.signal); else await pipelineApi.resume(run.id, controller.signal); await load(page, filter, controller.signal) }
    catch (failure) { if (!controller.signal.aborted) setError(mediaErrorCode(failure)) }
    finally { setBusy(null); controller.abort() }
  }
  const [manifest, setManifest] = useState<{ runId: string; source: { durationUs: number }; scenes?: unknown[]; artifacts: unknown[]; readiness: Record<string, { status: string }> } | null>(null)
  async function inspect(run: PipelineRunDto) {
    if (selected === run.id) { setSelected(null); setManifest(null); return }
    setSelected(run.id); setManifest(null)
    const controller = new AbortController()
    try {
      const result = await pipelineApi.manifest(run.id, controller.signal)
      if (controller.signal.aborted || !result.manifest) return
      setManifest({ runId: result.manifest.runId, source: { durationUs: result.manifest.source.durationUs }, scenes: result.manifest.scenes, artifacts: result.manifest.artifacts, readiness: result.manifest.readiness })
    } catch (failure) { if (!controller.signal.aborted) setError(failure instanceof MediaApiError && failure.code === 'NETWORK_ERROR' ? 'NETWORK_ERROR' : mediaErrorCode(failure)) }
  }
  const pages = Math.max(1, Math.ceil(total / pageSize))
  return <section className="processing-center" aria-label={t('pipeline.center.title')}>
    <header className="processing-center-header"><div><h2>{t('pipeline.center.title')}</h2><p>{t(projectId ? 'pipeline.center.projectScope' : 'pipeline.center.accountScope')}</p></div><div role="group" aria-label={t('pipeline.center.filter')} className="processing-center-filters">{(['all', 'active', 'terminal'] as const).map((value) => <button key={value} type="button" className="media-button" aria-pressed={filter === value} onClick={() => { setFilter(value); setPage(1) }}>{t(`pipeline.center.filters.${value}`)}</button>)}</div></header>
    {error && <p role="alert" className="media-error">{t(`processing.errors.${error}`, { defaultValue: t('pipeline.errors.REQUEST_FAILED') })}</p>}
    {loading && runs.length === 0 && <p role="status">{t('pipeline.center.loading')}</p>}
    {!loading && runs.length === 0 && <p className="media-note">{t('pipeline.center.empty')}</p>}
    <ul className="processing-center-list">
      {runs.map((run) => <li key={run.id} data-state={run.state} data-testid={`pipeline-run-${run.id}`}>
        <div className="processing-center-summary">
          <div className="processing-center-source"><strong title={run.sourceName}>{run.sourceName}</strong><button type="button" className="media-button processing-center-project" onClick={() => onOpenProject(run.projectId)}>{run.projectTitle}</button></div>
          <span className={`processing-center-state is-${run.state}`}>{t(`pipeline.state.${run.state}`)}</span>
          <span className="processing-center-stage">{run.currentStage ? t(`pipeline.stages.${run.currentStage}`) : t(`pipeline.stageState.${run.counts.completed === run.stageCount ? 'completed' : 'pending'}`)}</span>
          <span className="processing-center-elapsed">{t('pipeline.center.elapsed', { seconds: seconds(run.elapsedMs, i18n.language) })}</span>
          <span className="processing-center-progress"><progress max={100} value={run.progress} aria-label={t('pipeline.progress')} />{run.progress}%</span>
          <div className="media-actions">
            {run.state === 'failed' && <button type="button" className="media-button" disabled={busy === run.id} onClick={() => void act(run, 'retry')}>{t('pipeline.retry')}</button>}
            {run.state === 'cancelled' && <button type="button" className="media-button" disabled={busy === run.id} onClick={() => void act(run, 'resume')}>{t('pipeline.resume')}</button>}
            {pipelineActive(run.state) && <button type="button" className="media-button" disabled={busy === run.id || run.state === 'cancelling'} onClick={() => void act(run, 'cancel')}>{t('pipeline.cancel')}</button>}
            {run.manifestId && <button type="button" className="media-button" aria-expanded={selected === run.id} onClick={() => void inspect(run)}>{t('pipeline.center.result')}</button>}
          </div>
        </div>
        {run.failure && <p className="media-error" role="alert">{t(`pipeline.errors.${run.failure.code}`, { defaultValue: t('pipeline.errors.REQUEST_FAILED') })}</p>}
        {selected === run.id && <div className="processing-center-result" role="region" aria-label={t('pipeline.center.result')}>{manifest ? <dl><div><dt>{t('pipeline.manifest.duration')}</dt><dd>{new Intl.NumberFormat(i18n.language === 'my' ? 'my-MM' : 'en', { maximumFractionDigits: 2 }).format(manifest.source.durationUs / 1_000_000)}</dd></div><div><dt>{t('pipeline.manifest.scenes')}</dt><dd>{manifest.scenes?.length ?? 0}</dd></div><div><dt>{t('pipeline.manifest.artifacts')}</dt><dd>{manifest.artifacts.length}</dd></div></dl> : <p role="status">{t('pipeline.center.loadingResult')}</p>}{manifest && <ul className="processing-center-readiness">{Object.entries(manifest.readiness).map(([task, value]) => <li key={task} data-ready={value.status}>{t(`pipeline.manifest.tasks.${task}`)} · {t(`pipeline.manifest.${value.status}`)}</li>)}</ul>}</div>}
      </li>)}
    </ul>
    <nav className="processing-center-pagination" aria-label={t('pipeline.center.title')}><button type="button" className="media-button" disabled={page <= 1 || loading} onClick={() => void load(page - 1, filter, new AbortController().signal)}>{t('pipeline.center.previous')}</button><span>{t('pipeline.center.page', { page, pages })}</span><button type="button" className="media-button" disabled={page >= pages || loading} onClick={() => void load(page + 1, filter, new AbortController().signal)}>{t('pipeline.center.next')}</button></nav>
  </section>
}
