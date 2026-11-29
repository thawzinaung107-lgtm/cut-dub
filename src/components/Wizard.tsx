import { useEffect, useState } from 'react'
import type { ProjectDetail, ProjectSettings, PersistedProjectState } from '../../shared/projects'
import { STYLES, VOICES } from '../types'
import { useTranslation } from 'react-i18next'
import { MediaLibrary, MediaPreview, PipelinePanel } from './media'
import { TranscriptEntry } from './TranscriptWorkspace'
import { isReadyAsset, mediaApi, type Asset } from '../lib/media'
import './Workspace.css'

interface WizardProps {
  detail: ProjectDetail
  update: (transform: (value: ProjectDetail) => ProjectDetail) => void
  onFinish: () => void
  onOpenTranscript: () => void
  scopeKey: string
}

export default function Wizard({ detail, update, onFinish, onOpenTranscript, scopeKey }: WizardProps) {
  const { t } = useTranslation('workspace')
  const [error, setError] = useState('')
  const [verifiedSource, setVerifiedSource] = useState<string | null>(null)
  const [verifiedAsset, setVerifiedAsset] = useState<Asset | null>(null)
  const wizard = detail.state.wizard
  const step = wizard.currentStep
  const steps = ['source', 'script', 'voice', 'style', 'review']
  useEffect(() => {
    const controller = new AbortController()
    const id = wizard.sourceAssetId
    if (!id) { setVerifiedSource(null); setVerifiedAsset(null); return () => controller.abort() }
    void mediaApi.get(id, controller.signal).then(({ asset }) => {
      if (controller.signal.aborted) return
      const ready = isReadyAsset(asset) && asset.mediaType === 'video'
      setVerifiedSource(ready ? id : null)
      setVerifiedAsset(ready ? asset : null)
    }).catch(() => { if (!controller.signal.aborted) { setVerifiedSource(null); setVerifiedAsset(null) } })
    return () => controller.abort()
  }, [wizard.sourceAssetId])
  function selectSource(asset: Asset) {
    if (!isReadyAsset(asset) || asset.mediaType !== 'video') return
    setVerifiedSource(asset.id)
    setVerifiedAsset(asset)
    setError('')
    patchWizard({ sourceAssetId: asset.id, sourceState: 'uploaded', fileName: asset.displayName, fileSize: `${(asset.size / 1048576).toFixed(1)} MiB` })
  }
  function patchWizard(patch: Partial<PersistedProjectState['wizard']>) {
    update((value) => ({ ...value, state: { ...value.state, wizard: { ...value.state.wizard, ...patch } } }))
  }
  function patchSettings(patch: Partial<ProjectSettings>) {
    update((value) => ({ ...value, settings: { ...value.settings, ...patch } }))
  }
  function goTo(next: number) {
    if (next > step && step === 1 && (!detail.project.title.trim() || !wizard.sourceAssetId || verifiedSource !== wizard.sourceAssetId)) { setError('requiredSource'); return }
    if (next > step && step === 2 && !wizard.script.trim()) { setError('requiredScript'); return }
    setError('')
    update((value) => ({ ...value, project: { ...value.project, status: 'in_progress' }, state: { ...value.state, wizard: { ...value.state.wizard, currentStep: next } } }))
  }
  return <div className="workspace-wizard flex flex-col gap-5 p-5 sm:px-[35px] sm:py-6">
    <header><h1 className="text-[28px] font-bold">{t('wizardTitle')}</h1><p className="mt-1 text-sm text-[#666a70]">{t('wizardIntro')}</p></header>
    <ol className="flex flex-wrap gap-3" aria-label={t('wizardTitle')}>{steps.map((label, index) => <li key={label}><button disabled={index + 1 > step} onClick={() => goTo(index + 1)} aria-current={step === index + 1 ? 'step' : undefined} className={`rounded-full px-3 py-2 text-xs ${step === index + 1 ? 'bg-[#55cff7] font-bold' : 'bg-[#f4f5f6]'}`}>{index + 1} {t(label)}</button></li>)}</ol>
    <div className="flex gap-8"><section className="flex w-full max-w-[560px] flex-col gap-4">
      {error && <p role="alert" className="text-sm text-red-800">{t(error)}</p>}
      {step === 1 && <>
        <MediaLibrary projectId={detail.project.id} scopeKey={scopeKey} videoOnly selectedAssetId={wizard.sourceAssetId} onSelect={selectSource} onSourceReady={selectSource} />
        {wizard.sourceAssetId && <p className="text-sm" role="status">{wizard.fileName} · {wizard.fileSize}</p>}
        {verifiedSource && wizard.sourceAssetId && verifiedAsset && <PipelinePanel projectId={detail.project.id} asset={verifiedAsset} />}
        {verifiedSource && wizard.sourceAssetId && <TranscriptEntry projectId={detail.project.id} assetId={wizard.sourceAssetId} onOpen={onOpenTranscript} />}
        {!wizard.sourceAssetId && wizard.fileName && <p className="text-xs text-[#666a70]">{wizard.fileName} · {t('localSource')}</p>}
        <label className="project-field">{t('projectName')}<input maxLength={160} value={detail.project.title} onChange={(event) => update((value) => ({ ...value, project: { ...value.project, title: event.target.value } }))} /></label>
        <label className="project-field">{t('description')}<textarea maxLength={2000} rows={2} value={detail.project.description ?? ''} onChange={(event) => update((value) => ({ ...value, project: { ...value.project, description: event.target.value } }))} /></label>
        <div className="grid grid-cols-2 gap-3">
          <label className="project-field">{t('format')}<select value={detail.settings.aspectRatio} onChange={(event) => { const aspectRatio = event.target.value; if (aspectRatio === '9:16' || aspectRatio === '16:9' || aspectRatio === '1:1') patchSettings({ aspectRatio }) }}>{['9:16', '16:9', '1:1'].map((format) => <option key={format}>{format}</option>)}</select></label>
          <label className="project-field">{t('resolution')}<select value={detail.settings.resolution} onChange={(event) => { const resolution = event.target.value; if (resolution === '720p' || resolution === '1080p' || resolution === '2160p') patchSettings({ resolution }) }}>{['720p', '1080p', '2160p'].map((resolution) => <option key={resolution}>{resolution}</option>)}</select></label>
          <label className="project-field">{t('sourceLanguage')}<select value={detail.settings.sourceLanguage} onChange={(event) => { const sourceLanguage = event.target.value; if (sourceLanguage === 'auto' || sourceLanguage === 'en' || sourceLanguage === 'my') patchSettings({ sourceLanguage }) }}><option value="auto">{t('automatic')}</option><option value="en">{t('languageEn')}</option><option value="my">{t('languageMy')}</option></select></label>
          <label className="project-field">{t('targetLanguage')}<select value={detail.settings.targetLanguage} onChange={(event) => { const targetLanguage = event.target.value; if (targetLanguage === 'en' || targetLanguage === 'my') patchSettings({ targetLanguage }) }}><option value="en">{t('languageEn')}</option><option value="my">{t('languageMy')}</option></select></label>
        </div>
      </>}
      {step === 2 && <><label className="project-field" htmlFor="project-script">{t('script')}</label><textarea id="project-script" aria-label={t('script')} className="w-full rounded-[10px] border border-[#e9e9e9] p-3 text-sm" rows={10} value={wizard.script} maxLength={50000} placeholder={t('scriptHint')} onChange={(event) => patchWizard({ script: event.target.value })} /><button className="self-end text-xs underline" onClick={() => patchWizard({ script: t('sampleScript') })}>{t('sample')}</button></>}
      {step === 3 && <><h2 className="text-sm font-bold">{t('narration')}</h2><div className="grid grid-cols-2 gap-3">{VOICES.map((voice) => <button aria-pressed={wizard.voice === voice.id} key={voice.id} onClick={() => { const id = voice.id; if (id === 'Roger' || id === 'Adam' || id === 'Bella' || id === 'Sarah') patchWizard({ voice: id }) }} className={`rounded-xl border p-4 text-left ${wizard.voice === voice.id ? 'border-[#55cff7] bg-[#e9f9ff]' : 'border-[#e9e9e9]'}`}>{voice.id}</button>)}</div></>}
      {step === 4 && <><h2 className="text-sm font-bold">{t('visualStyle')}</h2><div className="grid grid-cols-3 gap-3">{STYLES.map((style) => <button aria-pressed={wizard.style === style.id} key={style.id} onClick={() => { const id = style.id; if (id === 'Clean' || id === 'Cinematic' || id === 'Bold') patchWizard({ style: id }) }} className={`rounded-xl border p-5 ${wizard.style === style.id ? 'border-[#55cff7] bg-[#e9f9ff]' : 'border-[#e9e9e9]'}`}>{t(`style${style.id}`)}</button>)}</div></>}
      {step === 5 && <><div className="rounded-xl border border-[#e9e9e9] p-5 text-sm"><h2 className="mb-3 font-bold">{detail.project.title}</h2><p>{detail.settings.aspectRatio} · {detail.settings.resolution} · {wizard.voice} · {t(`style${wizard.style}`)}</p><p className="mt-3 break-all">{wizard.fileName}</p><MediaPreview assetId={wizard.sourceAssetId ?? null} scopeKey={scopeKey} /></div><button className="project-primary" onClick={onFinish}>{t('openEditor')}</button><span data-tour="export"><button disabled className="project-secondary opacity-50">{t('exportUnavailable')}</button></span></>}
      <div className="flex gap-3">{step > 1 && <button className="project-secondary" onClick={() => goTo(step - 1)}>{t('back')}</button>}{step < 5 && <button className="project-primary" disabled={step === 1 && Boolean(wizard.sourceAssetId) && verifiedSource !== wizard.sourceAssetId} onClick={() => goTo(step + 1)}>{t('continue')}</button>}</div>
    </section><aside className="hidden max-w-[255px] rounded-xl bg-[#e9f9ff] p-5 text-sm leading-relaxed xl:block">{t('unavailable')}</aside></div>
  </div>
}
