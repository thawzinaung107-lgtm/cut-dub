import '../lib/voiceLocale'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { voiceCreateSchema } from '../../shared/voice'
import { recapApi, type RecapRun, type RecapVersion } from '../lib/recap'
import { voiceApi, voiceActive, voiceErrorCode, type VoiceConfig, type VoiceRun, type VoiceVersion } from '../lib/voice'
import { MediaApiError } from '../lib/media'
import './DubbingPanel.css'

const seconds = (us: number) => (us / 1_000_000).toFixed(3)
function saveBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob), anchor = document.createElement('a')
  anchor.href = url; anchor.download = filename; anchor.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}
/** Signed URLs are acquired on demand, never persisted as artifact identities. */
function AudioPlayer({ runId, version, artifactId, label }: { runId: string; version?: number; artifactId?: string; label: string }) {
  const { t } = useTranslation('voice')
  const [url, setUrl] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState('')
  const controller = useRef<AbortController | null>(null)
  useEffect(() => () => controller.current?.abort(), [])
  async function load() {
    controller.current?.abort()
    const c = new AbortController(); controller.current = c
    setBusy(true); setError('')
    try { const audio = await voiceApi.audio(runId, version, artifactId, c.signal); if (!c.signal.aborted) setUrl(audio.url) }
    catch (cause) { if (!c.signal.aborted) setError(voiceErrorCode(cause)) }
    finally { if (!c.signal.aborted) setBusy(false) }
  }
  return <div className="voice-player"><button className="project-secondary" type="button" disabled={busy} onClick={() => void load()}>{url ? t('reloadAudio') : label}</button>{url && <audio aria-label={label} controls preload="metadata" src={url} onError={() => setError('AUDIO_PLAYBACK_FAILED')} />}{error && <p role="alert">{t(`errors.${error}`, { defaultValue: t('errors.REQUEST_FAILED') })}</p>}</div>
}

