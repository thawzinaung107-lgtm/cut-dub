import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { EditorState, ProjectDetail } from '../../shared/projects'
import './Workspace.css'
import { MediaLibrary, MediaPreview } from './media'

interface EditorProps {
  detail: ProjectDetail
  update: (transform: (value: ProjectDetail) => ProjectDetail) => void
  scopeKey: string
}

export default function Editor({ detail, update, scopeKey }: EditorProps) {
  const { t } = useTranslation('workspace')
  const [panel, setPanel] = useState('preview')
  const [selectedAssetId, setSelectedAssetId] = useState<string | null>(detail.state.wizard.sourceAssetId ?? null)
  const editor = detail.state.editor
  function patch(transform: (value: EditorState) => EditorState) {
    update((value) => ({ ...value, state: { ...value.state, editor: transform(value.state.editor) } }))
  }
  return <div className="workspace-editor" data-panel={panel}>
    <header className="workspace-toolbar"><h1>{detail.project.title}</h1><button className="project-secondary workspace-inspector-toggle" aria-expanded={panel === 'inspector'} onClick={() => setPanel(panel === 'inspector' ? 'preview' : 'inspector')}>{t('inspectorOpen')}</button><span data-tour="export"><button disabled className="project-primary">{t('exportUnavailable')}</button></span></header>
    <nav className="workspace-panel-tabs" aria-label={t('openEditor')}>{['preview', 'media', 'inspector', 'timeline'].map((name) => <button key={name} aria-pressed={panel === name} aria-controls={`workspace-${name}`} onClick={() => setPanel(name)}>{t(`${name}Tab`)}</button>)}</nav>
    <div className="workspace-panels">
      <aside id="workspace-media" className="workspace-panel workspace-media" data-tour="media"><MediaLibrary projectId={detail.project.id} scopeKey={scopeKey} selectedAssetId={selectedAssetId} onSelect={(asset) => setSelectedAssetId(asset.id)} onSourceReady={(asset) => setSelectedAssetId(asset.id)} /></aside>
      <section id="workspace-preview" className="workspace-panel workspace-preview" data-tour="preview"><h2>{t('preview')} · {detail.settings.aspectRatio}</h2><MediaPreview assetId={selectedAssetId} scopeKey={scopeKey} playbackRate={Number(editor.preview.speed)} muted={editor.audio.muted} volume={editor.audio.volume} /><p>{t('unavailable')}</p></section>
      <aside id="workspace-inspector" className="workspace-panel workspace-inspector" data-tour="inspector"><h2>{t('inspector')}</h2><button className="project-secondary workspace-inspector-close" onClick={() => setPanel('preview')}>{t('close')}</button><div className="workspace-inspector-fields">
          <label className="project-field">{t('speed')}<select value={editor.preview.speed} onChange={(event) => { const speed = event.target.value; if (speed === '0.5' || speed === '1.0' || speed === '1.5' || speed === '2.0') patch((value) => ({ ...value, preview: { ...value.preview, speed } })) }}>{['0.5', '1.0', '1.5', '2.0'].map((speed) => <option key={speed} value={speed}>{speed}×</option>)}</select></label>
          <label className="project-field">{t('captionStyle')}<select value={editor.captions.style} onChange={(event) => { const style = event.target.value; if (style === 'Clean' || style === 'Cinematic' || style === 'Bold') patch((value) => ({ ...value, captions: { ...value.captions, style } })) }}>{['Clean', 'Cinematic', 'Bold'].map((style) => <option key={style} value={style}>{t(`style${style}`)}</option>)}</select></label>
          <label className="text-xs"><input type="checkbox" checked={editor.captions.enabled} onChange={(event) => patch((value) => ({ ...value, captions: { ...value.captions, enabled: event.target.checked } }))} /> {t('captionsEnabled')}</label>
          <label className="text-xs"><input type="checkbox" checked={editor.audio.muted} onChange={(event) => patch((value) => ({ ...value, audio: { ...value.audio, muted: event.target.checked } }))} /> {t('muted')}</label>
          <label className="project-field">{t('volume')}<input type="range" min="0" max="1" step="0.05" value={editor.audio.volume} onChange={(event) => patch((value) => ({ ...value, audio: { ...value.audio, volume: Number(event.target.value) } }))} /></label>
          <label className="text-xs"><input type="checkbox" checked={editor.preferences.snap} onChange={(event) => patch((value) => ({ ...value, preferences: { ...value.preferences, snap: event.target.checked } }))} /> {t('snap')}</label>
          <label className="text-xs"><input type="checkbox" checked={editor.preferences.showSafeArea} onChange={(event) => patch((value) => ({ ...value, preferences: { ...value.preferences, showSafeArea: event.target.checked } }))} /> {t('safeArea')}</label>
          <p className="text-xs text-[#777]">{t('canvas')}: {editor.canvas.width} × {editor.canvas.height}</p>
      </div></aside>
      <section id="workspace-timeline" className="workspace-panel workspace-timeline" data-tour="timeline"><h2>{t('timeline')}</h2><label className="workspace-zoom">{t('zoom')}<input aria-label={t('zoom')} type="range" min="50" max="200" step="25" value={editor.timeline.zoom} onChange={(event) => patch((value) => ({ ...value, timeline: { ...value.timeline, zoom: Number(event.target.value) } }))} /><output>{editor.timeline.zoom}%</output></label><p>{t('timelineEmpty')}</p><div className="workspace-empty-tracks" aria-hidden="true"><div /><div /><div /></div></section>
    </div>
  </div>
}
