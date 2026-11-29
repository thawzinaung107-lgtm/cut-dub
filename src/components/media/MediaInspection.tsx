import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { MediaApiError, mediaApi, mediaErrorCode, type Asset } from '../../lib/media'
import { mediaManifestSchema, processingApi, type MediaManifest, type ProcessingType } from '../../lib/processing'
import type { ProcessingState } from './ProcessingStatus'

const operations: { type: Exclude<ProcessingType, 'media_probe'>; label: string; videoOnly?: boolean }[] = [
  { type: 'scene_detect', label: 'scenes', videoOnly: true },
  { type: 'keyframe_extract', label: 'keyframes', videoOnly: true },
  { type: 'thumbnail_generate', label: 'thumbnails', videoOnly: true },
  { type: 'audio_extract', label: 'audio' },
  { type: 'waveform_generate', label: 'waveform' },
  { type: 'proxy_generate', label: 'proxy', videoOnly: true },
]
const running = (status: string) => status === 'queued' || status === 'running' || status === 'cancelling'
const time = (us: number) => {
  const seconds = Math.floor(us / 1_000_000)
  return `${Math.floor(seconds / 3600) ? `${Math.floor(seconds / 3600)}:` : ''}${String(Math.floor(seconds / 60) % 60).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`
}
const hasProbe = (asset: Asset, processing: ProcessingState) => {
  const probe = asset.codecMetadata?.probe ?? processing.jobs[asset.id]?.outputMetadata?.probe
  if (!probe || typeof probe !== 'object' || Array.isArray(probe)) return false
  const duration = (probe as Record<string, unknown>).duration
  return typeof duration === 'number' && Number.isFinite(duration) && duration > 0
}
const signedValid = (signed: { url: string; expiresAt: string }) => {
  const remaining = Date.parse(signed.expiresAt) - Date.now()
  if (!Number.isFinite(remaining) || remaining <= 1000) throw new MediaApiError('INVALID_RESPONSE')
  return remaining
}
type PrivateLink = { url: string; expiresAt: string }