export default function DubbingPanel({ projectId }: { projectId: string }) {
  return <Panel key={projectId} projectId={projectId} />
}
function Panel({ projectId }: { projectId: string }) {
  const { t } = useTranslation('voice')
  const [recaps, setRecaps] = useState<RecapRun[]>([]), [recapId, setRecapId] = useState('')
  const [scripts, setScripts] = useState<RecapVersion[]>([]), [scriptId, setScriptId] = useState('')
  const [voices, setVoices] = useState<VoiceConfig[]>([]), [voiceId, setVoiceId] = useState(''), [consent, setConsent] = useState(false)
  const [runs, setRuns] = useState<VoiceRun[]>([]), [runId, setRunId] = useState(''), [versions, setVersions] = useState<VoiceVersion[]>([])
  const [viewedVersion, setViewedVersion] = useState<number | null>(null), [timeline, setTimeline] = useState<VoiceVersion | null>(null)
  const [preview, setPreview] = useState<VoiceRun | null>(null), [busy, setBusy] = useState(false), [error, setError] = useState(''), [refresh, setRefresh] = useState(0)
  const [regenerationConsent, setRegenerationConsent] = useState(false)
  const actions = useRef(new Set<AbortController>()), epoch = useRef(0), pending = useRef<{ signature: string; key: string } | null>(null)
  const selectedVoice = voices.find(v => v.id === voiceId), selected = runs.find(r => r.id === runId)
  const voiceSignature = JSON.stringify(selectedVoice ?? null)
  const activeScript = recaps.find(r => r.id === recapId)?.activeVersionId
  const revision = viewedVersion ?? selected?.activeVersion ?? null
  const data = timeline?.runId === runId && timeline.version === revision ? timeline : null
  const editable = selected?.state === 'completed' && revision === selected.activeVersion
  useEffect(() => () => { epoch.current++; for (const c of actions.current) c.abort() }, [])
  useEffect(() => { setConsent(false) }, [recapId, scriptId, voiceSignature])
  useEffect(() => { setRegenerationConsent(false) }, [runId, revision, selected?.voice.id, selected?.voice.providerId])
  useEffect(() => { setPreview(null) }, [voiceSignature])
  useEffect(() => {
    const c = new AbortController(); let timer: number
    async function poll() {
      const captured = epoch.current
      try {
        const [r, v, d] = await Promise.all([recapApi.list(projectId, c.signal), voiceApi.voices(c.signal), voiceApi.list(projectId, c.signal)])
        if (c.signal.aborted || captured !== epoch.current || actions.current.size) return
        const completed = r.runs.filter(x => x.state === 'completed')
        setRecaps(completed); setRecapId(id => completed.some(x => x.id === id) ? id : completed[0]?.id ?? '')
        const enabled = v.voices.filter(x => x.enabled)
        setVoices(enabled); setVoiceId(id => enabled.some(x => x.id === id) ? id : enabled[0]?.id ?? '')
        setRuns(d.runs); setRunId(id => d.runs.some(x => x.id === id) ? id : d.runs[0]?.id ?? '')
      } catch (cause) { if (!c.signal.aborted && captured === epoch.current) setError(voiceErrorCode(cause)) }
      finally { if (!c.signal.aborted) timer = window.setTimeout(() => void poll(), 2000) }
    }
    void poll()
    return () => { c.abort(); window.clearTimeout(timer) }
  }, [projectId, refresh])
  useEffect(() => {
    const c = new AbortController(); setScripts([]); setScriptId('')
    if (recapId) void recapApi.versions(recapId, c.signal).then(r => {
      if (c.signal.aborted) return
      setScripts(r.versions); setScriptId((r.versions.find(v => v.id === activeScript) ?? r.versions[0])?.id ?? '')
    }).catch(cause => { if (!c.signal.aborted) setError(voiceErrorCode(cause)) })
    return () => c.abort()
  }, [recapId, activeScript])
  useEffect(() => {
    const c = new AbortController(); setVersions([])
    if (runId) void voiceApi.versions(runId, c.signal).then(r => { if (!c.signal.aborted) setVersions(r.versions) }).catch(cause => { if (!c.signal.aborted) setError(voiceErrorCode(cause)) })
    return () => c.abort()
  }, [runId, selected?.activeVersion, refresh])
  useEffect(() => {
    const c = new AbortController(); setTimeline(null)
    if (runId && revision !== null) void voiceApi.timeline(runId, revision, c.signal).then(r => { if (!c.signal.aborted) setTimeline(r.version) }).catch(cause => { if (!c.signal.aborted) setError(voiceErrorCode(cause)) })
    return () => c.abort()
  }, [runId, revision, refresh])
  const previewId = preview && voiceActive(preview.state) ? preview.id : null
  useEffect(() => {
    const c = new AbortController(); let timer: number
    async function poll() {
      try { const r = await voiceApi.get(previewId!, c.signal); if (!c.signal.aborted) { setPreview(r.run); if (voiceActive(r.run.state)) timer = window.setTimeout(() => void poll(), 1000) } }
      catch (cause) { if (!c.signal.aborted) { setError(voiceErrorCode(cause)); timer = window.setTimeout(() => void poll(), 2000) } }
    }
    if (previewId) void poll()
    return () => { c.abort(); window.clearTimeout(timer) }
  }, [previewId])
  async function perform(action: (s: AbortSignal, current: () => boolean) => Promise<void>) {
    if (actions.current.size) return
    const c = new AbortController(), captured = ++epoch.current
    actions.current.add(c); setBusy(true); setError('')
    const current = () => !c.signal.aborted && captured === epoch.current
    try { await action(c.signal, current) }
    catch (cause) { if (current()) setError(voiceErrorCode(cause)) }
    finally { actions.current.delete(c); if (current()) { setBusy(false); setRefresh(x => x + 1) } }
  }
  function update(run: VoiceRun) { setRuns(old => [run, ...old.filter(r => r.id !== run.id)]) }
  function start() {
    if (!selectedVoice || !consent) return
    const parsed = voiceCreateSchema.safeParse({ recapRunId: recapId, scriptVersionId: scriptId, voiceConfigId: voiceId, consent: true, expectedProviderId: selectedVoice.providerId })
    if (!parsed.success) { setError('INVALID_VOICE_REQUEST'); return }
    const signature = JSON.stringify(parsed.data)
    if (pending.current?.signature !== signature) pending.current = { signature, key: crypto.randomUUID() }
    const key = pending.current.key
    void perform(async (s, current) => {
      const r = await voiceApi.start(projectId, parsed.data, key, s)
      if (current()) { pending.current = null; update(r.run); setRunId(r.run.id); setViewedVersion(null); setConsent(false) }
    })
  }
  function regenerate(lineId: string) {
    if (!editable || revision === null || !regenerationConsent) return
    const signature = `regenerate:${runId}:${revision}:${lineId}`
    if (pending.current?.signature !== signature) pending.current = { signature, key: crypto.randomUUID() }
    const key = pending.current.key
    void perform(async (s, current) => {
      const r = await voiceApi.regenerate(runId, lineId, revision, key, s)
      if (current()) { pending.current = null; update(r.run); setViewedVersion(null); setRegenerationConsent(false) }
    })
  }
  function download(format: 'audio' | 'srt' | 'vtt') {
    if (revision === null) return
    void perform(async (s, current) => {
      if (format === 'audio') {
        const signed = await voiceApi.audio(runId, revision, undefined, s)
        const response = await fetch(signed.url, { signal: s })
        if (!response.ok) throw new MediaApiError('VOICE_STORAGE_FAILED')
        const blob = await response.blob()
        if (current()) saveBlob(blob, `voiceover-${runId}-v${revision}.wav`)
      } else {
        const text = await voiceApi.export(runId, revision, format, s)
        if (current()) saveBlob(new Blob([text], { type: format === 'vtt' ? 'text/vtt;charset=utf-8' : 'application/x-subrip;charset=utf-8' }), `voiceover-${runId}-v${revision}.${format}`)
      }
    })
  }
  return <section className="dubbing-panel" data-testid="dubbing-panel">
    <h2>{t('title')}</h2><p>{t('intro')}</p>
    {error && <p role="alert">{t(`errors.${error}`, { defaultValue: t('errors.REQUEST_FAILED') })}</p>}
    <div className="voice-controls">
      <label>{t('recap')}<select data-testid="voice-recap" value={recapId} disabled={busy} onChange={e => setRecapId(e.target.value)}><option value="" disabled>{t('chooseRecap')}</option>{recaps.map(r => <option key={r.id} value={r.id}>{r.targetLanguage} · {r.id.slice(0, 8)}</option>)}</select></label>
      <label>{t('scriptVersion')}<select data-testid="voice-script-version" value={scriptId} disabled={busy} onChange={e => setScriptId(e.target.value)}><option value="" disabled>{t('chooseScript')}</option>{scripts.map(v => <option key={v.id} value={v.id}>{t('versionNumber', { version: v.version })} · {t(`provenance.${v.provenance}`)}</option>)}</select></label>
      <label>{t('voice')}<select data-testid="voice-config" value={voiceId} disabled={busy} onChange={e => setVoiceId(e.target.value)}><option value="" disabled>{t('chooseVoice')}</option>{voices.map(v => <option key={v.id} value={v.id}>{v.displayName} · {v.language}</option>)}</select></label>
    </div>
    {!recapId && <p>{t('sourceRequired')}</p>}{!voices.length && <p>{t('voiceRequired')}</p>}
    {selectedVoice && <div className="voice-consent"><p>{t('providerNotice', { provider: selectedVoice.providerId, model: selectedVoice.modelId, voice: selectedVoice.displayName })}</p><p>{t('textNotice')}</p><label><input type="checkbox" checked={consent} disabled={busy} onChange={e => setConsent(e.target.checked)} />{t('consent')}</label><div className="voice-toolbar">
      <button className="project-secondary" disabled={busy || !consent || (preview !== null && voiceActive(preview.state))} onClick={() => void perform(async (s, current) => { const r = await voiceApi.preview(voiceId, selectedVoice.providerId, s); if (current()) setPreview(r.run) })}>{t('preview')}</button>
      <button className="project-primary" disabled={busy || !consent || !scriptId} onClick={start}>{t('start')}</button>
    </div></div>}
    {preview && <div className="voice-preview" data-testid="voice-preview"><strong>{t('previewTitle')}</strong><p>{t(`state.${preview.state}`)}</p>{preview.synthetic && <p className="voice-badge">{t('synthetic')}</p>}{preview.failure && <p role="alert">{t(`errors.${preview.failure.code}`, { defaultValue: t('errors.REQUEST_FAILED') })}</p>}{preview.state === 'outcome_unknown' && <p>{t('outcomeUnknown')}</p>}{preview.state === 'completed' && <AudioPlayer key={preview.id} runId={preview.id} label={t('playPreview')} />}</div>}
    {!!runs.length && <label>{t('run')}<select aria-label={t('run')} value={runId} disabled={busy} onChange={e => { setRunId(e.target.value); setViewedVersion(null); setError('') }}>{runs.map(r => <option key={r.id} value={r.id}>{r.voice.displayName} · {r.id.slice(0, 8)} · {t(`state.${r.state}`)}</option>)}</select></label>}
    {selected && <><div className="voice-run-status" role="status"><strong data-testid="voice-state">{t(`state.${selected.state}`)}</strong><p>{t('progress', { progress: selected.progress, current: selected.completedLines, total: selected.lineCount })}</p><progress aria-label={t('progressLabel')} value={selected.progress} max={100} /></div>
      <p>{t('pinnedSource', { id: selected.scriptVersionId, version: selected.scriptVersion, voice: selected.voice.displayName })}</p><p className="voice-badge">{t('audit', { provider: selected.provider, model: selected.model, contract: selected.contractVersion, adapter: selected.adapterVersion })}</p>
      {selected.synthetic && <p className="voice-synthetic" data-testid="voice-synthetic">{t('synthetic')}</p>}
      {selected.failure && <p role="alert">{t(`errors.${selected.failure.code}`, { defaultValue: t('errors.REQUEST_FAILED') })}</p>}
      {selected.state === 'outcome_unknown' && <p>{t('outcomeUnknown')}</p>}
      <div className="voice-toolbar">{voiceActive(selected.state) && <button className="project-secondary" disabled={busy} onClick={() => void perform(async (s, current) => { const r = await voiceApi.cancel(runId, s); if (current()) update(r.run) })}>{t('cancel')}</button>}
        {selected.state === 'failed' && selected.failure?.retryable && <button className="project-secondary" disabled={busy} onClick={() => void perform(async (s, current) => { const r = await voiceApi.retry(runId, s); if (current()) update(r.run) })}>{t('retry')}</button>}
        <label>{t('revision')}<select aria-label={t('revision')} value={revision ?? ''} disabled={busy} onChange={e => setViewedVersion(Number(e.target.value))}><option value="" disabled>{t('noRevision')}</option>{versions.map(v => <option key={v.id} value={v.version}>{t('versionNumber', { version: v.version })}{v.version === selected.activeVersion ? ` · ${t('active')}` : ''}</option>)}</select></label>
        <button className="project-secondary" disabled={busy} onClick={() => { setError(''); setRefresh(x => x + 1) }}>{t('refresh')}</button>
      </div>
      {revision !== null && revision !== selected.activeVersion && <p>{t('historical')}</p>}
      {data && <><div className="voice-timeline" data-testid="voice-timeline"><h3>{t('timeline')}</h3><p>{t('totalDuration', { seconds: seconds(data.totalDurationUs) })}</p><p>{t('overflowSummary', { count: data.placements.filter(p => p.overflowUs > 0).length, seconds: seconds(data.placements.reduce((sum, p) => sum + p.overflowUs, 0)) })}</p><p>{t('timingPolicy')}</p><AudioPlayer key={`${runId}:${revision}:combined`} runId={runId} version={revision!} label={t('playCombined')} /><div className="voice-toolbar">{(['audio', 'srt', 'vtt'] as const).map(format => <button key={format} className="project-secondary" disabled={busy} onClick={() => download(format)}>{t(`download.${format}`)}</button>)}</div></div>
        {editable && <div className="voice-consent"><p>{t('regenerationProvider', { provider: selected.provider, model: selected.model, voice: selected.voice.displayName })}</p><label><input type="checkbox" checked={regenerationConsent} disabled={busy} onChange={e => setRegenerationConsent(e.target.checked)} />{t('regenerationConsent')}</label><p>{t('regenerateConsent')}</p></div>}
        <ol className="voice-lines">{data.placements.map(line => <li className="voice-line" key={`${revision}:${line.lineId}`}><h3>{t('lineNumber', { number: line.ordinal + 1 })}</h3><p lang={selected.voice.language}>{line.text}</p><p>{t('placement', { start: seconds(line.startUs), end: seconds(line.endUs), duration: seconds(line.durationUs) })}</p>{line.advisoryStartUs !== null && <p>{t('advisory', { start: seconds(line.advisoryStartUs), end: line.advisoryEndUs === null ? t('unspecified') : seconds(line.advisoryEndUs) })}</p>}{line.overflowUs > 0 && <p className="voice-overflow">{t('overflow', { seconds: seconds(line.overflowUs) })}</p>}{line.synthetic && <span className="voice-badge">{t('syntheticLine')}</span>}<AudioPlayer key={`${runId}:${revision}:${line.normalizedArtifactId}`} runId={runId} version={revision!} artifactId={line.normalizedArtifactId} label={t('playLine', { number: line.ordinal + 1 })} />{editable && <button className="project-secondary" disabled={busy || !regenerationConsent} onClick={() => regenerate(line.lineId)}>{t('regenerate')}</button>}</li>)}</ol>
      </>}
    </>}
  </section>
}
