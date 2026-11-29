import '../../lib/mediaLocale'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { mediaApi, mediaErrorCode, isReadyAsset, type Asset, type MediaConfig, type Usage, type Upload } from '../../lib/media'
import { UploadController, declaredMediaMime, type UploadProgress } from '../../lib/upload'
import MediaPreview from './MediaPreview'
import ProcessingStatus, { useProcessingJobs } from './ProcessingStatus'
import MediaInspection from './MediaInspection'
import './media.css'

/** Callbacks only receive server-completed, basic-signature-accepted originals.
 * scopeKey should identify the authenticated user; changing it disposes all local transfers.
 */
export interface MediaLibraryProps {
  projectId: string
  onSelect?: (asset: Asset) => void
  videoOnly?: boolean
  selectedAssetId?: string | null
  onSourceReady?: (asset: Asset) => void
  scopeKey?: string
}
export function formatMediaBytes(value: number): string {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  const unit = value > 0 ? Math.min(units.length - 1, Math.floor(Math.log(value) / Math.log(1024))) : 0
  return `${(value / 1024 ** unit).toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`
}
export default function MediaLibrary(props: MediaLibraryProps) {
  return <LibraryScope key={`${props.scopeKey ?? ''}:${props.projectId}`} {...props} />
}
interface Transfer { key: string; controller: UploadController }
function LibraryScope({ projectId, onSelect, videoOnly = false, selectedAssetId, onSourceReady, scopeKey }: MediaLibraryProps) {
  const { t } = useTranslation('media')
  const [assets, setAssets] = useState<Asset[]>([])
  const processing = useProcessingJobs(projectId)
  const [config, setConfig] = useState<MediaConfig | null>(null)
  const [usage, setUsage] = useState<Usage | null>(null)
  const [transfers, setTransfers] = useState<Transfer[]>([])
  const transfersRef = useRef<Transfer[]>([])
  const [page, setPage] = useState(1)
  const [pagination, setPagination] = useState({ total: 0, hasMore: false })
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [removedAsset, setRemovedAsset] = useState<Asset | null>(null)
  const [preview, setPreview] = useState<string | null>(null)
  const [inspection, setInspection] = useState<string | null>(null)
  const [renaming, setRenaming] = useState<Asset | null>(null)
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const life = useRef(new AbortController())
  const requestNumber = useRef(0)
  const callbacks = useRef({ onSelect, onSourceReady })
  callbacks.current = { onSelect, onSourceReady }
  const completed = useRef(new Set<string>())
  const input = useRef<HTMLInputElement>(null)
  const refresh = useCallback(async (targetPage: number) => {
    const signal = life.current?.signal
    if (!signal || signal.aborted) return
    const sequence = ++requestNumber.current
    setLoading(true)
    try {
      const [list, settings] = await Promise.all([mediaApi.list(projectId, targetPage, signal), mediaApi.config(signal)])
      if (signal.aborted || sequence !== requestNumber.current) return
      setAssets(list.assets); setUsage(list.usage); setConfig(settings)
      setPagination({ total: list.total, hasMore: list.hasMore }); setPage(list.page); setError('')
      const existing = transfersRef.current
      const additions: Transfer[] = []
      for (const upload of list.uploads) {
        if ((upload.status === 'pending' || upload.status === 'uploading') && !existing.some((item) => item.controller.snapshot().session?.id === upload.id)) additions.push({ key: upload.id, controller: new UploadController(projectId, upload) })
      }
      if (additions.length) { transfersRef.current = [...existing, ...additions]; setTransfers(transfersRef.current) }
    } catch (failure) { if (!signal.aborted && sequence === requestNumber.current) setError(mediaErrorCode(failure)) }
    finally { if (!signal.aborted && sequence === requestNumber.current) setLoading(false) }
  }, [projectId])
  useEffect(() => {
    const controller = life.current.signal.aborted ? new AbortController() : life.current
    life.current = controller
    void refresh(1)
    const warn = (event: BeforeUnloadEvent) => {
      if (transfersRef.current.some((item) => !['complete', 'aborted', 'rejected'].includes(item.controller.snapshot().phase))) { event.preventDefault(); event.returnValue = '' }
    }
    window.addEventListener('beforeunload', warn)
    return () => { controller.abort(); requestNumber.current += 1; window.removeEventListener('beforeunload', warn); for (const item of transfersRef.current) item.controller.dispose() }
  }, [refresh])
  const transferChanged = useCallback((state: UploadProgress) => {
    if (!life.current || life.current.signal.aborted) return
    if (state.phase === 'complete' && state.session && isReadyAsset(state.session.asset) && !completed.current.has(state.session.id)) {
      completed.current.add(state.session.id)
      const asset = state.session.asset
      if (!videoOnly || asset.mediaType === 'video') callbacks.current.onSourceReady?.(asset)
      void refresh(1)
    } else if (state.phase === 'aborted' || state.phase === 'rejected') { setNotice(state.phase === 'rejected' ? 'rejectedNotice' : 'cancelNotice'); void refresh(1) }
    else if (state.phase === 'error' || state.phase === 'uploading') void refresh(1)
  }, [refresh, videoOnly])
  function start(file: File | undefined) {
    if (!file || !life.current || life.current.signal.aborted) return
    const mime = declaredMediaMime(file)
    const type = mime.startsWith('video/') ? 'video' : mime.startsWith('audio/') ? 'audio' : mime.startsWith('image/') ? 'image' : null
    if (config && type && file.size > config.limits[type]) { setError('MEDIA_TOO_LARGE'); return }
    // Server validation enforces limits before asynchronous config has loaded.
    const active = transfersRef.current.filter((entry) => ['hashing', 'initializing', 'uploading', 'completing', 'cancelling'].includes(entry.controller.snapshot().phase)).length
    if (active >= Math.min(2, config?.maxActiveUploads ?? 2) || (usage && usage.activeUploads >= usage.maxActiveUploads)) { setError('TOO_MANY_UPLOADS'); return }
    const controller = new UploadController(projectId)
    const next = { key: crypto.randomUUID(), controller }
    transfersRef.current = [...transfersRef.current, next]; setTransfers(transfersRef.current)
    setError(''); setNotice(''); controller.start(file)
  }
  async function action(operation: () => Promise<unknown>, message?: string) {
    if (busy || !life.current || life.current.signal.aborted) return
    const signal = life.current.signal
    setBusy(true); setError('')
    try {
      await operation()
      if (signal.aborted) return
      if (message) setNotice(message)
      setRenaming(null)
      await refresh(page)
    } catch (failure) { if (!signal.aborted) setError(mediaErrorCode(failure)) }
    finally { if (!signal.aborted) setBusy(false) }
  }
  return <section className="media-library" data-testid="media-library" aria-label={t('title')}>
    <header className="media-library-header"><h2>{t('title')}</h2><button type="button" className="media-button" onClick={() => void refresh(page)} disabled={loading}>{t('refresh')}</button></header>
    <div className="media-library-scroll">
      {usage && <div className="media-usage"><p>{t('usage', { used: formatMediaBytes(usage.usedBytes), reserved: formatMediaBytes(usage.reservedBytes), quota: formatMediaBytes(usage.quotaBytes) })}</p><meter min={0} max={usage.quotaBytes} value={Math.min(usage.quotaBytes, usage.usedBytes + usage.reservedBytes)} aria-label={t('title')} /><p>{t('active', { count: usage.activeUploads, max: usage.maxActiveUploads })}</p></div>}
      <div className="media-drop" onDragOver={(event) => event.preventDefault()} onDrop={(event) => { event.preventDefault(); start(event.dataTransfer.files[0]) }}>
        <p>{t('drop')}</p><button type="button" className="media-button media-button-primary" disabled={!config} onClick={() => input.current?.click()}>{t('choose')}</button>
        <input ref={input} type="file" data-testid="media-upload-input" className="media-file-input" aria-label={t('upload')} accept="video/*,audio/*,image/*,.mkv,.mov" onChange={(event) => { start(event.target.files?.[0]); event.target.value = '' }} />
        {config && <p>{t('limits', { video: formatMediaBytes(config.limits.video), audio: formatMediaBytes(config.limits.audio), image: formatMediaBytes(config.limits.image), count: config.maxActiveUploads })}</p>}
      </div>
      {videoOnly && <p className="media-note">{t('videoOnly')}</p>}
      <p className="media-note">{t('resumeNotice')}</p>
      {error && <p role="alert" className="media-error">{t([`errors.${error}`, `securityErrors.${error}`], { defaultValue: t('errors.REQUEST_FAILED') })}</p>}
      {processing.error && <p role="alert" className="media-error">{t([`errors.${processing.error}`, `securityErrors.${processing.error}`], { defaultValue: t('errors.REQUEST_FAILED') })}</p>}
      {notice && <p role="status" className="media-note">{t(notice)}</p>}
      <div className="media-transfers">{transfers.map((entry) => <UploadRow key={entry.key} controller={entry.controller} onState={transferChanged} />)}</div>
      {removedAsset && <section className="media-card" aria-label={t('delete')}><h3>{removedAsset.displayName}</h3><p className="media-note">{t('removedNotice')}</p><div className="media-actions"><button type="button" className="media-button media-button-danger" disabled={busy} onClick={() => { if (window.confirm(t('deleteConfirm'))) void action(async () => { await mediaApi.delete(removedAsset.id, life.current?.signal); if (!life.current?.signal.aborted) setRemovedAsset(null) }, 'deleted') }}>{t('delete')}</button><button type="button" className="media-button" onClick={() => setRemovedAsset(null)}>{t('dismiss')}</button></div></section>}
      {loading && <p role="status">{t('loading')}</p>}
      {!loading && assets.length === 0 && <p>{t('empty')}</p>}
      <div className="media-grid">{assets.map((asset) => <article className="media-card" key={asset.id} data-testid={`media-card-${asset.id}`} data-status={asset.uploadStatus}>
        <h3 title={asset.originalName}>{asset.displayName}</h3><p>{t(`kind.${asset.mediaType}`)} · {formatMediaBytes(asset.size)} · {t(`status.${asset.uploadStatus}`)}</p>
        {isReadyAsset(asset) && <p className="media-note">{t('pendingValidation')}</p>}
        {asset.uploadStatus === 'rejected' && <p className="media-note">{t('rejectedNotice')}</p>}
        <div className="media-actions">
          <button type="button" className="media-button" disabled={!isReadyAsset(asset)} onClick={() => setPreview(asset.id)}>{t('preview')}</button>
          {onSelect && <button type="button" className="media-button media-button-primary" aria-pressed={selectedAssetId === asset.id} disabled={!isReadyAsset(asset) || (videoOnly && asset.mediaType !== 'video')} onClick={() => { if (isReadyAsset(asset) && (!videoOnly || asset.mediaType === 'video')) callbacks.current.onSelect?.(asset) }}>{t(selectedAssetId === asset.id ? 'selected' : 'select')}</button>}
          {isReadyAsset(asset) && (asset.mediaType === 'video' || asset.mediaType === 'audio') && <button type="button" className="media-button" aria-expanded={inspection === asset.id} onClick={() => setInspection(inspection === asset.id ? null : asset.id)}>{t(inspection === asset.id ? 'inspection.close' : 'inspection.open')}</button>}
          <button type="button" className="media-button" disabled={busy} onClick={() => { setRenaming(asset); setName(asset.displayName) }}>{t('rename')}</button>
          <button type="button" className="media-button" disabled={busy || asset.uploadStatus === 'pending' || asset.uploadStatus === 'uploading'} onClick={() => { if (window.confirm(t('removeConfirm'))) void action(async () => { await mediaApi.remove(projectId, asset.id, life.current?.signal); if (!life.current?.signal.aborted) { setRemovedAsset(asset); if (preview === asset.id) setPreview(null); if (inspection === asset.id) setInspection(null) } }) }}>{t('remove')}</button>
          <button type="button" className="media-button media-button-danger" disabled={busy || asset.uploadStatus === 'pending' || asset.uploadStatus === 'uploading'} onClick={() => { if (window.confirm(t('deleteConfirm'))) void action(() => mediaApi.delete(asset.id, life.current?.signal), 'deleted') }}>{t('delete')}</button>
        </div>
        {isReadyAsset(asset) && (asset.mediaType === 'video' || asset.mediaType === 'audio') && <ProcessingStatus asset={asset} processing={processing} />}
        {inspection === asset.id && isReadyAsset(asset) && (asset.mediaType === 'video' || asset.mediaType === 'audio') && <MediaInspection asset={asset} processing={processing} />}
        {renaming?.id === asset.id && <form className="media-rename" onSubmit={(event) => { event.preventDefault(); if (name.trim()) void action(() => mediaApi.rename(asset.id, name.trim(), life.current?.signal)) }}><label>{t('name')}<input value={name} onChange={(event) => setName(event.target.value)} maxLength={200} required /></label><button type="submit" disabled={busy || !name.trim()} className="media-button">{t('save')}</button><button type="button" className="media-button" onClick={() => setRenaming(null)}>{t('dismiss')}</button></form>}
      </article>)}</div>
      <nav className="media-pagination" aria-label={t('title')}><button type="button" className="media-button" disabled={page <= 1 || loading} onClick={() => void refresh(page - 1)}>{t('previous')}</button><span>{t('page', { page, total: pagination.total })}</span><button type="button" className="media-button" disabled={!pagination.hasMore || loading} onClick={() => void refresh(page + 1)}>{t('next')}</button></nav>
      {preview && <section className="media-library-preview"><button type="button" className="media-button" onClick={() => setPreview(null)}>{t('dismiss')}</button><MediaPreview assetId={preview} scopeKey={scopeKey} /></section>}
    </div>
  </section>
}

