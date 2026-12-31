export function normalizePhotoFile(complaint) {
  const photo = complaint?.photoFile || complaint?.photoBlob
  if (!photo) return null

  const name = photo.name || complaint?.photoName || 'evidence.jpg'
  const type = photo.type || complaint?.photoType || photo.blob?.type || 'image/jpeg'
  const blob = photo.blob || photo

  if (typeof File !== 'undefined') {
    if (photo instanceof File && photo.name) {
      return photo
    }
    try {
      return new File([blob], name, { type })
    } catch {}
  }

  if (!blob.name) {
    try {
      Object.defineProperty(blob, 'name', { value: name, configurable: true, writable: true })
    } catch {}
  }
  if (!blob.type) {
    try {
      Object.defineProperty(blob, 'type', { value: type, configurable: true, writable: true })
    } catch {}
  }
  return blob
}

export function normalizeAudioBlob(complaint) {
  const audio = complaint?.audioBlob || complaint?.audioFile || complaint?.voiceNote?.blob
  if (!audio) return null

  const type = audio.type || complaint?.audioMimeType || complaint?.audioContentType || 'audio/webm'
  const blob = audio.blob || audio

  if (typeof Blob !== 'undefined') {
    if (blob instanceof Blob && blob.type === type) {
      return blob
    }
    try {
      return new Blob([blob], { type })
    } catch {}
  }

  if (!blob.type) {
    try {
      Object.defineProperty(blob, 'type', { value: type, configurable: true, writable: true })
    } catch {}
  }
  return blob
}

export const SUPPORTED_MEDIA_SIGNATURES = Object.freeze({
  jpeg: { mimeTypes: ['image/jpeg', 'image/jpg'], extensions: ['jpg', 'jpeg'] },
  png: { mimeTypes: ['image/png'], extensions: ['png'] },
  webp: { mimeTypes: ['image/webp'], extensions: ['webp'] },
  webm: { mimeTypes: ['audio/webm', 'video/webm'], extensions: ['webm'] },
  ogg: { mimeTypes: ['audio/ogg'], extensions: ['ogg', 'oga'] },
  mp4: { mimeTypes: ['audio/mp4', 'video/mp4'], extensions: ['mp4', 'm4a'] },
  wav: { mimeTypes: ['audio/wav', 'audio/x-wav'], extensions: ['wav'] },
})

const POLYGLOT_PATTERNS = [
  '<svg',
  '<script',
  '<!doctype html',
  '<html',
  'javascript:',
  'onerror=',
  'onload=',
]

function asciiSlice(bytes, start, length) {
  let out = ''
  const end = Math.min(bytes.length, start + length)
  for (let i = start; i < end; i += 1) {
    out += String.fromCharCode(bytes[i])
  }
  return out
}

/**
 * Identifies the actual container/image format strictly from binary magic bytes.
 */
export function detectMediaSignature(inputBytes) {
  const bytes = inputBytes instanceof Uint8Array ? inputBytes : new Uint8Array(inputBytes || 0)
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'jpeg'
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'png'
  }
  if (bytes.length >= 12 && asciiSlice(bytes, 0, 4) === 'RIFF') {
    const tag = asciiSlice(bytes, 8, 4)
    if (tag === 'WEBP') return 'webp'
    if (tag === 'WAVE') return 'wav'
  }
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x1a &&
    bytes[1] === 0x45 &&
    bytes[2] === 0xdf &&
    bytes[3] === 0xa3
  ) {
    return 'webm'
  }
  if (bytes.length >= 4 && asciiSlice(bytes, 0, 4) === 'OggS') {
    return 'ogg'
  }
  if (bytes.length >= 8 && asciiSlice(bytes, 4, 4) === 'ftyp') {
    return 'mp4'
  }
  return null
}

/**
 * Scans leading and trailing windows for embedded HTML/SVG/script polyglot markers.
 */
export function detectPolyglotPayload(inputBytes, windowBytes = 512) {
  const bytes = inputBytes instanceof Uint8Array ? inputBytes : new Uint8Array(inputBytes || 0)
  if (bytes.length === 0) return { detected: false, marker: null }

  const head = asciiSlice(bytes, 0, windowBytes).toLowerCase()
  const tailStart = Math.max(0, bytes.length - windowBytes)
  const tail = asciiSlice(bytes, tailStart, bytes.length - tailStart).toLowerCase()

  for (const marker of POLYGLOT_PATTERNS) {
    if (head.includes(marker) || tail.includes(marker)) {
      return { detected: true, marker }
    }
  }
  return { detected: false, marker: null }
}

/**
 * Validates size, MIME, filename extension, magic-byte signature, and polyglot
 * safety in canonical order.
 */
export function validateEvidenceIntegrity({
  bytes,
  mimeType = '',
  fileName = '',
  maxBytes = 5 * 1024 * 1024,
  allowedFormats = Object.keys(SUPPORTED_MEDIA_SIGNATURES),
}) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0)

  if (view.length === 0) {
    return { valid: false, code: 'EMPTY_FILE', reason: 'Evidence file is empty.' }
  }
  if (Number.isFinite(maxBytes) && view.length > maxBytes) {
    return { valid: false, code: 'OVERSIZED_FILE', reason: `File exceeds maximum size of ${maxBytes} bytes.` }
  }

  const normalizedMime = String(mimeType || '').trim().toLowerCase()
  const allowedEntries = allowedFormats
    .map((fmt) => [fmt, SUPPORTED_MEDIA_SIGNATURES[fmt]])
    .filter(([, meta]) => Boolean(meta))

  const mimeFormat = allowedEntries.find(([, meta]) => meta.mimeTypes.includes(normalizedMime))?.[0] || null
  if (!mimeFormat) {
    return { valid: false, code: 'UNSUPPORTED_MIME', reason: `Unsupported MIME type: ${normalizedMime || 'missing'}.` }
  }

  const extMatch = String(fileName || '').trim().toLowerCase().match(/\.([a-z0-9]+)$/)
  if (extMatch) {
    const ext = extMatch[1]
    if (!SUPPORTED_MEDIA_SIGNATURES[mimeFormat].extensions.includes(ext)) {
      return {
        valid: false,
        code: 'EXTENSION_MISMATCH',
        reason: `File extension .${ext} does not match MIME type ${normalizedMime}.`,
      }
    }
  }

  const detectedFormat = detectMediaSignature(view)
  if (!detectedFormat || !allowedFormats.includes(detectedFormat) || detectedFormat !== mimeFormat) {
    return {
      valid: false,
      code: 'INVALID_SIGNATURE',
      reason: `Binary file signature (${detectedFormat || 'unknown'}) does not match declared format (${mimeFormat}).`,
    }
  }

  const polyglot = detectPolyglotPayload(view)
  if (polyglot.detected) {
    return {
      valid: false,
      code: 'POLYGLOT_DETECTED',
      reason: `Suspicious embedded markup/script marker detected: ${polyglot.marker}`,
    }
  }

  return { valid: true, format: detectedFormat, mimeType: normalizedMime, size: view.length }
}
