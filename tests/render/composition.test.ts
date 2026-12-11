import { describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { compositionSchema, frameFromUs, type CompositionDocument } from '../../shared/composition.js'
export function sampleDocument(assetId = randomUUID()): CompositionDocument {
  return {schemaVersion:1,engineVersion:'phase5-v1',fps:30,width:1280,height:720,durationInFrames:60,clips:[{id:randomUUID(),assetId,sourceStartFrame:0,startFrame:0,durationInFrames:60,fit:'contain'}],voice:null,originalVolume:1,voiceVolume:1,captions:{enabled:true,cues:[{id:randomUUID(),startFrame:0,endFrame:60,text:'မင်္ဂလာပါ · Hello 123'}]},output:{format:'mp4',codec:'h264',audioCodec:'aac'}}
}
describe('canonical frame timeline',()=>{
  it('rounds microseconds to the nearest 30 fps frame with bounded error',()=>{for(const us of [0,16666,16667,33333,999999,123456789])expect(Math.abs(frameFromUs(us)/30-us/1e6)).toBeLessThanOrEqual(1/60)})
  it('accepts only versioned bounded compositions with supported output presets',()=>{
    const doc=sampleDocument();expect(compositionSchema.safeParse(doc).success).toBe(true)
    for(const patch of [{schemaVersion:2},{engineVersion:'future'},{fps:24},{width:1920,height:1920},{durationInFrames:108001},{urls:{untrusted:'https://evil.invalid'}},{output:{format:'webm',codec:'vp9',audioCodec:'opus'}}])expect(compositionSchema.safeParse({...doc,...patch}).success).toBe(false)
  })
  it('rejects gaps, overlaps, duplicate clips, trailing black frames and out-of-range captions',()=>{
    const doc=sampleDocument(),clip=doc.clips[0]
    for(const clips of [[{...clip,startFrame:1}],[clip,{...clip,startFrame:30}],[clip,{...clip,startFrame:60}],[{...clip,durationInFrames:30}]])expect(compositionSchema.safeParse({...doc,clips}).success).toBe(false)
    for(const cue of [{startFrame:2,endFrame:1},{startFrame:0,endFrame:61}])expect(compositionSchema.safeParse({...doc,captions:{enabled:true,cues:[{...doc.captions.cues[0],...cue}]}}).success).toBe(false)
    const cue=doc.captions.cues[0]
    for(const cues of [[{...cue,endFrame:40},{...cue,id:randomUUID(),startFrame:30}], [{...cue,endFrame:30},{...cue,startFrame:30}]])expect(compositionSchema.safeParse({...doc,captions:{enabled:true,cues}}).success).toBe(false)
  })
})
