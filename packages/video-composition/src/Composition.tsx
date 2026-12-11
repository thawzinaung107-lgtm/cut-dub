import { useEffect, useState } from 'react'
import { AbsoluteFill, Audio, Sequence, Video, useCurrentFrame, delayRender, continueRender, cancelRender } from 'remotion'
import type { CompositionInput } from '../../../shared/composition'
export function VideoComposition({ document: doc, urls, fontUrl, latinFontUrl }: CompositionInput) {
  const frame = useCurrentFrame()
  const [fontHandle] = useState(() => delayRender('Load pinned Padauk font'))
  useEffect(() => {
    let active = true
    const fonts = [new FontFace('CapDubPadauk', `url("${fontUrl}")`), new FontFace('CapDubPadaukLatin', `url("${latinFontUrl}")`)]
    void Promise.all(fonts.map(font=>font.load())).then(loaded => { if (active) { loaded.forEach(font=>document.fonts.add(font)); continueRender(fontHandle) } }).catch(error => { if (active) cancelRender(error) })
    return () => { active = false; continueRender(fontHandle); fonts.forEach(font=>document.fonts.delete(font)) }
  }, [fontUrl, latinFontUrl, fontHandle])
  const cue = doc.captions.enabled ? doc.captions.cues.find(c => frame >= c.startFrame && frame < c.endFrame) : null
  return <AbsoluteFill style={{ backgroundColor: '#000' }}>
    {doc.clips.map(clip => <Sequence key={clip.id} from={clip.startFrame} durationInFrames={clip.durationInFrames}>
      <Video src={urls[clip.assetId]} startFrom={clip.sourceStartFrame} volume={doc.originalVolume} style={{ width: '100%', height: '100%', objectFit: clip.fit }} />
    </Sequence>)}
    {doc.voice && <Audio src={urls[`voice:${doc.voice.runId}:${doc.voice.version}`]} volume={doc.voiceVolume} />}
    {cue && <div style={{ position: 'absolute', bottom: '8%', left: '7%', width: '86%', textAlign: 'center', fontFamily: 'CapDubPadauk, CapDubPadaukLatin', fontSize: Math.round(doc.width * .037), lineHeight: 1.6, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', color: '#fff', textShadow: '0 2px 4px #000' }}><span style={{ background: 'rgba(0,0,0,.75)', padding: '4px 12px', boxDecorationBreak: 'clone' }}>{cue.text}</span></div>}
  </AbsoluteFill>
}
