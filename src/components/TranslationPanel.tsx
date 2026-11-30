import '../lib/translationLocale'
import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { translationCreateSchema, translationLanguageSchema, translationRunActive } from '../../shared/translation'
import { translationApi, translationErrorCode, type TranslationRun, type TranslationVersion, type TranslationSegmentPage, type TranslationProviderPreview } from '../lib/translation'
import type { TranscriptVersion } from '../lib/transcription'
import './TranslationPanel.css'

interface Props {
  projectId: string
  transcriptRunId: string | null
  sourceVersions: readonly TranscriptVersion[]
  selectedSourceVersion: number | undefined
  sourceLanguage: string | null
}
type Drafts = Record<string, string>
const draftKey = (runId: string, version: number, sourceId: string) => `${runId}:${version}:${sourceId}`
/** Keep the full stored microsecond precision visible; translations never change timings. */
function timecode(us: number) {
  const seconds = Math.floor(us / 1_000_000)
  return `${String(Math.floor(seconds / 3600)).padStart(2, '0')}:${String(Math.floor(seconds / 60) % 60).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}.${String(us % 1_000_000).padStart(6, '0')}`
}

function LanguageField({ label, value, onChange, disabled, unknown = false, testId }: { label: string; value: string; onChange: (value: string) => void; disabled: boolean; unknown?: boolean; testId: string }) {
  const { t } = useTranslation('translation')
  const [custom, setCustom] = useState(!['en', 'my', 'und'].includes(value))
  const id = useId()
  useEffect(() => { if (['en', 'my', 'und'].includes(value)) setCustom(false) }, [value])
  const mode = custom || !['en', 'my', 'und'].includes(value) ? 'custom' : value
  return <div className="translation-language"><label htmlFor={id}>{label}</label>
    <select id={id} data-testid={testId} value={mode} disabled={disabled} onChange={(event) => { const next = event.target.value; setCustom(next === 'custom'); onChange(next === 'custom' ? '' : next) }}>
      <option value="en">{t('languages.en')}</option><option value="my">{t('languages.my')}</option>
      {unknown && <option value="und">{t('languages.und')}</option>}<option value="custom">{t('languages.custom')}</option>
    </select>
    {mode === 'custom' && <input aria-label={t('languageCode', { language: label })} placeholder={t('codeHint')} maxLength={48} value={value} disabled={disabled} onChange={(event) => onChange(event.target.value.toLowerCase())} />}
  </div>
}

/** A project boundary also fences mutations when a parent reuses the studio for another project. */
export default function TranslationPanel(props: Props) { return <ProjectTranslationPanel key={props.projectId} {...props} /> }

