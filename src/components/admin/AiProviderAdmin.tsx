import '../../lib/aiLocale'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { mediaErrorCode } from '../../lib/media'
import { aiAdminApi, type AiCatalogue, type AiModelDto, type AiProviderDto, type AiProtocol, type AiRouteDto } from '../../lib/aiAdmin'
import './ai-admin.css'
import type { VoiceConfig } from '../../../shared/voice'

/** Example URL shown as field guidance; kept out of JSX so it is not treated as UI copy. */
const baseUrlPlaceholder = 'https://api.example.com'
const PURPOSES = ['transcription', 'vision_analysis', 'recap_script', 'translation', 'recap', 'subtitle_refinement', 'voice', 'voice_generation', 'clip_selection'] as const
/** Empty option means "unknown": the server stores null rather than a guessed default. */
const PRICING_UNITS = ['none', 'per_million_tokens', 'per_audio_minute', 'per_audio_second', 'per_request', 'per_1000_characters'] as const
const TIMESTAMP_GRANULARITIES = ['none', 'segment', 'word', 'character'] as const
type Tab = 'providers' | 'voices' | 'routing' | 'usage'

interface Draft {
  name: string; providerType: string; protocol: AiProtocol; baseUrl: string; apiKey: string
  enabled: boolean; connectTimeoutMs: number; requestTimeoutMs: number; maxRetries: number
}
const emptyDraft = (): Draft => ({ name: '', providerType: 'openai_compatible', protocol: 'openai_chat', baseUrl: '', apiKey: '', enabled: false, connectTimeoutMs: 5000, requestTimeoutMs: 60000, maxRetries: 2 })

