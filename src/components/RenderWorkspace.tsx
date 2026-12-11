import { Component, lazy, Suspense, useEffect, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { compositionSchema, frameFromUs, type CompositionDocument, type CompositionInput, type RenderJob } from '../../shared/composition'
import { mediaApi, type Asset } from '../lib/media'
import { voiceApi, type VoiceRun } from '../lib/voice'
import { renderApi } from '../lib/render'
import i18n from '../lib/i18n'
import en from '../locales/en/render.json'
import my from '../locales/my/render.json'
import fontUrl from '@fontsource/padauk/files/padauk-myanmar-400-normal.woff2?url'
import latinFontUrl from '@fontsource/padauk/files/padauk-latin-400-normal.woff2?url'
import './RenderWorkspace.css'
i18n.addResourceBundle('en','render',en,true,true); i18n.addResourceBundle('my','render',my,true,true)
const CompositionPlayer = lazy(()=>import('./CompositionPlayer'))
class PreviewBoundary extends Component<{children: ReactNode; fallback: ReactNode},{failed:boolean}> { state={failed:false}; static getDerivedStateFromError(){return {failed:true}}; render(){return this.state.failed?this.props.fallback:this.props.children} }
const base = (): CompositionDocument => ({ schemaVersion:1,engineVersion:'phase5-v1',fps:30,width:1280,height:720,durationInFrames:30,clips:[],voice:null,originalVolume:1,voiceVolume:1,captions:{enabled:true,cues:[]},output:{format:'mp4',codec:'h264',audioCodec:'aac'} })
function contiguous(doc: CompositionDocument): CompositionDocument {let n=0; const clips=doc.clips.map(c=>{const clip={...c,startFrame:n};n+=c.durationInFrames;return clip});return {...doc,clips,durationInFrames:n}}
async function projectAssets(projectId:string,signal:AbortSignal) {
  const assets:Asset[]=[]
  for(let page=1;;page++){const result=await mediaApi.list(projectId,page,signal);assets.push(...result.assets);if(!result.hasMore)return assets}
}
export default function RenderWorkspace({projectId,scopeKey,onDirty}: {projectId:string;scopeKey:string;onDirty?:(dirty:boolean)=>void}) {
  const {t}=useTranslation('render'), [doc,setDoc]=useState<CompositionDocument>(base),[revision,setRevision]=useState(0),[dirty,setDirty]=useState(false),[assets,setAssets]=useState<Asset[]>([]),[voices,setVoices]=useState<VoiceRun[]>([]),[renders,setRenders]=useState<RenderJob[]>([]),[preview,setPreview]=useState<CompositionInput|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false),[ready,setReady]=useState(false)
  const valid=compositionSchema.safeParse(doc).success
  useEffect(()=>{onDirty?.(dirty);return ()=>onDirty?.(false)},[dirty,onDirty])
  useEffect(()=>{const warn=(e:BeforeUnloadEvent)=>{if(dirty){e.preventDefault();e.returnValue=''}};window.addEventListener('beforeunload',warn);return ()=>window.removeEventListener('beforeunload',warn)},[dirty])
  useEffect(()=>{
    const c=new AbortController()
    void Promise.all([renderApi.get(projectId,c.signal),projectAssets(projectId,c.signal),voiceApi.list(projectId,c.signal)]).then(([saved,media,voice])=>{if(c.signal.aborted)return;if(saved.composition){setDoc(saved.composition.document);setRevision(saved.composition.revision)}setAssets(media.filter(a=>a.mediaType==='video'&&a.uploadStatus==='complete'&&!!a.duration));setVoices(voice.runs.filter(r=>r.activeVersion));setReady(true)}).catch(()=>{if(!c.signal.aborted)setError(i18n.t('render:loadError'))})
    return ()=>c.abort()
  },[projectId,scopeKey])
  useEffect(()=>{const c=new AbortController();const poll=()=>void renderApi.list(projectId,c.signal).then(x=>{if(!c.signal.aborted)setRenders(x.renders)}).catch(()=>{if(!c.signal.aborted)setError(t('statusError'))});poll();const timer=setInterval(poll,3000);return ()=>{c.abort();clearInterval(timer)}},[projectId,t])
  useEffect(()=>{if(!revision)return;const c=new AbortController();let timer:ReturnType<typeof setTimeout>;const refresh=async()=>{try{const p=await renderApi.preview(projectId,revision,c.signal);if(c.signal.aborted)return;setPreview({...p,fontUrl,latinFontUrl});timer=setTimeout(()=>void refresh(),Math.max(1000,Date.parse(p.expiresAt)-Date.now()-30000))}catch{if(!c.signal.aborted)setError(t('previewError'))}};void refresh();return ()=>{c.abort();clearTimeout(timer)}},[projectId,revision,t])
  const change=(next:CompositionDocument)=>{setDoc(next);setDirty(true);setError('')}
  async function perform(fn:()=>Promise<void>){setBusy(true);setError('');try{await fn()}catch(e){setError(e instanceof Error&&e.message==='COMPOSITION_CONFLICT'?t('conflict'):t('actionError'))}finally{setBusy(false)}}
  async function chooseVoice(value:string){await perform(async()=>{if(!value){change({...doc,voice:null,captions:{...doc.captions,cues:[]}});return}const [id,version]=value.split(':');const {version:v}=await voiceApi.timeline(id,Number(version),new AbortController().signal);change({...doc,voice:{runId:id,version:v.version},captions:{...doc.captions,cues:v.placements.map(p=>({id:p.lineId,startFrame:frameFromUs(p.startUs),endFrame:Math.max(frameFromUs(p.startUs)+1,frameFromUs(p.endUs)),text:p.text}))}})})}
  return <section className="render-workspace" aria-label={t('title')}>
    <h2>{t('title')}</h2><p>{t('help')}</p>{error&&<p role="alert">{error}</p>}
    <fieldset disabled={busy||!ready}><legend>{t('settings')}</legend>
      <label>{t('preset')}<select value={`${doc.width}x${doc.height}`} onChange={e=>{const [width,height]=e.target.value.split('x').map(Number);change({...doc,width:width as CompositionDocument['width'],height:height as CompositionDocument['height']})}}>{['1280x720','1920x1080','720x1280','1080x1920'].map(s=><option key={s}>{s}</option>)}</select></label>
      <label>{t('voice')}<select value={doc.voice?`${doc.voice.runId}:${doc.voice.version}`:''} onChange={e=>void chooseVoice(e.target.value)}><option value="">{t('noVoice')}</option>{voices.map(v=><option key={v.id} value={`${v.id}:${v.activeVersion}`}>{v.voice.displayName} · {v.id.slice(0,8)} · {t('revision',{revision:v.activeVersion})}{v.synthetic?` (${t('synthetic')})`:''}</option>)}{doc.voice&&!voices.some(v=>v.id===doc.voice?.runId&&v.activeVersion===doc.voice.version)&&<option value={`${doc.voice.runId}:${doc.voice.version}`}>{t('pinnedVoice')} · {t('revision',{revision:doc.voice.version})}</option>}</select></label>
      <label>{t('originalVolume')}<input type="range" min="0" max="1" step="0.05" value={doc.originalVolume} onChange={e=>change({...doc,originalVolume:Number(e.target.value)})}/><output>{Math.round(doc.originalVolume*100)}%</output></label>
      <label>{t('voiceVolume')}<input type="range" min="0" max="1" step="0.05" value={doc.voiceVolume} onChange={e=>change({...doc,voiceVolume:Number(e.target.value)})}/><output>{Math.round(doc.voiceVolume*100)}%</output></label>
      <label><input type="checkbox" checked={doc.captions.enabled} onChange={e=>change({...doc,captions:{...doc.captions,enabled:e.target.checked}})}/>{t('captions')}</label>
    </fieldset>
    <h3>{t('clips')}</h3><p>{t('clipHelp')}</p>
    <label>{t('addClip')}<select disabled={busy||!ready} value="" onChange={e=>{const a=assets.find(a=>a.id===e.target.value);if(a)change(contiguous({...doc,clips:[...doc.clips,{id:crypto.randomUUID(),assetId:a.id,sourceStartFrame:0,startFrame:0,durationInFrames:Math.floor(a.duration!*30),fit:'contain'}]}))}}><option value="">{t('selectVideo')}</option>{assets.map(a=><option key={a.id} value={a.id}>{a.displayName}</option>)}</select></label>
    <ol>{doc.clips.map((clip,i)=><li key={clip.id}><strong>{assets.find(a=>a.id===clip.assetId)?.displayName??clip.assetId}</strong>
      <label>{t('sourceStart')}<input type="number" min="0" step="1" value={clip.sourceStartFrame} onChange={e=>change({...doc,clips:doc.clips.map((c,n)=>n===i?{...c,sourceStartFrame:Number(e.target.value)}:c)})}/></label>
      <label>{t('frames')}<input type="number" min="1" step="1" value={clip.durationInFrames} onChange={e=>change(contiguous({...doc,clips:doc.clips.map((c,n)=>n===i?{...c,durationInFrames:Number(e.target.value)}:c)}))}/></label>
      <label>{t('fit')}<select value={clip.fit} onChange={e=>change({...doc,clips:doc.clips.map((c,n)=>n===i?{...c,fit:e.target.value as 'contain'|'cover'}:c)})}><option value="contain">{t('contain')}</option><option value="cover">{t('cover')}</option></select></label>
      <button disabled={i===0||busy} onClick={()=>{const clips=[...doc.clips];[clips[i-1],clips[i]]=[clips[i],clips[i-1]];change(contiguous({...doc,clips}))}}>{t('moveUp')}</button><button disabled={busy} onClick={()=>change(contiguous({...doc,clips:doc.clips.filter((_,n)=>n!==i)}))}>{t('remove')}</button><output>{new Intl.NumberFormat(i18n.language,{style:'unit',unit:'second',maximumFractionDigits:2}).format(clip.startFrame/30)}—{new Intl.NumberFormat(i18n.language,{style:'unit',unit:'second',maximumFractionDigits:2}).format((clip.startFrame+clip.durationInFrames)/30)}</output>
    </li>)}</ol>
    <details><summary>{t('editCaptions')}</summary>{doc.captions.cues.map((cue,i)=><label key={cue.id}>{t('caption')} {i+1}<textarea value={cue.text} onChange={e=>change({...doc,captions:{...doc.captions,cues:doc.captions.cues.map((c,n)=>i===n?{...c,text:e.target.value}:c)}})}/></label>)}</details>
    {!valid&&<p role="status">{t('invalid')}</p>}
    <div className="render-actions"><button disabled={busy||!dirty||!valid} onClick={()=>void perform(async()=>{const saved=await renderApi.save(projectId,revision,doc);setRevision(saved.composition.revision);setDirty(false)})}>{t('save')}</button><span>{t('revision',{revision})}{dirty?` · ${t('unsaved')}`:''}</span><button disabled={busy||dirty||!revision||!valid} onClick={()=>void perform(async()=>{const r=await renderApi.start(projectId,revision);setRenders(old=>[r.render,...old.filter(x=>x.id!==r.render.id)])})}>{t('export')}</button></div>
    <h3>{t('preview')}</h3>{preview&&<><p>{t('savedPreview',{revision})}</p><PreviewBoundary key={revision} fallback={<p role="alert">{t('previewError')}</p>}><Suspense fallback={<p>{t('loading')}</p>}><CompositionPlayer {...preview}/></Suspense></PreviewBoundary></>}
    <h3>{t('history')}</h3>{renders.length===0&&<p>{t('noExports')}</p>}{renders.map(r=><article key={r.id}><p>{t('revision',{revision:r.revision})} · {t(r.state)} · {r.progress}%</p><progress max="100" value={r.progress} aria-label={t('progress')}/>{r.error&&<p role="alert">{t('renderError')}</p>}{['queued','rendering'].includes(r.state)&&<button disabled={busy} onClick={()=>void perform(async()=>{await renderApi.action(r.id,'cancel')})}>{t('cancel')}</button>}{['failed','cancelled'].includes(r.state)&&r.attemptCount<3&&<button disabled={busy} onClick={()=>void perform(async()=>{await renderApi.action(r.id,'retry')})}>{t('retry')}</button>}{r.state==='completed'&&<button disabled={busy} onClick={()=>void perform(async()=>{const signed=await renderApi.download(r.id);const a=document.createElement('a');a.href=signed.url;a.rel='noopener';a.download=`export-${r.revision}.mp4`;a.click()})}>{t('download')}</button>}</article>)}
  </section>
}