export default function MediaInspection({ asset, processing }: { asset: Asset; processing: ProcessingState }) {
  const { t } = useTranslation('media')
  const jobs = processing.byType
  const fingerprint = operations.map(({ type }) => {
    const job = jobs[`${asset.id}:${type}`]
    return `${type}:${job?.status === 'completed' ? job.id : ''}`
  }).join('|')
  const [manifests, setManifests] = useState<Partial<Record<ProcessingType, MediaManifest>>>({})
  const [links, setLinks] = useState<Record<string, PrivateLink>>({})
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [refresh, setRefresh] = useState(0)
  const [playerSource, setPlayerSource] = useState<'original' | 'proxy'>('original')
  const [playbackError, setPlaybackError] = useState(false)
  const player = useRef<HTMLMediaElement | null>(null)
  const restore = useRef<{ time: number; playing: boolean } | null>(null)
  const seekTo = (us: number) => { if (player.current) { try { player.current.currentTime = us / 1_000_000 } catch { setPlaybackError(true) } } }
  const retryLoad = useCallback(() => setRefresh((count) => count + 1), [])
  const completed = operations.flatMap(({ type }) => {
    const job = jobs[`${asset.id}:${type}`]
    return job?.status === 'completed' ? [{ type, job }] : []
  })

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    let timer: number | undefined
    let failed = false
    const load = async () => {
      setLoading(true)
      setError('')
      setPlaybackError(false)
      setLinks({})
      setManifests({})
      const nextManifests: Partial<Record<ProcessingType, MediaManifest>> = {}
      const nextLinks: Record<string, PrivateLink> = {}
      let minimumExpiry = Number.POSITIVE_INFINITY
      const addLink = (id: string, link: PrivateLink) => { minimumExpiry = Math.min(minimumExpiry, signedValid(link)); nextLinks[id] = link }
      try {
        try {
          const original = await mediaApi.url(asset.id, 'inline', signal)
          addLink('original', original)
        } catch (cause) {
          if (cause instanceof MediaApiError && [401, 403].includes(cause.status)) throw cause
          failed = true
        }
        for (const { type, job } of completed) {
          try {
            const response = await processingApi.results(job.id, signal)
            if (response.job.id !== job.id || response.job.assetId !== asset.id || response.job.type !== type || response.job.status !== 'completed' || !response.result) throw new MediaApiError('INVALID_RESPONSE')
            const result = mediaManifestSchema.parse(response.result)
            if (result.type !== type || result.sourceAssetId !== asset.id || result.partial) throw new MediaApiError('INVALID_RESPONSE')
            nextManifests[type] = result
          } catch (cause) { if (signal.aborted) return; failed = true; if (cause instanceof MediaApiError && [401, 403].includes(cause.status)) throw cause }
        }
        const artifacts = Object.entries(nextManifests).flatMap(([type, manifest]) => {
          const job = jobs[`${asset.id}:${type}`]
          return job && manifest ? manifest.artifacts.filter((artifact) => artifact.mimeType.startsWith('video/') || artifact.mimeType.startsWith('audio/') || artifact.mimeType.startsWith('image/')).map((artifact) => ({ job, artifact })) : []
        })
        for (let index = 0; index < artifacts.length; index += 8) {
          await Promise.all(artifacts.slice(index, index + 8).map(async ({ job, artifact }) => {
            try {
              const link = await processingApi.artifactUrl(job.id, artifact.id, signal)
              if (!signal.aborted) addLink(artifact.id, link)
            } catch (cause) { if (signal.aborted) return; failed = true; if (cause instanceof MediaApiError && [401, 403].includes(cause.status)) throw cause }
          }))
        }
        if (signal.aborted) return
        if (player.current && !player.current.paused) restore.current = { time: player.current.currentTime, playing: true }
        else if (player.current) restore.current = { time: player.current.currentTime, playing: false }
        setManifests(nextManifests)
        setLinks(nextLinks)
        setError(failed ? 'inspection.unavailable' : '')
        setLoading(false)
        // Never retain signed links past expiry, including in a background tab.
        if (Number.isFinite(minimumExpiry)) {
          const delay = Math.max(1000, minimumExpiry - Math.min(30_000, minimumExpiry / 3))
          timer = window.setTimeout(() => {
            if (player.current) restore.current = { time: player.current.currentTime, playing: !player.current.paused && !player.current.ended }
            setLinks({})
            setPlaybackError(true)
            if (!document.hidden) retryLoad()
          }, Math.min(delay, 2_147_483_647))
        }
      } catch (cause) {
        if (!signal.aborted) { setLinks({}); setManifests({}); setError(mediaErrorCode(cause)); setLoading(false) }
      }
    }
    void load()
    const visibility = () => { if (!document.hidden) retryLoad() }
    document.addEventListener('visibilitychange', visibility)
    return () => { controller.abort(); clearTimeout(timer); document.removeEventListener('visibilitychange', visibility) }
  }, [asset.id, fingerprint, refresh, retryLoad])
  useEffect(() => () => {
    const current = player.current
    if (current) { current.pause(); current.removeAttribute('src'); current.load() }
  }, [asset.id])

  const scenes = manifests.scene_detect?.scenes ?? []
  const frames = [ ...(manifests.thumbnail_generate?.frames ?? []), ...(manifests.keyframe_extract?.frames ?? []) ]
  const framesWithLinks = frames.map((frame) => ({ ...frame, url: links[frame.artifactId]?.url })).filter((frame) => frame.url)
  const peaks = manifests.waveform_generate?.waveform?.peaks ?? []
  const proxyArtifact = manifests.proxy_generate?.artifacts.find((artifact) => artifact.mimeType.startsWith('video/'))
  const audioArtifact = manifests.audio_extract?.artifacts.find((artifact) => artifact.mimeType.startsWith('audio/'))
  const proxyLink = proxyArtifact ? links[proxyArtifact.id] : undefined
  const audioLink = audioArtifact ? links[audioArtifact.id] : undefined
  const source = playerSource === 'proxy' ? proxyLink?.url : links.original?.url
  const busy = processing.busy !== null
  const switchSource = (choice: 'original' | 'proxy') => {
    if (player.current) restore.current = { time: player.current.currentTime, playing: !player.current.paused && !player.current.ended }
    setPlayerSource(choice)
    setPlaybackError(false)
  }
  return <section className="media-inspection" aria-label={t('inspection.title')}>
    <h4>{t('inspection.title')}</h4>
    {loading && <p role="status">{t('inspection.loading')}</p>}
    {error && <p role="alert" className="media-error">{t([`errors.${error}`, error], { defaultValue: t('inspection.unavailable') })} <button type="button" className="media-button" onClick={retryLoad}>{t('inspection.retryLoad')}</button></p>}
    {!loading && !error && !operations.some(({ type }) => jobs[`${asset.id}:${type}`]) && <p className="media-note">{t('inspection.empty')}</p>}
    {operations.filter((operation) => !operation.videoOnly || asset.mediaType === 'video').map(({ type, label }) => {
      const job = jobs[`${asset.id}:${type}`]
      const name = t(`inspection.${label}`)
      const probe = asset.codecMetadata?.probe ?? processing.jobs[asset.id]?.outputMetadata?.probe
      const verifiedAudio = probe && typeof probe === 'object' && !Array.isArray(probe) && (probe as Record<string, unknown>).audioCodec
      const unavailableAudio = (type === 'audio_extract' || type === 'waveform_generate') && hasProbe(asset, processing) && !verifiedAudio
      return <div className="media-inspection-job" key={type}>
        <span role="status">{t('inspection.status', { name, status: t(`processing.status.${job?.status ?? 'unprobed'}`) })}{job && running(job.status) ? ` · ${job.progress}%` : ''}</span>
        {job && running(job.status) && <progress max={100} value={job.progress} aria-label={t('inspection.progress', { name })} />}
        {job?.status === 'failed' && <span className="media-error">{t(`inspection.errors.${job.errorCode}`, { defaultValue: t('inspection.errors.REQUEST_FAILED') })}</span>}
        {!hasProbe(asset, processing) && !job && <p className="media-note">{t('inspection.probeRequired')}</p>}
        {unavailableAudio && !job && <p className="media-note">{t('inspection.audioRequired')}</p>}
        <div className="media-actions">
          {(!job || job.status === 'cancelled') && <button type="button" className="media-button" disabled={!processing.loaded || !hasProbe(asset, processing) || unavailableAudio || busy} onClick={() => processing.run(asset.id, 'generate', type)}>{t('inspection.generate', { name })}</button>}
          {job?.status === 'failed' && job.retryable && <button type="button" className="media-button" disabled={busy} onClick={() => processing.run(asset.id, 'retry', type)}>{t('inspection.retry', { name })}</button>}
          {job && running(job.status) && <button type="button" className="media-button" disabled={busy || job.status === 'cancelling'} onClick={() => processing.run(asset.id, 'cancel', type)}>{t('inspection.cancel', { name })}</button>}
        </div>
      </div>
    })}
    {!loading && <>
      <div className="media-actions media-playback-choices">
        <button type="button" className="media-button" aria-pressed={playerSource === 'original'} onClick={() => switchSource('original')}>{t('inspection.original')}</button>
        {asset.mediaType === 'video' && <button type="button" className="media-button" aria-pressed={playerSource === 'proxy'} disabled={!proxyLink} onClick={() => switchSource('proxy')}>{t('inspection.proxy')}</button>}
      </div>
      {source && !playbackError && <div className="media-preview-surface">
        {asset.mediaType === 'video' ? <video ref={(element) => { player.current = element }} key={source} src={source} controls playsInline preload="metadata" onLoadedMetadata={() => { const previous = restore.current; if (previous && player.current) { player.current.currentTime = previous.time; if (previous.playing) void player.current.play().catch(() => { /* A user gesture may be required after renewal. */ }); restore.current = null } }} onError={() => setPlaybackError(true)} /> : <audio ref={(element) => { player.current = element }} key={source} src={source} controls preload="metadata" onLoadedMetadata={() => { const previous = restore.current; if (previous && player.current) { player.current.currentTime = previous.time; if (previous.playing) void player.current.play().catch(() => { /* A user gesture may be required after renewal. */ }); restore.current = null } }} onError={() => setPlaybackError(true)} />}
      </div>}
      {(playbackError || !source) && <p role="alert" className="media-error">{t(playbackError ? 'inspection.linkExpired' : playerSource === 'proxy' ? 'inspection.noProxy' : 'inspection.originalUnavailable')} <button type="button" className="media-button" onClick={retryLoad}>{t('inspection.retryLoad')}</button></p>}
      {scenes.length > 0 && <section className="media-scenes" aria-label={t('inspection.scenes')}><h5>{t('inspection.sceneCount', { count: scenes.length })}</h5><div className="media-scenes-list">{scenes.map((scene, index) => <button type="button" className="media-button" key={`${scene.startUs}:${index}`} onClick={() => seekTo(scene.startUs)} aria-label={t('inspection.seekSceneRange', { index: index + 1, start: time(scene.startUs), end: time(scene.endUs) })}>{t('inspection.sceneRange', { index: index + 1, start: time(scene.startUs), end: time(scene.endUs) })}</button>)}</div></section>}
      {manifests.scene_detect && !scenes.length && <p className="media-note">{t('inspection.noScenes')}</p>}
      {framesWithLinks.length > 0 && <section className="media-frames" aria-label={t('inspection.thumbnails')}><h5>{t('inspection.thumbnails')}</h5><div className="media-frame-grid">{framesWithLinks.map((frame) => <button key={frame.artifactId} type="button" onClick={() => seekTo(frame.timeUs)} aria-label={t('inspection.seekFrame', { time: time(frame.timeUs) })}><img src={frame.url} alt={t('inspection.frameAt', { time: time(frame.timeUs) })} loading="lazy" /><span>{time(frame.timeUs)}</span></button>)}</div></section>}
      {(manifests.keyframe_extract || manifests.thumbnail_generate) && !framesWithLinks.length && <p className="media-note">{t('inspection.noThumbnails')}</p>}
      {peaks.length > 0 && <section className="media-waveform" aria-label={t('inspection.waveform')}><h5>{t('inspection.waveform')}</h5><Waveform peaks={peaks} durationUs={manifests.waveform_generate?.durationUs ?? 0} onSeek={seekTo} /></section>}
      {manifests.waveform_generate && !peaks.length && <p className="media-note">{t('inspection.noWaveform')}</p>}
      {audioLink && <section className="media-extracted-audio"><h5>{t('inspection.audio')}</h5><audio key={audioLink.url} controls preload="metadata" src={audioLink.url} /></section>}
      {manifests.audio_extract && !audioLink && <p className="media-note">{t('inspection.noAudio')}</p>}
    </>}
  </section>
}

