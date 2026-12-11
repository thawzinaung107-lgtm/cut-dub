import { Player, type PlayerRef } from '@remotion/player'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { VideoComposition } from '../../packages/video-composition/src/Composition'
import type { CompositionInput } from '../../shared/composition'
export default function CompositionPlayer(props: CompositionInput) {
  const ref = useRef<PlayerRef>(null), [frame,setFrame] = useState(0), {t} = useTranslation('render')
  useEffect(()=>{const player=ref.current;if(!player)return;const update=({detail}:{detail:{frame:number}})=>setFrame(detail.frame);player.addEventListener('frameupdate',update);return()=>player.removeEventListener('frameupdate',update)},[])
  return <div>
    <Player ref={ref} component={VideoComposition} inputProps={props} compositionWidth={props.document.width} compositionHeight={props.document.height} durationInFrames={props.document.durationInFrames} fps={props.document.fps} controls style={{width:'100%',maxHeight:480}} errorFallback={() => <p role="alert">{t('previewError')}</p>} />
    <label>{t('seek')}<input type="range" min="0" max={props.document.durationInFrames-1} value={frame} onChange={e=>{const f=Number(e.target.value);setFrame(f);ref.current?.seekTo(f)}} /><output>{frame} / {props.document.durationInFrames}</output></label>
  </div>
}
