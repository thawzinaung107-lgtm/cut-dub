import { Composition, registerRoot } from 'remotion'
import { VideoComposition } from './Composition'
import type { CompositionInput } from '../../../shared/composition'
const empty: CompositionInput = { document: { schemaVersion: 1, engineVersion: 'phase5-v1', fps: 30, width: 1280, height: 720, durationInFrames: 30, clips: [], voice: null, originalVolume: 1, voiceVolume: 1, captions: { enabled: false, cues: [] }, output: { format: 'mp4', codec: 'h264', audioCodec: 'aac' } }, urls: {}, fontUrl: '', latinFontUrl: '' }
registerRoot(() => <Composition id="FinalVideo" component={VideoComposition} width={1280} height={720} fps={30} durationInFrames={30} defaultProps={empty} calculateMetadata={({ props }) => ({ width: props.document.width, height: props.document.height, fps: props.document.fps, durationInFrames: props.document.durationInFrames })} />)
