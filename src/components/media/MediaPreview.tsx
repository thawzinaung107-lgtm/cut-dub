import '../../lib/mediaLocale'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { mediaApi, isReadyAsset, type Asset } from '../../lib/media'
import './media.css'

/** Native original playback only; no transcoding, codec validation or processing claim.
 * scopeKey identifies the account/project and resets all signed links when changed.
 * playbackRate, muted and volume affect preview only, never the stored original.
 */
export interface MediaPreviewProps {
  assetId: string | null
  playbackRate?: number
  muted?: boolean
  volume?: number
  scopeKey?: string
}
export default function MediaPreview(props: MediaPreviewProps) {
  return <PreviewScope key={`${props.scopeKey ?? ''}:${props.assetId ?? ''}`} {...props} />
}
function playbackTime(seconds: number) {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00'
  const whole = Math.floor(seconds)
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`
}
function PreviewScope({ assetId, playbackRate = 1, muted = false, volume = 1 }: MediaPreviewProps) {
  const { t } = useTranslation('media')
  const [asset, setAsset] = useState<Asset | null>(null)
  const [source, setSource] = useState<{ url: string; expiresAt: string } | null>(null)
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed' | 'unsupported' | 'notReady'>('loading')
  const [duration, setDuration] = useState(0)
  const [position, setPosition] = useState(0)
  const media = useRef<HTMLMediaElement | null>(null)
  const life = useRef<AbortController | null>(null)
  const timer = useRef<number | undefined>(undefined)
  const activeRequest = useRef<AbortSignal | null>(null)
  const restore = useRef<{ time: number; playing: boolean } | null>(null)
  const failureGeneration = useRef(0)
  const refreshRef = useRef<() => Promise<void>>(async () => undefined)
  const stop = useCallback((failure: 'failed' | 'unsupported' | 'notReady') => {
    failureGeneration.current += 1
    window.clearTimeout(timer.current)
    timer.current = undefined
    media.current?.pause()
    setStatus(failure)
  }, [])
  const refresh = useCallback(async () => {
    const signal = life.current?.signal
    if (!assetId || !signal || signal.aborted || activeRequest.current) return
    activeRequest.current = signal
    window.clearTimeout(timer.current)
    timer.current = undefined
    const generation = failureGeneration.current
    try {
      const [detail, signed] = await Promise.all([mediaApi.get(assetId, signal), mediaApi.url(assetId, 'inline', signal)])
      if (signal.aborted || generation !== failureGeneration.current) return
      if (!isReadyAsset(detail.asset)) { stop('notReady'); return }
      const remaining = Date.parse(signed.expiresAt) - Date.now()
      // A bad/expired response must never cause a refresh loop.
      if (!Number.isFinite(remaining) || remaining <= 1000) { stop('failed'); return }
      const player = media.current
      if (player) restore.current = { time: player.currentTime, playing: !player.paused && !player.ended }
      setAsset(detail.asset); setSource(signed); setStatus('ready')
      const delay = Math.min(2147483647, Math.max(1000, remaining - Math.min(30000, remaining / 3)))
      timer.current = window.setTimeout(() => { void refreshRef.current() }, delay)
    } catch { if (!signal.aborted) stop('failed') }
    finally { if (activeRequest.current === signal) activeRequest.current = null }
  }, [assetId, stop])
  refreshRef.current = refresh
  useEffect(() => {
    const controller = new AbortController()
    life.current = controller
    if (assetId) void refresh()
    return () => {
      controller.abort()
      window.clearTimeout(timer.current)
      timer.current = undefined
      if (activeRequest.current === controller.signal) activeRequest.current = null
      const player = media.current
      if (player) { player.pause(); player.removeAttribute('src'); player.load() }
      restore.current = null
    }
  }, [assetId, refresh])
  useEffect(() => {
    const player = media.current
    if (player) {
      player.playbackRate = Number.isFinite(playbackRate) && playbackRate > 0 ? playbackRate : 1
      player.muted = muted
      player.volume = Math.max(0, Math.min(1, Number.isFinite(volume) ? volume : 1))
    }
  }, [playbackRate, muted, volume, source])
  function metadata() {
    const player = media.current
    if (!player || life.current?.signal.aborted) return
    const actualDuration = Number.isFinite(player.duration) ? player.duration : asset?.duration ?? 0
    setDuration(actualDuration)
    const previous = restore.current
    restore.current = null
    if (previous) {
      if (Number.isFinite(previous.time) && previous.time > 0) {
        try { player.currentTime = actualDuration > 0 ? Math.min(previous.time, actualDuration) : previous.time } catch { /* Native controls remain available when this original cannot seek. */ }
      }
      if (previous.playing) void player.play().catch(() => { /* Browser gesture policy may require pressing native Play again. */ })
    }
    setPosition(player.currentTime)
  }
  function playbackError() {
    const code = media.current?.error?.code
    stop(code === 3 || code === 4 ? 'unsupported' : 'failed')
  }
  async function download() {
    const signal = life.current?.signal
    if (!assetId || !signal || signal.aborted) return
    try {
      const signed = await mediaApi.url(assetId, 'attachment', signal)
      if (signal.aborted) return
      const link = document.createElement('a')
      link.href = signed.url; link.rel = 'noopener noreferrer'; link.target = '_blank'
      link.click()
    } catch { if (!signal.aborted) stop('failed') }
  }
  if (!assetId) return <div className="media-preview" data-testid="media-preview"><p>{t('noPreview')}</p></div>
  return <section className="media-preview" data-testid="media-preview" aria-label={t('preview')}>
    {status === 'loading' && <p role="status">{t('previewLoading')}</p>}
    {status === 'notReady' && <p role="alert">{t('notReady')}</p>}
    {status === 'failed' && <p role="alert" className="media-error">{t('previewFailed')}</p>}
    {status === 'unsupported' && <p role="alert" className="media-note">{t('unsupported')}</p>}
    {asset && source && isReadyAsset(asset) && <>
      <h3>{asset.displayName}</h3>
      <div className="media-preview-surface" hidden={status !== 'ready'}>
        {asset.mediaType === 'video' && <video ref={(element) => { media.current = element }} src={source.url} controls playsInline preload="metadata" onLoadedMetadata={metadata} onDurationChange={() => { const value = media.current?.duration; if (value && Number.isFinite(value)) setDuration(value) }} onTimeUpdate={() => setPosition(media.current?.currentTime ?? 0)} onError={playbackError} />}
        {asset.mediaType === 'audio' && <audio ref={(element) => { media.current = element }} src={source.url} controls preload="metadata" onLoadedMetadata={metadata} onDurationChange={() => { const value = media.current?.duration; if (value && Number.isFinite(value)) setDuration(value) }} onTimeUpdate={() => setPosition(media.current?.currentTime ?? 0)} onError={playbackError} />}
        {asset.mediaType === 'image' && <img src={source.url} alt={asset.displayName} onError={() => stop('unsupported')} />}
      </div>
      {asset.mediaType !== 'image' && status === 'ready' && <div className="media-seek"><p>{duration > 0 ? t('duration', { duration: playbackTime(duration) }) : t('unknownDuration')}</p>{duration > 0 && <label>{t('seek')}<input type="range" min={0} max={duration} step={0.1} value={Math.min(position, duration)} onChange={(event) => { const value = Number(event.target.value); if (media.current) { try { media.current.currentTime = value; setPosition(value) } catch { stop('unsupported') } } }} /><span>{playbackTime(position)} / {playbackTime(duration)}</span></label>}</div>}
      <p className="media-note">{t('pendingValidation')}</p>
      <button type="button" className="media-button" onClick={() => void download()}>{t('download')}</button>
    </>}
    {(status === 'failed' || status === 'unsupported' || status === 'notReady') && <button type="button" className="media-button" onClick={() => { const player = media.current; if (player) { player.pause(); player.load() } setStatus('loading'); void refresh() }}>{t('retryLoad')}</button>}
  </section>
}
