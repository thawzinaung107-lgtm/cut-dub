import '../lib/transcriptionLocale'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import './Workspace.css'
import TranscriptStudio, { type TranscriptSegment as StudioSegment, type TranscriptStudioStatus } from './TranscriptStudio'
import TranslationPanel from './TranslationPanel'
import RecapPanel from './RecapPanel'
import DubbingPanel from './DubbingPanel'
import { mediaApi, type Asset } from '../lib/media'
import { pipelineApi } from '../lib/pipeline'
import { transcriptionApi, transcriptionErrorCode, type TranscriptionEstimate, type TranscriptSegment, type TranscriptVersion, type TranscriptionRun } from '../lib/transcription'

const ACTIVE_STATES: readonly string[] = ['queued', 'preparing_audio', 'transcribing', 'merging', 'validating']
const EXPORT_FORMATS = ['srt', 'vtt', 'txt', 'json'] as const
const POLL_MS = 2000
const MAX_PAGE = 40

export const runActive = (state: string) => ACTIVE_STATES.includes(state)

/**
 * The newest completed pipeline run whose stored version-2 manifest reports transcription readiness
 * for this asset. Readiness is the manifest's own report, so a link or a start button never promises
 * audio that the pipeline did not prove exists.
 */
async function findTranscribableRun(projectId: string, assetId: string | null, signal: AbortSignal) {
  const listing = await pipelineApi.list({ projectId }, 'terminal', 1, signal)
  const candidates = listing.runs.filter((run) => run.manifestId !== null && (assetId === null || run.assetId === assetId))
  for (const candidate of candidates.slice(0, 4)) {
    const result = await pipelineApi.manifest(candidate.id, signal)
    if (signal.aborted) return null
    if (result.manifest?.readiness.transcription.status === 'ready') return candidate
  }
  return null
}

interface EntryProps { projectId: string; assetId: string | null; onOpen: () => void }
/** A navigation affordance only: it never starts a paid transcription request. */
export function TranscriptEntry({ projectId, assetId, onOpen }: EntryProps) {
  const { t } = useTranslation('transcription')
  const [eligible, setEligible] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    setEligible(false)
    void findTranscribableRun(projectId, assetId, controller.signal)
      .then((candidate) => { if (!controller.signal.aborted) setEligible(candidate !== null) })
      .catch(() => undefined)
    return () => controller.abort()
  }, [projectId, assetId])
  if (!eligible) return null
  return <button type="button" className="project-secondary" data-testid="transcript-entry" onClick={onOpen}>{t('open')}</button>
}