function ProjectTranslationPanel({ projectId, transcriptRunId, sourceVersions, selectedSourceVersion, sourceLanguage }: Props) {
  const { t, i18n } = useTranslation('translation')
  const headingId = useId()
  const [sourceVersionId, setSourceVersionId] = useState('')
  const [sourceCode, setSourceCode] = useState(sourceLanguage || 'und')
  const [targetCode, setTargetCode] = useState(sourceLanguage === 'en' ? 'my' : 'en')
  const [provider, setProvider] = useState<TranslationProviderPreview | null>(null)
  const [consent, setConsent] = useState(false)
  const [runs, setRuns] = useState<TranslationRun[]>([])
  const [runId, setRunId] = useState('')
  const [versions, setVersions] = useState<TranslationVersion[]>([])
  const [version, setVersion] = useState<number | null>(null)
  const [page, setPage] = useState(1)
  const [data, setData] = useState<TranslationSegmentPage | null>(null)
  const [drafts, setDrafts] = useState<Drafts>({})
  const [loading, setLoading] = useState(true)
  const [segmentsLoading, setSegmentsLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [refresh, setRefresh] = useState(0)
  const scope = useRef(0)
  const operations = useRef(new Set<AbortController>())
  const pendingCreate = useRef<{ signature: string; key: string } | null>(null)
  const sourceSelection = useRef('')
  const selectedRun = runs.find((item) => item.id === runId) ?? null
  const activeVersionId = selectedRun?.activeVersionId ?? null
  const selectedRevision = versions.find((item) => item.version === version)
  const editable = Boolean(selectedRevision && selectedRevision.id === activeVersionId && data?.versionId === activeVersionId && selectedRun?.state === 'completed')

  // A user selection invalidates any response captured against the previous run/revision/page.
  function invalidate() {
    scope.current += 1
    for (const controller of operations.current) controller.abort()
    operations.current.clear()
    setBusy(false); setError(''); setNotice('')
  }
  useEffect(() => () => { scope.current += 1; for (const controller of operations.current) controller.abort() }, [])
  useEffect(() => {
    const chosen = sourceVersions.find((item) => item.version === selectedSourceVersion) ?? sourceVersions[0]
    const selection = `${transcriptRunId}:${chosen?.id ?? ''}:${sourceLanguage}`
    if (sourceSelection.current === selection) return
    sourceSelection.current = selection
    setSourceVersionId(chosen?.id ?? '')
    const language = chosen?.language || sourceLanguage || 'und'
    setSourceCode(translationLanguageSchema.safeParse(language).success ? language.toLowerCase() : 'und')
    setConsent(false)
  }, [transcriptRunId, selectedSourceVersion, sourceLanguage, sourceVersions])
  useEffect(() => { setConsent(false) }, [sourceVersionId, sourceCode, targetCode, provider?.providerId])

  useEffect(() => {
    const controller = new AbortController()
    let timer: number | undefined
    const load = async () => {
      const captured = scope.current
      try {
        const listing = await translationApi.list(projectId, controller.signal)
        if (controller.signal.aborted || captured !== scope.current || operations.current.size > 0) return
        setRuns(listing.runs)
        setRunId((current) => current || listing.runs.find((item) => translationRunActive(item.state))?.id || listing.runs[0]?.id || '')
      } catch (cause) { if (!controller.signal.aborted && captured === scope.current) setError(translationErrorCode(cause)) }
      finally { if (!controller.signal.aborted) { setLoading(false); timer = window.setTimeout(() => void load(), 2000) } }
    }
    void load()
    return () => { controller.abort(); if (timer !== undefined) window.clearTimeout(timer) }
  }, [projectId])

  useEffect(() => {
    const controller = new AbortController()
    if (!runId) { setVersions([]); setVersion(null); return () => controller.abort() }
    void translationApi.versions(runId, controller.signal).then((result) => {
      if (controller.signal.aborted) return
      setVersions(result.versions)
      setVersion((current) => current ?? result.versions.find((item) => item.id === activeVersionId)?.version ?? null)
    }).catch((cause) => { if (!controller.signal.aborted) setError(translationErrorCode(cause)) })
    return () => controller.abort()
  }, [runId, activeVersionId, refresh])

  useEffect(() => {
    const controller = new AbortController()
    setData(null)
    if (!runId || version === null) { setSegmentsLoading(false); return () => controller.abort() }
    setSegmentsLoading(true)
    void translationApi.segments(runId, version, page, controller.signal).then((result) => {
      if (!controller.signal.aborted) setData(result)
    }).catch((cause) => { if (!controller.signal.aborted) setError(translationErrorCode(cause)) })
      .finally(() => { if (!controller.signal.aborted) setSegmentsLoading(false) })
    return () => controller.abort()
  }, [runId, version, page, refresh])

  function selectRun(id: string) { invalidate(); setRunId(id); setVersions([]); setVersion(null); setPage(1); setData(null) }
  function selectVersion(next: number) { invalidate(); setVersion(next); setPage(1); setData(null) }
  function updateRun(run: TranslationRun) { setRuns((current) => [run, ...current.filter((item) => item.id !== run.id)]) }
  async function perform(action: (signal: AbortSignal, current: () => boolean) => Promise<void>) {
    if (busy) return
    const controller = new AbortController()
    scope.current += 1
    const captured = scope.current
    const current = () => captured === scope.current && !controller.signal.aborted
    operations.current.add(controller)
    setBusy(true); setError(''); setNotice('')
    try { await action(controller.signal, current) }
    catch (cause) { if (current()) setError(translationErrorCode(cause)) }
    finally {
      operations.current.delete(controller)
      if (current()) { setBusy(false); scope.current += 1 }
    }
  }
  function preview() {
    void perform(async (signal, current) => {
      const result = await translationApi.provider(projectId, signal)
      if (current()) { setProvider(result.provider); setConsent(false) }
    })
  }
  function start() {
    if (!provider || !transcriptRunId || !consent) return
    const parsed = translationCreateSchema.safeParse({ transcriptRunId, sourceVersionId, sourceLanguage: sourceCode, targetLanguage: targetCode, consent: true, expectedProviderId: provider.providerId })
    if (!parsed.success) { setError('INVALID_TRANSLATION_REQUEST'); return }
    const signature = JSON.stringify(parsed.data)
    if (pendingCreate.current?.signature !== signature) pendingCreate.current = { signature, key: crypto.randomUUID() }
    const key = pendingCreate.current.key
    void perform(async (signal, current) => {
      const result = await translationApi.start(projectId, parsed.data, key, signal)
      if (!current()) return
      pendingCreate.current = null
      updateRun(result.run); setRunId(result.run.id); setVersions([]); setVersion(null); setPage(1); setData(null); setConsent(false)
    })
  }
  function save(segmentId: string, sourceId: string, text: string) {
    if (!selectedRun || !data || !editable || !text.trim() || text.trim().length > 64000) return
    const savedRunId = selectedRun.id
    const expectedVersion = data.version
    void perform(async (signal, current) => {
      const result = await translationApi.edit(savedRunId, segmentId, text, expectedVersion, signal)
      if (!current()) return
      // Carry other unsaved rows forward into the new immutable revision, across pagination too.
      setDrafts((previous) => {
        const next = { ...previous }
        const prefix = `${savedRunId}:${expectedVersion}:`
        for (const [key, value] of Object.entries(previous)) if (key.startsWith(prefix)) {
          const id = key.slice(prefix.length)
          if (id !== sourceId) next[draftKey(savedRunId, result.version.version, id)] = value
        }
        delete next[draftKey(savedRunId, expectedVersion, sourceId)]
        return next
      })
      setVersions((previous) => [result.version, ...previous])
      setRuns((previous) => previous.map((item) => item.id === savedRunId ? { ...item, activeVersionId: result.version.id } : item))
      setVersion(result.version.version); setNotice('saved')
    })
  }
  function download(format: 'srt' | 'vtt') {
    if (!runId || version === null) return
    const chosenRunId = runId
    const chosenVersion = version
    void perform(async (signal, current) => {
      const text = await translationApi.export(chosenRunId, format, chosenVersion, signal)
      if (!current()) return
      const url = URL.createObjectURL(new Blob([text], { type: format === 'vtt' ? 'text/vtt;charset=utf-8' : 'application/x-subrip;charset=utf-8' }))
      const anchor = document.createElement('a')
      anchor.href = url; anchor.download = `translation-${chosenRunId}-v${chosenVersion}.${format}`
      anchor.click(); URL.revokeObjectURL(url)
    })
  }
  const labelError = (code: string) => t(`errors.${code}`, { defaultValue: t('errors.REQUEST_FAILED') })
  const canStart = Boolean(transcriptRunId && sourceVersions.some((item) => item.id === sourceVersionId))
  const dates = new Intl.DateTimeFormat(i18n.resolvedLanguage || i18n.language, { dateStyle: 'short', timeStyle: 'short' })

  return <section className="translation-panel" aria-labelledby={headingId} data-testid="translation-panel">
    <h2 id={headingId}>{t('title')}</h2><p className="translation-muted">{t('intro')}</p>
    {error && <p className="translation-error" role="alert">{labelError(error)}</p>}
    {notice && <p role="status">{t(notice)}</p>}
    <div className="translation-create">
      <label>{t('sourceVersion')}<select data-testid="translation-source-version" aria-label={t('sourceVersion')} value={sourceVersionId} disabled={busy || !canStart} onChange={(event) => {
        setSourceVersionId(event.target.value)
        const language = sourceVersions.find((item) => item.id === event.target.value)?.language || sourceLanguage || 'und'
        setSourceCode(translationLanguageSchema.safeParse(language).success ? language.toLowerCase() : 'und')
      }}><option value="" disabled>{t('chooseSource')}</option>{sourceVersions.map((item) => <option key={item.id} value={item.id}>{t('versionNumber', { version: item.version })}</option>)}</select></label>
      <LanguageField testId="translation-source-language" label={t('sourceLanguage')} value={sourceCode} onChange={setSourceCode} disabled={busy} unknown />
      <LanguageField testId="translation-target-language" label={t('targetLanguage')} value={targetCode} onChange={setTargetCode} disabled={busy} />
      {!canStart && <p>{t('sourceRequired')}</p>}
      <button type="button" className="project-secondary" disabled={busy || !canStart} onClick={preview}>{t('reviewProvider')}</button>
      {provider && <div className="translation-consent">
        <p>{t('providerNotice', { provider: provider.provider, model: provider.model })}</p><p className="translation-muted">{t('textNotice')}</p>
        <label><input type="checkbox" checked={consent} disabled={busy} onChange={(event) => setConsent(event.target.checked)} />{t('consent', { provider: provider.provider })}</label>
        <button type="button" className="project-primary" disabled={busy || !canStart || !consent} onClick={start}>{busy ? t('working') : t('start')}</button>
      </div>}
    </div>
    {loading && <p role="status">{t('loading')}</p>}
    {!loading && runs.length === 0 && <p>{t('noRuns')}</p>}
    {runs.length > 0 && <label className="translation-run-select">{t('run')}<select aria-label={t('run')} value={runId} onChange={(event) => selectRun(event.target.value)}>{runs.map((item) => <option key={item.id} value={item.id}>{t('runLabel', { source: item.sourceLanguage, target: item.targetLanguage, date: dates.format(new Date(item.createdAt)), id: item.id.slice(0, 8) })} · {t(`state.${item.state}`)}</option>)}</select></label>}
    {selectedRun && <>
      <div className="translation-status" role="status"><strong data-testid="translation-state">{t(`state.${selectedRun.state}`)}</strong><span>{t('progress', { progress: selectedRun.progress, current: selectedRun.completedBatches, total: selectedRun.batchCount })}</span><progress aria-label={t('progressLabel')} max={100} value={selectedRun.progress} /></div>
      <p className="translation-muted">{t('pinnedSource', { id: selectedRun.sourceVersionId, source: selectedRun.sourceLanguage, target: selectedRun.targetLanguage })}</p>
      <p className="translation-muted">{t('audit', { provider: selectedRun.provider, model: selectedRun.model, contract: selectedRun.contractVersion, adapter: selectedRun.adapterVersion, prompt: selectedRun.promptVersion })}</p>
      {selectedRun.failure && <p className="translation-error" role="alert">{labelError(selectedRun.failure.code)}</p>}
      {selectedRun.state === 'outcome_unknown' && <p>{t('outcomeUnknown')}</p>}
      {selectedRun.failure?.retryable && <button type="button" className="project-secondary" disabled={busy} onClick={() => void perform(async (signal, current) => { const result = await translationApi.retry(selectedRun.id, signal); if (current()) updateRun(result.run) })}>{t('retry')}</button>}
      {translationRunActive(selectedRun.state) && <button type="button" className="project-secondary" disabled={busy} onClick={() => void perform(async (signal, current) => { const result = await translationApi.cancel(selectedRun.id, signal); if (current()) updateRun(result.run) })}>{t('cancelRun')}</button>}
      <div className="translation-toolbar">
        <label>{t('revision')}<select aria-label={t('revision')} value={version ?? ''} onChange={(event) => selectVersion(Number(event.target.value))}><option value="" disabled>{t('noRevision')}</option>{versions.map((item) => <option key={item.id} value={item.version}>{t('versionNumber', { version: item.version })} · {t(`provenance.${item.provenance}`)}{item.id === activeVersionId ? ` · ${t('active')}` : ''}</option>)}</select></label>
        <button type="button" className="project-secondary" disabled={busy} onClick={() => { invalidate(); setRefresh((value) => value + 1) }}>{t('refresh')}</button>
        {(['srt', 'vtt'] as const).map((format) => <button type="button" key={format} className="project-secondary" disabled={busy || version === null} onClick={() => download(format)}>{t(`formats.${format}`)}</button>)}
      </div>
      {selectedRevision && !editable && <p className="translation-history-note">{t('historical')}{activeVersionId && selectedRevision.id !== activeVersionId && <button type="button" className="project-secondary" onClick={() => { const active = versions.find((item) => item.id === activeVersionId); if (active) selectVersion(active.version) }}>{t('chooseActive')}</button>}</p>}
      {segmentsLoading && <p role="status">{t('loadingSegments')}</p>}
      {data && <>
        <div className="translation-column-headings" aria-hidden="true"><strong>{t('sourceText')}</strong><strong>{t('translatedText')}</strong></div>
        <ol className="translation-segments" start={(data.page - 1) * data.pageSize + 1}>{data.segments.map((segment) => {
          const key = draftKey(runId, data.version, segment.sourceSegmentId)
          const draft = drafts[key]
          const text = draft ?? segment.text
          const dirty = draft !== undefined && draft !== segment.text
          return <li key={segment.sourceSegmentId} className="translation-segment">
            <div className="translation-timing"><span>{t('segmentNumber', { number: segment.ordinal + 1 })}</span><span>{timecode(segment.startUs)} → {timecode(segment.endUs)}</span></div>
            <div className="translation-columns"><div className="translation-source" lang={selectedRun.sourceLanguage}><span className="translation-mobile-label">{t('sourceText')}</span><p>{segment.sourceText}</p></div>
              <div className="translation-output"><label className="translation-sr-only" htmlFor={`${headingId}-${segment.id}`}>{t('segmentTranslation', { number: segment.ordinal + 1 })}</label>
                <textarea id={`${headingId}-${segment.id}`} lang={selectedRun.targetLanguage} value={text} readOnly={!editable} disabled={busy} maxLength={64000} onChange={(event) => setDrafts((previous) => ({ ...previous, [key]: event.target.value }))} />
                {editable && <div className="translation-edit-actions"><button type="button" className="project-primary" disabled={busy || !dirty || !text.trim()} onClick={() => save(segment.id, segment.sourceSegmentId, text)}>{t('save')}</button><button type="button" className="project-secondary" disabled={busy || draft === undefined} onClick={() => setDrafts((previous) => { const next = { ...previous }; delete next[key]; return next })}>{t('discard')}</button>{dirty && <span>{t('unsaved')}</span>}</div>}
              </div>
            </div>
          </li>
        })}</ol>
        <nav className="translation-pagination" aria-label={t('pagination')}><button type="button" className="project-secondary" disabled={busy || data.page <= 1} onClick={() => { invalidate(); setPage(data.page - 1) }}>{t('previous')}</button><span>{t('page', { page: data.page, pages: Math.max(1, Math.ceil(data.total / data.pageSize)), total: data.total })}</span><button type="button" className="project-secondary" disabled={busy || !data.hasMore} onClick={() => { invalidate(); setPage(data.page + 1) }}>{t('next')}</button></nav>
      </>}
    </>}
  </section>
}
