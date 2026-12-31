import { describe, expect, it } from 'vitest'
import {
  detectMediaSignature,
  detectPolyglotPayload,
  validateEvidenceIntegrity,
} from './evidenceNormalization'

const FIXTURES = {
  jpeg: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]),
  png: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]),
  webp: new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]),
  wav: new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45]),
  webm: new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x00, 0x00, 0x00]),
  ogg: new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02, 0x00, 0x00]),
  mp4: new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]),
}

describe('evidenceNormalization signature & polyglot defense (#749)', () => {
  it.each(Object.entries(FIXTURES))('detects valid %s magic bytes', (format, bytes) => {
    expect(detectMediaSignature(bytes)).toBe(format)
  })

  it('accepts consistent MIME, extension, and binary signature', () => {
    expect(
      validateEvidenceIntegrity({
        bytes: FIXTURES.jpeg,
        mimeType: 'image/jpeg',
        fileName: 'pothole.jpg',
      })
    ).toMatchObject({ valid: true, format: 'jpeg' })

    expect(
      validateEvidenceIntegrity({
        bytes: FIXTURES.webm,
        mimeType: 'audio/webm',
        fileName: 'voice.webm',
      })
    ).toMatchObject({ valid: true, format: 'webm' })
  })

  it('enforces canonical error ordering: empty -> size -> mime -> extension -> signature -> polyglot', () => {
    expect(
      validateEvidenceIntegrity({ bytes: new Uint8Array([]), mimeType: 'image/jpeg', fileName: 'a.jpg' }).code
    ).toBe('EMPTY_FILE')

    expect(
      validateEvidenceIntegrity({ bytes: FIXTURES.jpeg, mimeType: 'image/jpeg', fileName: 'a.jpg', maxBytes: 4 }).code
    ).toBe('OVERSIZED_FILE')

    expect(
      validateEvidenceIntegrity({ bytes: FIXTURES.jpeg, mimeType: 'image/svg+xml', fileName: 'a.svg' }).code
    ).toBe('UNSUPPORTED_MIME')

    expect(
      validateEvidenceIntegrity({ bytes: FIXTURES.jpeg, mimeType: 'image/jpeg', fileName: 'evil.png' }).code
    ).toBe('EXTENSION_MISMATCH')

    expect(
      validateEvidenceIntegrity({ bytes: FIXTURES.png, mimeType: 'image/jpeg', fileName: 'spoof.jpg' }).code
    ).toBe('INVALID_SIGNATURE')
  })

  it('detects and rejects SVG/script polyglot payloads disguised with valid JPEG headers', () => {
    const scriptTail = new TextEncoder().encode('<script>alert(1)</script>')
    const polyglot = new Uint8Array(FIXTURES.jpeg.length + scriptTail.length)
    polyglot.set(FIXTURES.jpeg, 0)
    polyglot.set(scriptTail, FIXTURES.jpeg.length)

    expect(detectPolyglotPayload(polyglot)).toEqual({ detected: true, marker: '<script' })
    expect(
      validateEvidenceIntegrity({ bytes: polyglot, mimeType: 'image/jpeg', fileName: 'innocent.jpg' }).code
    ).toBe('POLYGLOT_DETECTED')
  })
})