interface Props { projectId: string; onExit: () => void }
export default function TranscriptWorkspace({ projectId, onExit }: Props) {
  const { t, i18n } = useTranslation('transcription')
  const [run, setRun] = useState<TranscriptionRun | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [asset, setAsset] = useState<Asset | null>(null)
  const [source, setSource] = useState<{ url: string; expiresAt: number } | null>(null)
  const [versions, setVersions] = useState<TranscriptVersion[]>([])
  const [activeVersion, setActiveVersion] = useState<number | undefined>(undefined)
  const [viewedVersion, setViewedVersion] = useState<number | undefined>(undefined)
  const [segments, setSegments] = useState<TranscriptSegment[]>([])
  const [segmentsLoading, setSegmentsLoading] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  // The key is stored, not the resolved string, so a language switch re-renders the notice translated.
  const [notice, setNotice] = useState('')
  // Consent is a fact the user states, not something the UI infers: no provider request may start
  // until the chosen provider, its model and any known price have been shown and acknowledged.
  const [candidateRunId, setCandidateRunId] = useState<string | null>(null)
  const [estimate, setEstimate] = useState<TranscriptionEstimate | null>(null)
  const [consent, setConsent] = useState(false)
  const historyRef = useRef<HTMLDialogElement>(null)
  const activeRunId = run !== null && runActive(run.state) ? run.id : null
  const activeVersionId = run?.activeVersionId ?? null

  // The run is durable on the server, so a reload, an API restart or a navigation back restores the
  // real state instead of showing an empty studio.
  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    void (async () => {
      const listing = await transcriptionApi.list(projectId, controller.signal)
      if (controller.signal.aborted) return
      setRun(listing.runs.find((candidate) => runActive(candidate.state)) ?? listing.runs[0] ?? null)
      setError('')
    })().catch((cause) => { if (!controller.signal.aborted) setError(transcriptionErrorCode(cause)) })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [projectId])

  const loadVersions = useCallback(async (id: string, signal: AbortSignal) => {
    const result = await transcriptionApi.versions(id, signal)
    if (!signal.aborted) setVersions(result.versions)
  }, [])

  const loadSegments = useCallback(async (id: string, signal: AbortSignal, version?: number) => {
    setSegmentsLoading(true)
    try {
      const collected: TranscriptSegment[] = []
      let resolved = version
      for (let page = 1; page <= MAX_PAGE; page += 1) {
        const result = await transcriptionApi.segments(id, resolved, signal, page)
        if (signal.aborted) return
        resolved = result.version
        collected.push(...result.segments)
        if (collected.length >= result.total || result.segments.length === 0) break
      }
      if (signal.aborted) return
      setSegments(collected)
      setActiveVersion(resolved)
    } finally { if (!signal.aborted) setSegmentsLoading(false) }
  }, [])

  // Segments and versions reload when the run or its active revision changes, never on every poll
  // tick: polling only refreshes progress, so an open editor is not yanked out from under the user.
  useEffect(() => {
    const controller = new AbortController()
    const runId = run?.id
    if (!runId) { setSegments([]); setVersions([]); return () => controller.abort() }
    void loadVersions(runId, controller.signal).catch(() => undefined)
    if (activeVersionId) void loadSegments(runId, controller.signal, viewedVersion).catch((cause) => { if (!controller.signal.aborted) setError(transcriptionErrorCode(cause)) })
    else setSegments([])
    return () => controller.abort()
  }, [run?.id, activeVersionId, viewedVersion, loadSegments, loadVersions])

  // Poll only while the run can still change, and fall back to the full read when the lightweight
  // progress endpoint is unavailable — a transport failure must not look like a lost transcript.
  useEffect(() => {
    if (!activeRunId) return
    const controller = new AbortController()
    let timer: number | undefined
    const tick = async () => {
      try {
        let next: TranscriptionRun | null = null
        try { next = (await transcriptionApi.progress(activeRunId, controller.signal)).run }
        catch { if (controller.signal.aborted) return; next = (await transcriptionApi.get(activeRunId, controller.signal)).run }
        if (controller.signal.aborted) return
        if (next) setRun(next)
        setError('')
      } catch (cause) { if (!controller.signal.aborted) setError(transcriptionErrorCode(cause)) }
      if (!controller.signal.aborted) timer = window.setTimeout(() => void tick(), POLL_MS)
    }
    timer = window.setTimeout(() => void tick(), POLL_MS)
    return () => { controller.abort(); if (timer !== undefined) window.clearTimeout(timer) }
  }, [activeRunId])

  // Playback is a short-lived signed URL for the private original. It is renewed before expiry and
  // dropped on failure; it is never stored in a draft, a transcript or a log.
  useEffect(() => {
    const assetId = run?.sourceAssetId
    if (!assetId) { setAsset(null); setSource(null); return }
    const controller = new AbortController()
    let timer: number | undefined
    const attach = (signed: { url: string; expiresAt: string }) => {
      const expiry = Date.parse(signed.expiresAt)
      setSource({ url: signed.url, expiresAt: expiry })
      const wait = Number.isFinite(expiry) ? Math.max(30_000, expiry - Date.now() - 60_000) : 600_000
      timer = window.setTimeout(() => void renew(), wait)
    }
    const renew = async () => {
      if (timer !== undefined) window.clearTimeout(timer)
      try {
        const signed = await mediaApi.url(assetId, 'inline', controller.signal)
        if (!controller.signal.aborted) attach(signed)
      } catch { if (!controller.signal.aborted) setSource(null) }
    }
    void (async () => {
      try {
        const [{ asset: loaded }, signed] = await Promise.all([mediaApi.get(assetId, controller.signal), mediaApi.url(assetId, 'inline', controller.signal)])
        if (controller.signal.aborted) return
        setAsset(loaded)
        attach(signed)
      } catch { if (!controller.signal.aborted) { setAsset(null); setSource(null) } }
    })()
    return () => { controller.abort(); if (timer !== undefined) window.clearTimeout(timer) }
  }, [run?.sourceAssetId])

  useEffect(() => {
    const dialog = historyRef.current
    if (!dialog) return
    if (historyOpen && !dialog.open) dialog.showModal()
    else if (!historyOpen && dialog.open) dialog.close()
  }, [historyOpen])

  /** Load the provider/price estimate for the eligible run; nothing is reserved or transmitted. */
  async function loadEstimate() {
    if (busy) return
    setBusy(true); setError('')
    const controller = new AbortController()
    try {
      const candidate = await findTranscribableRun(projectId, asset?.id ?? null, controller.signal)
      if (!candidate) { setError('TRANSCRIPT_MANIFEST_UNREADY'); return }
      const next = await transcriptionApi.estimate(projectId, candidate.id, controller.signal)
      setCandidateRunId(candidate.id)
      setEstimate(next)
      setConsent(false)
    } catch (cause) { setError(transcriptionErrorCode(cause)) }
    finally { setBusy(false); controller.abort() }
  }

  /** Start only after the shown provider was acknowledged; the id is re-checked server-side. */
  async function startRun() {
    if (busy || !candidateRunId || !estimate || !consent) return
    setBusy(true); setError(''); setNotice('')
    const controller = new AbortController()
    try {
      // Only the pipeline run id crosses the wire: the server re-reads that run's stored manifest and
      // derives the asset, audio artifact, stream and duration itself.
      const result = await transcriptionApi.start(projectId, candidateRunId, null, controller.signal, estimate.providerId)
      setRun(result.run)
      setEstimate(null); setCandidateRunId(null); setConsent(false)
    } catch (cause) { setError(transcriptionErrorCode(cause)) }
    finally { setBusy(false); controller.abort() }
  }

  async function act(operation: 'cancel' | 'retry' | 'resume') {
    if (!run || busy) return
    setBusy(true); setError(''); setNotice('')
    const controller = new AbortController()
    try {
      if (operation === 'cancel') setRun((await transcriptionApi.cancel(run.id, controller.signal)).run)
      else setRun((await (operation === 'retry' ? transcriptionApi.retry : transcriptionApi.resume)(run.id, controller.signal)).run)
    } catch (cause) { setError(transcriptionErrorCode(cause)) }
    finally { setBusy(false); controller.abort() }
  }

  // An edit materialises a new immutable version, so the segments are re-read instead of patched in
  // place: the segment id, its revision and the active version all change. `expectedRevision` fences
  // an editor that was opened against a revision another tab has since superseded.
  async function saveSegment(edited: StudioSegment) {
    if (!run) return
    setError(''); setNotice('')
    const expectedRevision = segments.find((segment) => segment.id === edited.id)?.revision ?? undefined
    const controller = new AbortController()
    try {
      const result = await transcriptionApi.edit(run.id, edited.id, { text: edited.text, startUs: Math.round(edited.start * 1_000_000), endUs: Math.round(edited.end * 1_000_000), ...(expectedRevision === undefined ? {} : { expectedRevision }) }, controller.signal)
      setRun((current) => current?.id === run.id ? { ...current, activeVersionId: result.version.id } : current)
      setNotice('saved')
      setViewedVersion(undefined)
      await loadVersions(run.id, controller.signal)
    } catch (cause) { setError(transcriptionErrorCode(cause)) }
    finally {
      await loadSegments(run.id, controller.signal).catch(() => undefined)
      controller.abort()
    }
  }

  async function restore(versionId: string) {
    if (!run) return
    setBusy(true); setError(''); setNotice('')
    const controller = new AbortController()
    try {
      const result = await transcriptionApi.restore(run.id, versionId, controller.signal)
      setRun((current) => current?.id === run.id ? { ...current, activeVersionId: result.version.id } : current)
      setHistoryOpen(false)
      setNotice('restored')
      setViewedVersion(undefined)
      await loadVersions(run.id, controller.signal)
      await loadSegments(run.id, controller.signal)
    } catch (cause) { setError(transcriptionErrorCode(cause)) }
    finally { setBusy(false) }
  }

  async function download(format: typeof EXPORT_FORMATS[number]) {
    if (!run) return
    setError('')
    const controller = new AbortController()
    try {
      // The export is the selected revision only, produced by the server; the browser never builds
      // subtitles from locally mutated state.
      const body = await transcriptionApi.export(run.id, format, activeVersion, controller.signal)
      const url = URL.createObjectURL(new Blob([body], { type: 'text/plain;charset=utf-8' }))
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = `transcript-${activeVersion ?? 'active'}.${format}`
      anchor.click()
      URL.revokeObjectURL(url)
    } catch (cause) { setError(transcriptionErrorCode(cause)) }
    finally { controller.abort() }
  }

  const original = versions.reduce<TranscriptVersion | null>((earliest, item) => (earliest === null || item.version < earliest.version ? item : earliest), null)
  const status: TranscriptStudioStatus = run === null ? 'idle'
    : runActive(run.state) || run.state === 'cancelling' ? 'processing'
      : run.state === 'failed' || run.state === 'outcome_unknown' ? 'error'
        : run.state === 'cancelled' ? (segments.length ? 'partial' : 'idle')
          : segments.length ? (run.state === 'completed' ? 'ready' : 'partial') : 'empty'
  const studioSegments = segments.map((segment) => ({ id: segment.id, start: segment.startUs / 1_000_000, end: segment.endUs / 1_000_000, text: segment.text }))
  const errorLabel = error ? t(`errors.${error}`, { defaultValue: t('errors.REQUEST_FAILED') }) : ''

  return <div className="workspace-root flex h-full min-h-0 flex-col">
    <header className="workspace-status-toolbar text-xs">
      <button className="project-secondary" onClick={onExit}>{t('back')}</button>
      <h1 className="font-bold">{t('title')}</h1>
      {run && <span role="status" data-testid="transcript-status">{t(`state.${run.state}`, { defaultValue: run.state })}</span>}
      {run && <span className="ml-auto">{t('progressLabel')} {run.progress}%</span>}
    </header>
    <div className="min-h-0 flex-1 overflow-auto p-5 sm:px-[35px] sm:py-6">
      <p className="mb-4 max-w-[720px] text-sm text-[#666a70]">{t('intro')}</p>
      {errorLabel && <p role="alert" className="mb-4 bg-red-50 p-3 text-xs text-red-800">{errorLabel}</p>}
      {notice && <p role="status" className="mb-4 bg-[#e9f9ff] p-3 text-xs">{t(notice)}</p>}
      {loading && <p role="status">{t('loading')}</p>}
      {!loading && run?.failure && <section role="alert" className="mb-4 bg-red-50 p-3 text-xs">
        <p>{t(`errors.${run.failure.code}`, { defaultValue: t('errors.REQUEST_FAILED') })}</p>
        {run.failure.retryable && <button className="project-secondary mt-2" disabled={busy} onClick={() => void act('retry')}>{t('retry')}</button>}
      </section>}
      {!loading && run && <div className="mb-4 flex flex-wrap items-center gap-3 text-xs">
        <span>{t('chunkProgress', { current: run.completedChunks, total: run.chunkCount })}</span>
        {run.failedChunks > 0 && <span className="text-red-800">{t('failedChunks', { count: run.failedChunks })}</span>}
        {run.state === 'cancelling' && <span>{t('cancelling')}</span>}
        {run.state === 'outcome_unknown' && <span>{t('outcomeUnknown')}</span>}
        <button className="project-secondary" onClick={() => setHistoryOpen(true)}>{t('versions')}</button>
        {versions.length > 0 && <label>{t('versions')} <select data-testid="transcript-source-version" aria-label={t('versions')} value={activeVersion ?? ''} disabled={segmentsLoading || busy} onChange={(event) => setViewedVersion(Number(event.target.value))}>{versions.map((version) => <option key={version.id} value={version.version}>{t('versionNumber', { version: version.version })}{version.id === activeVersionId ? ` · ${t('versionActive')}` : ''}</option>)}</select></label>}
        {EXPORT_FORMATS.map((format) => <button key={format} className="project-secondary" disabled={activeVersionId === null || segmentsLoading} onClick={() => void download(format)}>{t(`formats.${format}`)}</button>)}
        {original && activeVersionId !== original.id && <button className="project-secondary" disabled={busy} onClick={() => void restore(original.id)}>{t('restoreOriginal')}</button>}
        {run.state === 'cancelled' && <button className="project-secondary" disabled={busy} onClick={() => void act('resume')}>{t('resume')}</button>}
      </div>}
      {!loading && run === null && <section className="mb-4 max-w-[720px] rounded-xl border border-[#e9e9e9] p-4 text-sm">
        <p>{t('startHint')}</p>
        {estimate === null
          ? <button className="project-primary mt-3" disabled={busy} onClick={() => void loadEstimate()}>{busy ? t('starting') : t('estimate')}</button>
          : <div className="mt-3 flex flex-col gap-2">
            <p role="status" data-testid="transcription-estimate">{t('providerNotice', { provider: estimate.providerName, model: estimate.modelId })}</p>
            <p>{estimate.pricingConfigured ? t('estimatedCost', { cost: estimate.estimatedCostUsd, currency: estimate.pricingCurrency }) : t('pricingUnknown')}</p>
            <p className="text-xs text-[#666a70]">{t('audioNotice', { seconds: Math.round(estimate.audioSeconds) })}</p>
            <label className="flex items-start gap-2 text-xs"><input type="checkbox" checked={consent} onChange={(event) => setConsent(event.target.checked)} />{t('consentLabel', { provider: estimate.providerName })}</label>
            <div className="flex flex-wrap gap-2">
              <button className="project-primary" disabled={busy || !consent} onClick={() => void startRun()}>{busy ? t('starting') : t('start')}</button>
              <button className="project-secondary" disabled={busy} onClick={() => { setEstimate(null); setCandidateRunId(null); setConsent(false) }}>{t('close')}</button>
            </div>
          </div>}
      </section>}
      {!loading && segmentsLoading && <p role="status" className="mb-2 text-xs">{t('segmentsLoading')}</p>}
      <TranscriptStudio
        sourceUrl={source?.url ?? null}
        sourceKind={asset?.mediaType === 'audio' ? 'audio' : 'video'}
        segments={studioSegments}
        progress={run?.progress ?? 0}
        status={status}
        currentChunk={run?.currentChunk ?? undefined}
        totalChunks={run?.chunkCount ?? undefined}
        languageLabel={run?.language ? `${t('language')}: ${run.language}` : undefined}
        labels={{
          title: t('studio.title'), source: t('studio.source'), transcript: t('studio.transcript'),
          start: t('studio.start'), cancel: t('studio.cancel'), retry: t('studio.retry'), save: t('studio.save'),
          edit: t('studio.edit'), restore: t('studio.restore'), history: t('studio.history'),
          search: t('studio.search'), searchPlaceholder: t('studio.searchPlaceholder'),
          loading: t('studio.loading'), empty: t('studio.empty'), error: t('studio.error'),
          partial: t('studio.partial'), ready: t('studio.ready'), noResults: t('studio.noResults'),
          progress: t('studio.progress'), chunk: t('studio.chunk'), startTime: t('studio.startTime'),
          endTime: t('studio.endTime'), cancelEdit: t('studio.cancelEdit'), invalidTime: t('studio.invalidTime'),
        }}
        onStart={run === null ? () => void startRun() : undefined}
        onCancel={run && (runActive(run.state) || run.state === 'cancelling') ? () => void act('cancel') : undefined}
        onRetry={run && (run.state === 'failed' || run.state === 'outcome_unknown') && run.failure?.retryable !== false ? () => void act('retry') : undefined}
        onSave={activeVersionId && versions.find((version) => version.version === activeVersion)?.id === activeVersionId ? (segment) => void saveSegment(segment) : undefined}
        onRestoreOriginal={original && activeVersionId !== original.id ? () => void restore(original.id) : undefined}
        onOpenHistory={() => setHistoryOpen(true)}
      />
      <TranslationPanel projectId={projectId} transcriptRunId={run?.id ?? null} sourceVersions={versions} selectedSourceVersion={activeVersion} sourceLanguage={run?.language ?? null} />
      <RecapPanel projectId={projectId} transcriptRunId={run?.id ?? null} sourceVersions={versions} selectedSourceVersion={activeVersion} sourceLanguage={run?.language ?? null} />
      <DubbingPanel projectId={projectId} />
    </div>
    <dialog ref={historyRef} aria-labelledby="transcript-history-title" className="workspace-history" onCancel={() => setHistoryOpen(false)}>
      <div className="flex items-center justify-between gap-3"><h2 id="transcript-history-title">{t('versions')}</h2><button className="project-secondary" onClick={() => setHistoryOpen(false)}>{t('close')}</button></div>
      {versions.length === 0 ? <p role="status">{t('versionsEmpty')}</p> : <ul className="mt-3 flex flex-col gap-2 text-xs">{versions.map((version) => <li key={version.id} className="flex flex-wrap items-center gap-3">
        <span>{t('versionNumber', { version: version.version })}</span>
        <span>{t(`provenance.${version.provenance}`, { defaultValue: version.provenance })}</span>
        <time dateTime={version.createdAt}>{new Intl.DateTimeFormat(i18n.resolvedLanguage || i18n.language, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(version.createdAt))}</time>
        {version.id === activeVersionId ? <strong>{t('versionActive')}</strong> : <button className="project-secondary" disabled={busy} onClick={() => void restore(version.id)}>{t('restoreVersion')}</button>}
      </li>)}</ul>}
    </dialog>
  </div>
}
