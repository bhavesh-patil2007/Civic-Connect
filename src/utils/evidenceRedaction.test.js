import { describe, expect, it } from 'vitest'
import {
  stripJpegExifMetadata,
  normalizeRedactionRegion,
  applyRegionRedactionToImageData,
  computeBytesSha256,
  buildRedactionProvenance,
  redactEvidenceBytes,
} from './evidenceRedaction'

function buildSampleJpegWithExif() {
  // Minimal valid-structure JPEG: SOI + APP1 (EXIF GPS payload) + COM + SOS + entropy + EOI
  const app1Payload = new TextEncoder().encode('Exif\0\0GPS_SECRET_LAT_19.0760')
  const app1Len = app1Payload.length + 2
  const comPayload = new TextEncoder().encode('Camera comment')
  const comLen = comPayload.length + 2

  return new Uint8Array([
    0xff, 0xd8, // SOI
    0xff, 0xe1, (app1Len >> 8) & 0xff, app1Len & 0xff, ...app1Payload, // APP1 (EXIF)
    0xff, 0xfe, (comLen >> 8) & 0xff, comLen & 0xff, ...comPayload, // COM
    0xff, 0xda, 0x00, 0x03, 0x01, // SOS header
    0xaa, 0xbb, 0xcc, // compressed scan data
    0xff, 0xd9, // EOI
  ])
}

describe('evidenceRedaction (#516)', () => {
  it('strips APP1 EXIF and COM segments while keeping SOS scan data', () => {
    const raw = buildSampleJpegWithExif()
    const { bytes, exifStripped, removedSegments } = stripJpegExifMetadata(raw)

    expect(exifStripped).toBe(true)
    expect(removedSegments).toBe(2)
    expect(bytes.length).toBeLessThan(raw.length)

    const decoded = new TextDecoder().decode(bytes)
    expect(decoded).not.toContain('GPS_SECRET')
    expect(decoded).not.toContain('Camera comment')
    expect(bytes[0]).toBe(0xff)
    expect(bytes[1]).toBe(0xd8)
    expect(bytes[bytes.length - 2]).toBe(0xff)
    expect(bytes[bytes.length - 1]).toBe(0xd9)
  })

  it('leaves non-JPEG inputs unchanged', () => {
    const pngHeader = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const result = stripJpegExifMetadata(pngHeader)
    expect(result.exifStripped).toBe(false)
    expect(result.removedSegments).toBe(0)
    expect(result.bytes).toEqual(pngHeader)
  })

  it('normalizes and clamps redaction regions to image dimensions', () => {
    expect(normalizeRedactionRegion({ x: -10, y: 5, width: 100, height: 100 }, 40, 30)).toEqual({
      x: 0,
      y: 5,
      width: 40,
      height: 25,
      reason: 'pii',
    })
    expect(normalizeRedactionRegion({ x: 100, y: 0, width: 10, height: 10 }, 40, 30)).toBeNull()
  })

  it('pixelates only the specified region and leaves outside pixels intact', () => {
    const width = 4
    const height = 4
    const data = new Uint8ClampedArray(width * height * 4)
    for (let i = 0; i < width * height; i += 1) {
      data[i * 4] = i * 10
      data[i * 4 + 1] = 20
      data[i * 4 + 2] = 30
      data[i * 4 + 3] = 255
    }

    const { imageData, appliedCount } = applyRegionRedactionToImageData(
      { data, width, height },
      [{ x: 0, y: 0, width: 2, height: 2, reason: 'face' }],
      2
    )

    expect(appliedCount).toBe(1)
    // Top-left 2x2 block pixels averaged together -> identical R value
    expect(imageData.data[0]).toBe(imageData.data[4])
    expect(imageData.data[0]).toBe(imageData.data[(1 * width + 1) * 4])
    // Pixel outside region remains unchanged (index 15 -> R = 150)
    expect(imageData.data[15 * 4]).toBe(150)
  })

  it('generates post-redaction SHA-256 provenance metadata', async () => {
    const raw = buildSampleJpegWithExif()
    const result = await redactEvidenceBytes(raw, {
      contentType: 'image/jpeg',
      regions: [{ x: 10, y: 10, width: 20, height: 20, reason: 'plate' }],
      redactedAt: '2026-12-27T00:00:00.000Z',
    })

    const directHash = await computeBytesSha256(result.bytes)
    expect(result.provenance.sha256).toBe(directHash)
    expect(result.provenance.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(result.provenance.redacted).toBe(true)
    expect(result.provenance.exifStripped).toBe(true)
    expect(result.provenance.redactedRegionCount).toBe(1)
    expect(result.provenance.redactedSizeBytes).toBeLessThan(result.provenance.originalSizeBytes)

    const emptyProv = buildRedactionProvenance({ sha256: 'abc' })
    expect(emptyProv.redacted).toBe(false)
  })
})