function UploadRow({ controller, onState }: { controller: UploadController; onState: (state: UploadProgress) => void }) {
  const { t } = useTranslation('media')
  const [state, setState] = useState(controller.snapshot())
  const latest = useRef(onState)
  latest.current = onState
  const previousPhase = useRef('')
  useEffect(() => controller.subscribe((next) => {
    setState(next)
    if (previousPhase.current !== next.phase) { previousPhase.current = next.phase; latest.current(next) }
  }), [controller])
  const file = useRef<HTMLInputElement>(null)
  const percent = state.size > 0 ? Math.min(100, Math.round(state.loaded / state.size * 100)) : 0
  const running = ['hashing', 'initializing', 'uploading', 'completing', 'cancelling'].includes(state.phase)
  const session: Upload | null = state.session
  return <article className="media-upload-row" data-testid={`upload-row-${session?.id ?? 'new'}`} data-status={state.phase}>
    <h3>{state.fileName}</h3><p role="status">{t(state.phase === 'rejected' ? 'phaseRejected' : `phase.${state.phase}`)}</p>
    {state.phase === 'hashing' ? <><progress max={state.size || 1} value={state.hashed} aria-label={t('phase.hashing')} /><p>{t('hashProgress', { percent: state.size ? Math.round(state.hashed / state.size * 100) : 0 })}</p></> : <><progress max={state.size || 1} value={state.loaded} aria-label={t('phase.uploading')} /><p>{t('uploadProgress', { loaded: formatMediaBytes(state.loaded), size: formatMediaBytes(state.size), percent })}</p></>}
    {state.phase === 'uploading' && <p>{t('speed', { speed: formatMediaBytes(state.bytesPerSecond), eta: state.etaSeconds === null ? t('etaUnknown') : t('etaSeconds', { count: Math.ceil(state.etaSeconds) }) })}</p>}
    {state.error && <p role="alert" className="media-error">{t([`errors.${state.error}`, `securityErrors.${state.error}`], { defaultValue: t('errors.REQUEST_FAILED') })}</p>}
    {state.phase === 'paused' && <p className="media-note">{t('resumeHash')}</p>}
    <div className="media-actions">
      {(state.phase === 'paused' || state.phase === 'error') && <><button type="button" className="media-button" onClick={() => file.current?.click()}>{t('resume')}</button><input className="media-file-input" ref={file} type="file" aria-label={t('resume')} data-testid={`media-resume-input-${session?.id ?? 'new'}`} onChange={(event) => { const original = event.target.files?.[0]; if (original) controller.start(original); event.target.value = '' }} /></>}
      {state.phase === 'error' && <button type="button" className="media-button" onClick={() => controller.retry()}>{t('retry')}</button>}
      {!['complete', 'aborted', 'rejected'].includes(state.phase) && <button type="button" className="media-button media-button-danger" disabled={state.phase === 'cancelling'} onClick={() => { if (window.confirm(t('cancelConfirm'))) void controller.cancel() }}>{t('cancel')}</button>}
    </div>
    {(running || state.phase === 'error') && <p className="media-note">{t('resumeNotice')}</p>}
    {state.phase === 'aborted' && <p className="media-note">{t('cancelNotice')}</p>}
    {state.phase === 'rejected' && <p className="media-note">{t('rejectedNotice')}</p>}
  </article>
}
