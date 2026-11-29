// These checks identify a container signature, never malware safety or codec validity.
const formats: Record<string, { type: 'video' | 'audio' | 'image'; extensions: string[] }> = {
  'video/mp4': { type: 'video', extensions: ['mp4'] },
  'video/webm': { type: 'video', extensions: ['webm'] },
  'video/quicktime': { type: 'video', extensions: ['mov'] },
  'video/x-matroska': { type: 'video', extensions: ['mkv'] },
  'video/matroska': { type: 'video', extensions: ['mkv'] },
  'audio/mpeg': { type: 'audio', extensions: ['mp3'] },
  'audio/wav': { type: 'audio', extensions: ['wav'] },
  'audio/x-wav': { type: 'audio', extensions: ['wav'] },
  'audio/mp4': { type: 'audio', extensions: ['m4a'] },
  'image/jpeg': { type: 'image', extensions: ['jpg', 'jpeg'] },
  'image/png': { type: 'image', extensions: ['png'] },
  'image/webp': { type: 'image', extensions: ['webp'] },
}
export function declaredFormat(fileName: string, mime: string) {
  if (!Object.prototype.hasOwnProperty.call(formats, mime)) return null
  const format = formats[mime]
  const extension = fileName.split('.').pop()?.toLowerCase() ?? ''
  return format?.extensions.includes(extension) ? format : null
}
export function verifiedSignature(bytes: Uint8Array, declared: string): string | null {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const ascii = (start: number, end: number) => b.toString('ascii', start, end)
  switch (declared) {
    case 'image/png': return b.length >= 24 && b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) && ascii(12, 16) === 'IHDR' ? declared : null
    case 'image/jpeg': return b.length >= 4 && b[0] === 255 && b[1] === 216 && b[2] === 255 ? declared : null
    case 'image/webp': return b.length >= 16 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP' ? declared : null
    case 'video/webm': return b.length >= 16 && b.readUInt32BE(0) === 0x1a45dfa3 && b.includes(Buffer.from('webm')) ? declared : null
    case 'video/x-matroska': case 'video/matroska': return b.length >= 16 && b.readUInt32BE(0) === 0x1a45dfa3 && b.includes(Buffer.from('matroska')) ? declared : null
    case 'video/mp4': case 'audio/mp4': case 'video/quicktime': {
      if (declared === 'video/quicktime' && b.length >= 16 && ['moov', 'mdat', 'wide'].includes(ascii(4, 8)) && b.readUInt32BE(0) >= 8) return declared
      if (b.length < 16 || ascii(4, 8) !== 'ftyp') return null
      const brands = ascii(8, Math.min(b.length, 64))
      if (declared === 'video/quicktime') return brands.includes('qt  ') ? declared : null
      return /isom|iso2|mp41|mp42|avc1|M4A |M4V |dash/.test(brands) ? declared : null
    }
    case 'audio/wav': case 'audio/x-wav': return b.length >= 16 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE' ? declared : null
    case 'audio/mpeg': return b.length >= 4 && (ascii(0, 3) === 'ID3' || (b[0] === 255 && (b[1] & 0xe0) === 0xe0 && (b[1] & 6) !== 0 && (b[2] & 0xf0) !== 0xf0)) ? declared : null
    default: return null
  }
}
