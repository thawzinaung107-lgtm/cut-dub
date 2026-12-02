import { createHash } from 'node:crypto'
import { z } from 'zod'
export class VoiceError extends Error { constructor(public readonly status: 400|404|409|429|503, public readonly code:string) { super(code); this.name='VoiceError' } }
export const uuid=z.string().uuid().transform(v=>v.toLowerCase())
export function parseVoice<T>(schema:z.ZodType<T>,raw:unknown):T {const parsed=schema.safeParse(raw);if(!parsed.success)throw new VoiceError(400,'INVALID_VOICE_REQUEST');return parsed.data}
export function voiceChecksum(value:unknown):string {return createHash('sha256').update(JSON.stringify(value)).digest('hex')}