function Waveform({ peaks, durationUs, onSeek }: { peaks: number[]; durationUs: number; onSeek: (timeUs: number) => void }) {
  const { t } = useTranslation('media')
  // Aggregate actual server peaks into at most 400 bins; never synthesize missing samples.
  const count = Math.min(peaks.length, 400)
  const bars = Array.from({ length: count }, (_, index) => {
    const start = Math.floor(index * peaks.length / count)
    const end = Math.max(start + 1, Math.floor((index + 1) * peaks.length / count))
    let highest = 0
    for (let sample = start; sample < end; sample += 1) highest = Math.max(highest, peaks[sample])
    return highest
  })
  const path = bars.map((peak, index) => `M${index + .5} ${25 - peak * 24}V${25 + peak * 24}`).join(' ')
  return <button type="button" className="media-waveform-seek" aria-label={t('inspection.waveform')} disabled={!durationUs} onClick={(event) => {
    const bounds = event.currentTarget.getBoundingClientRect()
    if (bounds.width > 0) onSeek(Math.floor(Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width)) * durationUs))
  }}><svg viewBox={`0 0 ${bars.length} 50`} preserveAspectRatio="none" role="img" aria-label={t('inspection.waveform')}><path d={path} stroke="currentColor" strokeWidth=".8" fill="none" /></svg></button>
}
