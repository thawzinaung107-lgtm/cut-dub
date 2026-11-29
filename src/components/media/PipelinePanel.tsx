import '../../lib/mediaLocale'
import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { mediaErrorCode, type Asset } from '../../lib/media'
import { pipelineApi, pipelineActive, type PipelineDetailDto, type PipelinePreset } from '../../lib/pipeline'
import './pipeline.css'

const time = (ms: number | null, language: string) => ms === null ? '—' : new Intl.NumberFormat(language === 'my' ? 'my-MM' : 'en', { maximumFractionDigits: 0 }).format(Math.ceil(ms / 1000))

export interface PipelinePanelProps { projectId: string; asset: Asset; onStarted?: (id: string) => void }
/** Most recent run for this exact asset, so a browser refresh restores real pipeline state. */
async function latestForAsset(projectId: string, assetId: string, signal: AbortSignal) {
  const listing = await pipelineApi.list({ projectId }, 'all', 1, signal)
  const run = listing.runs.find((candidate) => candidate.assetId === assetId)
  return run ? pipelineApi.get(run.id, signal) : null
}
export default function PipelinePanel({ projectId, asset, onStarted }: PipelinePanelProps) {
  const { t, i18n } = useTranslation('media')
  const translateStage = (type: string) => t(`pipeline.stages.${type}`)
  const [catalogue, setCatalogue] = useState<{ preset: PipelinePreset; requiredStages: string[]; optionalStages: string[] }[]>([])
  const [selected, setSelected] = useState<PipelinePreset>('quick_analysis')
  const [detail, setDetail] = useState<PipelineDetailDto | null>(null)
  const [restored, setRestored] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [open, setOpen] = useState(false)
  const load = useCallback(async (signal: AbortSignal) => {
    try { const result = await pipelineApi.catalogue(signal); setCatalogue(result.presets); setError('') } catch (cause) { if (!signal.aborted) setError(mediaErrorCode(cause)) }
  }, [])
  useEffect(() => { const controller = new AbortController(); void load(controller.signal); return () => controller.abort() }, [load])
  // Rehydrate the durable run on mount and whenever the selected asset changes: a refresh, an API
  // restart or a navigation back must never look like "never analysed".
  useEffect(() => {
    const controller = new AbortController()
    setRestored(false)
    latestForAsset(projectId, asset.id, controller.signal).then((existing) => {
      if (controller.signal.aborted || !existing) return
      setDetail((current) => current ?? existing)
      setSelected(existing.preset)
      setOpen(true)
    }).catch((cause) => { if (!controller.signal.aborted) setError(mediaErrorCode(cause)) }).finally(() => { if (!controller.signal.aborted) setRestored(true) })
    return () => controller.abort()
  }, [projectId, asset.id])
  useEffect(() => {
    if (!detail || !pipelineActive(detail.state)) return
    const controller = new AbortController()
    const tick = async () => { try { const next = await pipelineApi.get(detail.id, controller.signal); if (!controller.signal.aborted) setDetail(next) } catch (cause) { if (!controller.signal.aborted) setError(mediaErrorCode(cause)) } }
    const timer = window.setTimeout(() => void tick(), 1200)
    return () => { controller.abort(); window.clearTimeout(timer) }
  }, [detail])
  async function start() {
    if (busy || !catalogue.length) return
    setBusy(true); setError('')
    const controller = new AbortController()
    try { const result = await pipelineApi.create(projectId, asset.id, selected, controller.signal, crypto.randomUUID()); const next = await pipelineApi.get(result.run.id, controller.signal); setDetail(next); setOpen(true); onStarted?.(next.id) }
    catch (cause) { setError(mediaErrorCode(cause)) }
    finally { setBusy(false); controller.abort() }
  }
  async function act(operation: 'cancel' | 'retry' | 'resume', stage?: string) {
    if (!detail || busy) return
    setBusy(true); setError(''); const controller = new AbortController()
    try { const result = operation === 'cancel' ? await pipelineApi.cancel(detail.id, controller.signal) : operation === 'retry' ? await pipelineApi.retry(detail.id, controller.signal, stage) : await pipelineApi.resume(detail.id, controller.signal); setDetail(result.run) }
    catch (cause) { setError(mediaErrorCode(cause)) }
    finally { setBusy(false); controller.abort() }
  }
  const selectedDefinition = catalogue.find((item) => item.preset === selected)
  return <section className="pipeline-panel" aria-label={t('pipeline.title')}>
    <div className="pipeline-panel-heading"><div><h3>{t('pipeline.title')}</h3><p>{t('pipeline.intro')}</p></div><button type="button" className="media-button" onClick={() => setOpen((value) => !value)} aria-expanded={open}>{open ? t('pipeline.close') : t('pipeline.open')}</button></div>
    {open && !detail && <div className="pipeline-start"><label>{t('pipeline.preset')}<select value={selected} onChange={(event) => setSelected(event.target.value as PipelinePreset)}>{catalogue.map((item) => <option key={item.preset} value={item.preset}>{t(`pipeline.presets.${item.preset}`)}</option>)}</select></label><p>{t('pipeline.required')}: {selectedDefinition?.requiredStages.map(translateStage).join(' · ')}</p><p>{t('pipeline.limit')}</p><button type="button" className="media-button media-button-primary" disabled={busy || !catalogue.length} onClick={() => void start()}>{t('pipeline.analyze')}</button></div>}
    {error && <p role="alert" className="media-error">{t(`processing.errors.${error}`, { defaultValue: t('pipeline.errors.REQUEST_FAILED') })}</p>}
    {open && detail && <PipelineProgress detail={detail} busy={busy} onAction={act} language={i18n.language} />}
    {open && !detail && !restored && <p role="status">{t('pipeline.restoring')}</p>}
  </section>
}
function PipelineProgress({ detail, busy, onAction, language }: { detail: PipelineDetailDto; busy: boolean; onAction: (operation: 'cancel' | 'retry' | 'resume', stage?: string) => void; language: string }) {
  const { t } = useTranslation('media')
  const active = pipelineActive(detail.state)
  const elapsed = time(detail.elapsedMs, language)
  const remaining = detail.estimatedRemainingMs === null ? null : time(detail.estimatedRemainingMs, language)
  return <div className="pipeline-progress">
    <div className="pipeline-summary"><div><strong>{t(`pipeline.state.${detail.state}`)}</strong><span>{detail.sourceName}</span></div><div className="pipeline-percent" aria-label={t('pipeline.progress')}>{detail.progress}%</div></div>
    <progress max={100} value={detail.progress} aria-label={t('pipeline.progress')} />
    {detail.currentStage && <p className="pipeline-current">{t('pipeline.current')}: {t(`pipeline.stages.${detail.currentStage}`)}{detail.indeterminate ? ` · ${t('pipeline.indeterminate')}` : ''}</p>}
    <p className="pipeline-elapsed">{t('pipeline.elapsed', { seconds: elapsed })}{remaining !== null && ` · ${t('pipeline.remaining', { seconds: remaining })}`}</p>
    <ol className="pipeline-stages">{detail.stages.map((stage) => <li key={stage.key} data-state={stage.state}><span>{t(`pipeline.stages.${stage.kind}`)}</span><span>{stage.state === 'running' && stage.progress !== null ? `${stage.progress}%` : t(`pipeline.stageState.${stage.state}`)}</span>{stage.state === 'failed' && stage.retryable && <button type="button" className="media-button" disabled={busy} onClick={() => onAction('retry', stage.kind)}>{t('pipeline.retryStage')}</button>}</li>)}</ol>
    <div className="media-actions">
      {active && <button type="button" className="media-button" disabled={busy || detail.state === 'cancelling'} onClick={() => onAction('cancel')}>{t('pipeline.cancel')}</button>}
      {detail.state === 'failed' && detail.failure?.retryable && <button type="button" className="media-button" disabled={busy} onClick={() => onAction('retry')}>{t('pipeline.retry')}</button>}
      {detail.state === 'cancelled' && <button type="button" className="media-button" disabled={busy} onClick={() => onAction('resume')}>{t('pipeline.resume')}</button>}
    </div>
  </div>
}