export default function AiProviderAdmin() {
  const { t } = useTranslation('ai')
  const [tab, setTab] = useState<Tab>('providers')
  const [catalogue, setCatalogue] = useState<AiCatalogue | null>(null)
  const [providers, setProviders] = useState<AiProviderDto[]>([])
  const [models, setModels] = useState<AiModelDto[]>([])
  const [routes, setRoutes] = useState<AiRouteDto[]>([])
  const [voices, setVoices] = useState<VoiceConfig[]>([])
  const [voiceEditing, setVoiceEditing] = useState<string | null>(null)
  const [voiceDraft, setVoiceDraft] = useState<{ modelRecordId: string; voiceId: string; displayName: string; language: string; modelId: string; languageCode: string; settings: string; enabled: boolean } | null>(null)
  const [characterPrice, setCharacterPrice] = useState('')
  const [usage, setUsage] = useState<{ window: string; requests: number; inputTokens: number; outputTokens: number; characters: number; estimatedCostUsd: string; byPurpose: { purpose: string; requests: number; estimatedCostUsd: string }[] } | null>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [editing, setEditing] = useState<AiProviderDto | null>(null)
  const [credentialFor, setCredentialFor] = useState<AiProviderDto | null>(null)
  const [credentialValue, setCredentialValue] = useState('')
  const [modelFor, setModelFor] = useState<AiProviderDto | null>(null)
  const [modelDraft, setModelDraft] = useState({ modelId: '', displayName: '', capabilities: [] as string[], priority: 100, enabled: false, contextWindow: '', maxOutputTokens: '', inputCostPerMillion: '', outputCostPerMillion: '', pricingCurrency: 'USD', pricingUnit: '', audioCostPerMinute: '', supportedLanguages: '', supportedAudioFormats: '', maxAudioBytes: '', maxAudioSeconds: '', timestampGranularity: '', supportsLanguageDetection: false, supportsDiarization: false })
  const [testResults, setTestResults] = useState<Record<string, { result: string; kind: string; inferenceVerified: boolean; latencyMs: number | null; modelCount: number | null }>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const life = useRef<AbortController>(new AbortController())

  const load = useCallback(async (signal: AbortSignal) => {
    try {
      const [cat, list, routeList, modelList, voiceList] = await Promise.all([aiAdminApi.catalogue(signal), aiAdminApi.providers(signal), aiAdminApi.routes(signal), aiAdminApi.models(undefined, signal), aiAdminApi.voices(signal)])
      if (signal.aborted) return
      setCatalogue(cat); setProviders(list.providers); setRoutes(routeList.routes); setModels(modelList.models); setError('')
      setVoices(voiceList.voices)
    } catch (failure) { if (!signal.aborted) setError(mediaErrorCode(failure)) }
  }, [])
  useEffect(() => { const controller = new AbortController(); life.current = controller; void load(controller.signal); return () => controller.abort() }, [load])
  useEffect(() => {
    if (tab !== 'usage') return
    const controller = new AbortController()
    aiAdminApi.usage('24h', controller.signal).then(setUsage).catch((failure) => { if (!controller.signal.aborted) setError(mediaErrorCode(failure)) })
    return () => controller.abort()
  }, [tab])

  async function act(operation: () => Promise<unknown>, message: string) {
    if (busy) return
    setBusy(true); setError(''); setNotice('')
    try { await operation(); setNotice(message); await load(life.current.signal) }
    catch (failure) { setError(mediaErrorCode(failure)) }
    finally { setBusy(false) }
  }

  const errorText = error ? t([`errors.${error}`, 'errors.REQUEST_FAILED']) : ''
  const protocolLabel = (protocol: AiProtocol) => t(`protocols.${protocol}`)
  const implementedProtocols = catalogue?.protocols.filter((entry) => entry.implemented).map((entry) => entry.protocol) ?? []

  return <section className="ai-admin" aria-label={t('title')}>
    <header className="ai-admin-header">
      <div><h1>{t('title')}</h1><p>{t('subtitle')}</p></div>
      <span className="ai-admin-scope">{t('superAdminOnly')}</span>
    </header>
    <div className="ai-admin-tabs" role="tablist" aria-label={t('title')}>
      {(['providers', 'voices', 'routing', 'usage'] as const).map((value) => <button key={value} role="tab" type="button" aria-selected={tab === value} className={tab === value ? 'is-active' : ''} onClick={() => setTab(value)}>{t(`tabs.${value}`)}</button>)}
    </div>
    {errorText && <p role="alert" className="media-error">{errorText}</p>}
    {notice && <p role="status" className="ai-admin-notice">{t(`notice.${notice}`)}</p>}

    {tab === 'providers' && <>
      <div className="ai-admin-toolbar">
        <button type="button" className="project-primary" disabled={busy} onClick={() => { setEditing(null); setDraft(emptyDraft()) }}>{t('addProvider')}</button>
        <button type="button" className="project-secondary" disabled={busy} onClick={() => void load(life.current.signal)}>{t('refresh')}</button>
      </div>
      {draft && <form className="ai-admin-form" onSubmit={(event) => {
        event.preventDefault()
        if (!draft.name.trim() || !draft.baseUrl.trim()) { setError('INVALID_AI_REQUEST'); return }
        const body: Record<string, unknown> = { name: draft.name.trim(), providerType: draft.providerType, protocol: draft.protocol, baseUrl: draft.baseUrl.trim(), enabled: draft.enabled, connectTimeoutMs: draft.connectTimeoutMs, requestTimeoutMs: draft.requestTimeoutMs, maxRetries: draft.maxRetries, ...(draft.apiKey ? { apiKey: draft.apiKey } : {}) }
        void act(async () => { if (editing) { const { apiKey: _key, ...rest } = body; void _key; await aiAdminApi.updateProvider(editing.id, rest) } else await aiAdminApi.createProvider(body) }, editing ? 'providerSaved' : 'providerCreated').then(() => setDraft(null))
      }}>
        <h2>{editing ? t('editProvider') : t('newProvider')}</h2>
        <div className="ai-admin-grid">
          <label>{t('fields.name')}<input required maxLength={120} value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} /></label>
          <label>{t('fields.protocol')}<select value={draft.protocol} onChange={(event) => setDraft({ ...draft, protocol: event.target.value as AiProtocol })}>{(catalogue?.protocols ?? []).map((entry) => <option key={entry.protocol} value={entry.protocol} disabled={!entry.implemented}>{protocolLabel(entry.protocol)}{entry.implemented ? '' : ` — ${t('interfaceOnly')}`}</option>)}</select></label>
          <label className="ai-admin-wide">{t('fields.baseUrl')}<input required maxLength={512} value={draft.baseUrl} placeholder={baseUrlPlaceholder} onChange={(event) => setDraft({ ...draft, baseUrl: event.target.value })} /><span>{t('fields.baseUrlHint')}</span></label>
          {!editing && <label className="ai-admin-wide">{t('fields.apiKey')}<input type="password" autoComplete="off" maxLength={4096} value={draft.apiKey} onChange={(event) => setDraft({ ...draft, apiKey: event.target.value })} /><span>{t('fields.apiKeyHint')}</span></label>}
          <label>{t('fields.connectTimeout')}<input type="number" min={1000} max={30000} value={draft.connectTimeoutMs} onChange={(event) => setDraft({ ...draft, connectTimeoutMs: Number(event.target.value) })} /></label>
          <label>{t('fields.requestTimeout')}<input type="number" min={1000} max={600000} value={draft.requestTimeoutMs} onChange={(event) => setDraft({ ...draft, requestTimeoutMs: Number(event.target.value) })} /></label>
          <label>{t('fields.maxRetries')}<input type="number" min={0} max={5} value={draft.maxRetries} onChange={(event) => setDraft({ ...draft, maxRetries: Number(event.target.value) })} /></label>
          <label className="ai-admin-check"><input type="checkbox" checked={draft.enabled} onChange={(event) => setDraft({ ...draft, enabled: event.target.checked })} />{t('fields.enabled')}</label>
        </div>
        {!implementedProtocols.includes(draft.protocol) && <p className="ai-admin-warning">{t('protocolInterfaceWarning')}</p>}
        <div className="ai-admin-actions"><button type="submit" className="project-primary" disabled={busy}>{t('save')}</button><button type="button" className="project-secondary" onClick={() => setDraft(null)}>{t('cancel')}</button></div>
      </form>}

      <ul className="ai-admin-list">
        {providers.length === 0 && <li className="ai-admin-empty">{t('noProviders')}</li>}
        {providers.map((provider) => <li key={provider.id} className="ai-admin-card" data-testid={`provider-${provider.id}`}>
          <div className="ai-admin-card-head">
            <div><strong>{provider.name}</strong><span className="ai-admin-meta">{protocolLabel(provider.protocol)} · {provider.baseUrl}</span></div>
            <span className={`ai-admin-health is-${provider.health}`}>{t(`health.${provider.health}`)}</span>
            <span className={`ai-admin-state ${provider.enabled ? 'is-on' : 'is-off'}`}>{provider.enabled ? t('enabled') : t('disabled')}</span>
          </div>
          <dl className="ai-admin-facts">
            <div><dt>{t('fields.credential')}</dt><dd>{provider.credentialMask ?? t('noCredential')}{provider.credentialVersion > 0 && <span className="ai-admin-meta">{` · v${provider.credentialVersion}`}</span>}</dd></div>
            <div><dt>{t('fields.models')}</dt><dd>{provider.modelCount}</dd></div>
            <div><dt>{t('fields.timeouts')}</dt><dd>{`${provider.connectTimeoutMs}/${provider.requestTimeoutMs} ms`}</dd></div>
            <div><dt>{t('fields.retries')}</dt><dd>{provider.maxRetries}</dd></div>
          </dl>
          {testResults[provider.id] && <p className="ai-admin-test" role="status">{t(`connection.${testResults[provider.id].result}`)} · {testResults[provider.id].inferenceVerified ? t('inferenceVerified') : t('connectivityOnly')}{testResults[provider.id].latencyMs !== null && ` · ${testResults[provider.id].latencyMs} ms`}</p>}
          <div className="ai-admin-actions">
            <button type="button" className="project-secondary" disabled={busy} onClick={() => { setEditing(provider); setDraft({ name: provider.name, providerType: provider.providerType, protocol: provider.protocol, baseUrl: provider.baseUrl, apiKey: '', enabled: provider.enabled, connectTimeoutMs: provider.connectTimeoutMs, requestTimeoutMs: provider.requestTimeoutMs, maxRetries: provider.maxRetries }) }}>{t('edit')}</button>
            <button type="button" className="project-secondary" disabled={busy} onClick={() => void act(() => aiAdminApi.updateProvider(provider.id, { enabled: !provider.enabled }), provider.enabled ? 'providerDisabled' : 'providerEnabled')}>{provider.enabled ? t('disable') : t('enable')}</button>
            <button type="button" className="project-secondary" disabled={busy} onClick={() => { setCredentialFor(provider); setCredentialValue('') }}>{provider.credentialMask ? t('replaceKey') : t('addKey')}</button>
            <button type="button" className="project-secondary" disabled={busy} onClick={() => void act(async () => { const result = await aiAdminApi.testProvider(provider.id); if (!result) return; setTestResults((current) => ({ ...current, [provider.id]: result.result })) }, 'connectionTested')}>{t('testConnection')}</button>
            <button type="button" className="project-secondary" disabled={busy} onClick={() => { setCharacterPrice(''); setModelFor(provider); setModelDraft({ modelId: '', displayName: '', capabilities: [], priority: 100, enabled: false, contextWindow: '', maxOutputTokens: '', inputCostPerMillion: '', outputCostPerMillion: '', pricingCurrency: 'USD', pricingUnit: '', audioCostPerMinute: '', supportedLanguages: '', supportedAudioFormats: '', maxAudioBytes: '', maxAudioSeconds: '', timestampGranularity: '', supportsLanguageDetection: false, supportsDiarization: false }) }}>{t('addModel')}</button>
            <button type="button" className="project-secondary" disabled={busy} onClick={() => void act(() => aiAdminApi.removeProvider(provider.id), 'providerRemoved')}>{t('remove')}</button>
          </div>
          <ul className="ai-admin-models">
            {models.filter((model) => model.providerId === provider.id).map((model) => <li key={model.id} data-testid={`model-${model.id}`}>
              <div><strong>{model.displayName}</strong><span className="ai-admin-meta">{model.modelId}</span></div>
              <div className="ai-admin-caps">{model.capabilities.map((capability) => <span key={capability} className={catalogue?.implementedCapabilities.includes(capability) ? 'is-implemented' : 'is-interface'}>{t(`capabilities.${capability}`)}</span>)}</div>
              <span className={`ai-admin-state ${model.enabled ? 'is-on' : 'is-off'}`}>{model.enabled ? t('enabled') : t('disabled')}</span>
              <div className="ai-admin-actions">
                <button type="button" className="project-secondary" disabled={busy} onClick={() => void act(() => aiAdminApi.updateModel(model.id, { enabled: !model.enabled }), 'modelSaved')}>{model.enabled ? t('disable') : t('enable')}</button>
                <button type="button" className="project-secondary" disabled={busy} onClick={() => void act(() => aiAdminApi.removeModel(model.id), 'modelRemoved')}>{t('remove')}</button>
              </div>
            </li>)}
            {models.filter((model) => model.providerId === provider.id).length === 0 && <li className="ai-admin-empty">{t('noModels')}</li>}
          </ul>
        </li>)}
      </ul>

      {credentialFor && <form className="ai-admin-form" onSubmit={(event) => { event.preventDefault(); if (!credentialValue) return; void act(() => aiAdminApi.setCredential(credentialFor.id, credentialValue), 'credentialSaved').then(() => { setCredentialFor(null); setCredentialValue('') }) }}>
        <h2>{t('credentialTitle', { name: credentialFor.name })}</h2>
        <p className="ai-admin-meta">{t('credentialHint')}</p>
        <label>{t('fields.apiKey')}<input type="password" autoComplete="off" required maxLength={4096} value={credentialValue} onChange={(event) => setCredentialValue(event.target.value)} /></label>
        <div className="ai-admin-actions"><button type="submit" className="project-primary" disabled={busy}>{t('saveKey')}</button><button type="button" className="project-secondary" onClick={() => { setCredentialFor(null); setCredentialValue('') }}>{t('cancel')}</button>{credentialFor.credentialMask && <button type="button" className="project-secondary" disabled={busy} onClick={() => void act(() => aiAdminApi.clearCredential(credentialFor.id), 'credentialCleared').then(() => setCredentialFor(null))}>{t('clearKey')}</button>}</div>
      </form>}

      {modelFor && <form className="ai-admin-form" onSubmit={(event) => {
        event.preventDefault()
        const numeric = (value: string) => value.trim() === '' ? null : Number(value)
        const list = (value: string) => value.trim() ? value.split(',').map((item) => item.trim()).filter(Boolean) : null
        if (characterPrice && !/^\d{1,12}(?:\.\d{1,6})?$/.test(characterPrice)) { setError('INVALID_AI_REQUEST'); return }
        void act(() => aiAdminApi.createModel(modelFor.id, { modelId: modelDraft.modelId.trim(), displayName: modelDraft.displayName.trim(), capabilities: modelDraft.capabilities, priority: modelDraft.priority, enabled: modelDraft.enabled, contextWindow: numeric(modelDraft.contextWindow), maxOutputTokens: numeric(modelDraft.maxOutputTokens), inputCostPerMillion: modelDraft.inputCostPerMillion.trim() || null, outputCostPerMillion: modelDraft.outputCostPerMillion.trim() || null, pricingCurrency: modelDraft.inputCostPerMillion.trim() || modelDraft.audioCostPerMinute.trim() || characterPrice.trim() ? modelDraft.pricingCurrency : null, pricingUnit: modelDraft.pricingUnit || null, pricePer1000Characters: characterPrice.trim() || null, audioCostPerMinute: modelDraft.audioCostPerMinute.trim() || null, supportedLanguages: list(modelDraft.supportedLanguages), supportedAudioFormats: list(modelDraft.supportedAudioFormats), maxAudioBytes: numeric(modelDraft.maxAudioBytes), maxAudioSeconds: numeric(modelDraft.maxAudioSeconds), timestampGranularity: modelDraft.timestampGranularity || null, supportsLanguageDetection: modelDraft.supportsLanguageDetection, supportsDiarization: modelDraft.supportsDiarization }), 'modelCreated').then(() => { setModelFor(null); setCharacterPrice('') })
      }}>
        <h2>{t('newModel', { name: modelFor.name })}</h2>
        <div className="ai-admin-grid">
          <label>{t('fields.modelId')}<input required maxLength={200} value={modelDraft.modelId} onChange={(event) => setModelDraft({ ...modelDraft, modelId: event.target.value })} /></label>
          <label>{t('fields.displayName')}<input required maxLength={120} value={modelDraft.displayName} onChange={(event) => setModelDraft({ ...modelDraft, displayName: event.target.value })} /></label>
          <fieldset className="ai-admin-caps-field"><legend>{t('fields.capabilities')}</legend>{catalogue?.capabilities.map((entry) => <label key={entry.capability} className="ai-admin-check"><input type="checkbox" checked={modelDraft.capabilities.includes(entry.capability)} onChange={(event) => setModelDraft({ ...modelDraft, capabilities: event.target.checked ? [...modelDraft.capabilities, entry.capability] : modelDraft.capabilities.filter((value) => value !== entry.capability) })} />{t(`capabilities.${entry.capability}`)}{!entry.implemented && <span className="ai-admin-meta"> · {t('interfaceOnly')}</span>}</label>)}</fieldset>
          <label>{t('fields.contextWindow')}<input inputMode="numeric" value={modelDraft.contextWindow} onChange={(event) => setModelDraft({ ...modelDraft, contextWindow: event.target.value })} /><span>{t('fields.verifiedOnly')}</span></label>
          <label>{t('fields.maxOutput')}<input inputMode="numeric" value={modelDraft.maxOutputTokens} onChange={(event) => setModelDraft({ ...modelDraft, maxOutputTokens: event.target.value })} /><span>{t('fields.verifiedOnly')}</span></label>
          <label>{t('fields.inputCost')}<input inputMode="decimal" value={modelDraft.inputCostPerMillion} onChange={(event) => setModelDraft({ ...modelDraft, inputCostPerMillion: event.target.value })} /><span>{t('fields.pricingHint')}</span></label>
          <label>{t('fields.outputCost')}<input inputMode="decimal" value={modelDraft.outputCostPerMillion} onChange={(event) => setModelDraft({ ...modelDraft, outputCostPerMillion: event.target.value })} /></label>
          <label>{t('fields.pricingUnit')}<select value={modelDraft.pricingUnit} onChange={(event) => setModelDraft({ ...modelDraft, pricingUnit: event.target.value })}>{PRICING_UNITS.map((unit) => <option key={unit} value={unit === 'none' ? '' : unit}>{t(`pricingUnits.${unit}`)}</option>)}</select></label>
          <label>{t('fields.audioCost')}<input inputMode="decimal" value={modelDraft.audioCostPerMinute} onChange={(event) => setModelDraft({ ...modelDraft, audioCostPerMinute: event.target.value })} /></label>
          <label>{t('fields.characterPrice')}<input inputMode="decimal" value={characterPrice} onChange={(event) => setCharacterPrice(event.target.value)} /></label>
          <label>{t('fields.supportedLanguages')}<input value={modelDraft.supportedLanguages} onChange={(event) => setModelDraft({ ...modelDraft, supportedLanguages: event.target.value })} /><span>{t('fields.sttVerifiedOnly')}</span></label>
          <label>{t('fields.supportedFormats')}<input value={modelDraft.supportedAudioFormats} onChange={(event) => setModelDraft({ ...modelDraft, supportedAudioFormats: event.target.value })} /></label>
          <label>{t('fields.maxAudioBytes')}<input inputMode="numeric" value={modelDraft.maxAudioBytes} onChange={(event) => setModelDraft({ ...modelDraft, maxAudioBytes: event.target.value })} /></label>
          <label>{t('fields.maxAudioSeconds')}<input inputMode="numeric" value={modelDraft.maxAudioSeconds} onChange={(event) => setModelDraft({ ...modelDraft, maxAudioSeconds: event.target.value })} /></label>
          <label>{t('fields.timestampGranularity')}<select value={modelDraft.timestampGranularity} onChange={(event) => setModelDraft({ ...modelDraft, timestampGranularity: event.target.value })}>{TIMESTAMP_GRANULARITIES.map((value) => <option key={value} value={value === 'none' ? '' : value}>{t(`granularity.${value}`)}</option>)}</select></label>
          <label className="ai-admin-check"><input type="checkbox" checked={modelDraft.supportsLanguageDetection} onChange={(event) => setModelDraft({ ...modelDraft, supportsLanguageDetection: event.target.checked })} />{t('fields.languageDetection')}</label>
          <label className="ai-admin-check"><input type="checkbox" checked={modelDraft.supportsDiarization} onChange={(event) => setModelDraft({ ...modelDraft, supportsDiarization: event.target.checked })} />{t('fields.diarization')}</label>
          <label>{t('fields.priority')}<input type="number" min={0} max={1000} value={modelDraft.priority} onChange={(event) => setModelDraft({ ...modelDraft, priority: Number(event.target.value) })} /></label>
          <label className="ai-admin-check"><input type="checkbox" checked={modelDraft.enabled} onChange={(event) => setModelDraft({ ...modelDraft, enabled: event.target.checked })} />{t('fields.enabled')}</label>
        </div>
        <p className="ai-admin-meta">{t('fields.pricingUnknown')}</p>
        <div className="ai-admin-actions"><button type="submit" className="project-primary" disabled={busy}>{t('save')}</button><button type="button" className="project-secondary" onClick={() => setModelFor(null)}>{t('cancel')}</button></div>
      </form>}
    </>}

    {tab === 'voices' && <>
      <div className="ai-admin-toolbar"><button type="button" className="project-primary" disabled={busy} onClick={() => { setVoiceEditing(null); setVoiceDraft({ modelRecordId: '', voiceId: '', displayName: '', language: '', modelId: '', languageCode: '', settings: '{}', enabled: false }) }}>{t('addVoice')}</button></div>
      <p className="ai-admin-meta">{t('voiceHint')}</p>
      {voiceDraft && <form className="ai-admin-form" onSubmit={(event) => {
        event.preventDefault()
        let settings: unknown
        try { settings = JSON.parse(voiceDraft.settings) } catch { setError('VOICE_CONFIG_INVALID'); return }
        const body = { ...voiceDraft, settings }
        void act(async () => { if (voiceEditing) await aiAdminApi.updateVoice(voiceEditing, body); else await aiAdminApi.createVoice(body); setVoiceDraft(null) }, 'voiceSaved')
      }}>
        <h2>{voiceEditing ? t('editVoice') : t('addVoice')}</h2>
        <div className="ai-admin-grid">
          <label>{t('fields.models')}<select required value={voiceDraft.modelRecordId} onChange={(event) => { const model = models.find((entry) => entry.id === event.target.value); setVoiceDraft({ ...voiceDraft, modelRecordId: event.target.value, modelId: model?.modelId ?? '' }) }}><option value="">{t('routing.none')}</option>{models.filter((model) => model.capabilities.includes('text_to_speech') && providers.some((provider) => provider.id === model.providerId && ['vibi_tts', 'mock_tts'].includes(provider.protocol))).map((model) => <option key={model.id} value={model.id}>{providers.find((provider) => provider.id === model.providerId)?.name} · {model.displayName}</option>)}</select></label>
          <label>{t('fields.voiceId')}<input required maxLength={200} value={voiceDraft.voiceId} onChange={(event) => setVoiceDraft({ ...voiceDraft, voiceId: event.target.value })} /></label>
          <label>{t('fields.displayName')}<input required maxLength={200} value={voiceDraft.displayName} onChange={(event) => setVoiceDraft({ ...voiceDraft, displayName: event.target.value })} /></label>
          <label>{t('fields.voiceLanguage')}<input required minLength={2} maxLength={40} value={voiceDraft.language} onChange={(event) => setVoiceDraft({ ...voiceDraft, language: event.target.value })} /></label>
          <label>{t('fields.modelId')}<input required maxLength={200} value={voiceDraft.modelId} readOnly /></label>
          <label>{t('fields.languageCode')}<input required minLength={2} maxLength={40} value={voiceDraft.languageCode} onChange={(event) => setVoiceDraft({ ...voiceDraft, languageCode: event.target.value })} /></label>
          <label className="ai-admin-wide">{t('fields.voiceSettings')}<textarea required value={voiceDraft.settings} onChange={(event) => setVoiceDraft({ ...voiceDraft, settings: event.target.value })} /><span>{t('fields.voiceSettingsHint')}</span></label>
          <label className="ai-admin-check"><input type="checkbox" checked={voiceDraft.enabled} onChange={(event) => setVoiceDraft({ ...voiceDraft, enabled: event.target.checked })} />{t('fields.enabled')}</label>
        </div>
        <div className="ai-admin-actions"><button type="submit" className="project-primary" disabled={busy}>{t('save')}</button><button type="button" className="project-secondary" onClick={() => setVoiceDraft(null)}>{t('cancel')}</button></div>
      </form>}
      <ul className="ai-admin-list">{!voices.length && <li className="ai-admin-empty">{t('noVoices')}</li>}{voices.map((voice) => <li className="ai-admin-card" key={voice.id}>
        <strong>{voice.displayName}</strong><span className="ai-admin-meta">{providers.find((provider) => provider.id === voice.providerId)?.name} · {voice.language} · {voice.modelId} · {voice.languageCode}</span>
        <span className={`ai-admin-state ${voice.enabled ? 'is-on' : 'is-off'}`}>{voice.enabled ? t('enabled') : t('disabled')}</span>
        <div className="ai-admin-actions">
          <button type="button" className="project-secondary" disabled={busy} onClick={() => { setVoiceEditing(voice.id); setVoiceDraft({ modelRecordId: voice.modelRecordId, voiceId: voice.voiceId, displayName: voice.displayName, language: voice.language, modelId: voice.modelId, languageCode: voice.languageCode, settings: JSON.stringify(voice.settings, null, 2), enabled: voice.enabled }) }}>{t('edit')}</button>
          <button type="button" className="project-secondary" disabled={busy} onClick={() => void act(() => aiAdminApi.updateVoice(voice.id, { enabled: !voice.enabled }), 'voiceSaved')}>{voice.enabled ? t('disable') : t('enable')}</button>
          <button type="button" className="project-secondary" disabled={busy} onClick={() => void act(() => aiAdminApi.removeVoice(voice.id), 'voiceRemoved')}>{t('remove')}</button>
        </div>
      </li>)}</ul>
    </>}

    {tab === 'routing' && <div className="ai-admin-routing">
      <p className="ai-admin-meta">{t('routingIntro')}</p>
      <table className="ai-admin-table"><caption className="sr-only">{t('tabs.routing')}</caption>
        <thead><tr><th scope="col">{t('routing.purpose')}</th><th scope="col">{t('routing.primary')}</th><th scope="col">{t('routing.fallback')}</th><th scope="col">{t('routing.state')}</th></tr></thead>
        <tbody>{PURPOSES.map((purpose) => {
          const route = routes.find((entry) => entry.purpose === purpose)
          const options = models.filter((model) => model.enabled)
          return <tr key={purpose}><th scope="row">{t(`purposes.${purpose}`)}</th>
            <td><select aria-label={`${t('routing.primary')} ${t(`purposes.${purpose}`)}`} value={route?.primaryModelId ?? ''} onChange={(event) => void act(() => aiAdminApi.setRoute({ purpose, primaryModelId: event.target.value || null, fallbackModelId: route?.fallbackModelId ?? null, fallbackAuthorized: route?.fallbackAuthorized ?? false, enabled: true }), 'routeSaved')}><option value="">{t('routing.none')}</option>{options.map((model) => <option key={model.id} value={model.id}>{model.displayName}</option>)}</select></td>
            <td><select aria-label={`${t('routing.fallback')} ${t(`purposes.${purpose}`)}`} value={route?.fallbackModelId ?? ''} onChange={(event) => { const value = event.target.value || null; void act(() => aiAdminApi.setRoute({ purpose, primaryModelId: route?.primaryModelId ?? null, fallbackModelId: value, fallbackAuthorized: value !== null, enabled: true }), 'routeSaved') }}><option value="">{t('routing.noFallback')}</option>{options.map((model) => <option key={model.id} value={model.id}>{model.displayName}</option>)}</select></td>
            <td>{route ? <span className={`ai-admin-state ${route.enabled ? 'is-on' : 'is-off'}`}>{route.fallbackAuthorized ? t('routing.fallbackAuthorized') : t('routing.noFallback')}</span> : <span className="ai-admin-state is-off">{t('routing.unset')}</span>}</td></tr>
        })}</tbody>
      </table>
      <p className="ai-admin-warning">{t('routingPrivacy')}</p>
    </div>}

    {tab === 'usage' && <div className="ai-admin-usage">
      {usage ? <><dl className="ai-admin-facts"><div><dt>{t('usage.requests')}</dt><dd>{usage.requests}</dd></div><div><dt>{t('usage.inputTokens')}</dt><dd>{usage.inputTokens}</dd></div><div><dt>{t('usage.outputTokens')}</dt><dd>{usage.outputTokens}</dd></div><div><dt>{t('usage.characters')}</dt><dd>{usage.characters}</dd></div><div><dt>{t('usage.estimatedCost')}</dt><dd>{`$${usage.estimatedCostUsd}`}</dd></div></dl>
        <table className="ai-admin-table"><thead><tr><th scope="col">{t('routing.purpose')}</th><th scope="col">{t('usage.requests')}</th><th scope="col">{t('usage.estimatedCost')}</th></tr></thead><tbody>{usage.byPurpose.map((row) => <tr key={row.purpose}><th scope="row">{t(`purposes.${row.purpose}`)}</th><td>{row.requests}</td><td>{`$${row.estimatedCostUsd}`}</td></tr>)}</tbody></table>
        <p className="ai-admin-meta">{t('usage.disclaimer')}</p></> : <p role="status">{t('loading')}</p>}
    </div>}
    <p className="ai-admin-footnote">{t('mockDisclaimer')}</p>
  </section>
}
