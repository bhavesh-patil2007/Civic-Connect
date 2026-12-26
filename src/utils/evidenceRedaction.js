/**
 * Client-Side Evidence Privacy Redaction Pipeline (#516).
 *
 * Strips EXIF/GPS/APPn metadata from JPEG byte streams, applies deterministic
 * pixelation/blur masking to user- or detector-specified regions, and computes
 * post-redaction SHA-256 provenance metadata prior to upload.
 */

const JPEG_SOI = 0xffd8
const JPEG_EOI = 0xffd9
const JPEG_SOS = 0xffda
const JPEG_COM = 0xfffe
const JPEG_APP1 = 0xffe1
const JPEG_APP15 = 0xffef

/**
 * Strips EXIF (APP1), XMP/IPTC/ICC/vendor APP1–APP15 segments, and COM
 * comments from a JPEG byte array while preserving image entropy data and JFIF.
 * Non-JPEG inputs are returned unchanged with `exifStripped: false`.
 */
export function stripJpegExifMetadata(inputBytes) {
  const bytes = inputBytes instanceof Uint8Array ? inputBytes : new Uint8Array(inputBytes || 0)
  if (bytes.length < 4) {
    return { bytes, exifStripped: false, removedSegments: 0 }
  }

  const soi = (bytes[0] << 8) | bytes[1]
  if (soi !== JPEG_SOI) {
    return { bytes, exifStripped: false, removedSegments: 0 }
  }

  const chunks = [bytes.slice(0, 2)]
  let offset = 2
  let removedSegments = 0

  while (offset + 1 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      chunks.push(bytes.slice(offset))
      break
    }

    const marker = (bytes[offset] << 8) | bytes[offset + 1]
    if (marker === JPEG_EOI) {
      chunks.push(bytes.slice(offset, offset + 2))
      break
    }

    // Start of Scan: copy remaining compressed image data verbatim.
    if (marker === JPEG_SOS) {
      chunks.push(bytes.slice(offset))
      break
    }

    // Standalone markers without length fields (RST0–RST7, TEM).
    if (marker >= 0xffd0 && marker <= 0xffd7) {
      chunks.push(bytes.slice(offset, offset + 2))
      offset += 2
      continue
    }

    if (offset + 3 >= bytes.length) {
      chunks.push(bytes.slice(offset))
      break
    }

    const segmentLength = (bytes[offset + 2] << 8) | bytes[offset + 3]
    const totalLength = 2 + segmentLength
    if (segmentLength < 2 || offset + totalLength > bytes.length) {
      chunks.push(bytes.slice(offset))
      break
    }

    const isMetadataSegment =
      (marker >= JPEG_APP1 && marker <= JPEG_APP15) || marker === JPEG_COM

    if (isMetadataSegment) {
      removedSegments += 1
    } else {
      chunks.push(bytes.slice(offset, offset + totalLength))
    }

    offset += totalLength
  }

  const outputLength = chunks.reduce((sum, part) => sum + part.length, 0)
  const output = new Uint8Array(outputLength)
  let cursor = 0
  for (const part of chunks) {
    output.set(part, cursor)
    cursor += part.length
  }

  return {
    bytes: output,
    exifStripped: removedSegments > 0,
    removedSegments,
  }
}

/**
 * Clamps a redaction rectangle into valid integer bounds for an image.
 */
export function normalizeRedactionRegion(region, width, height) {
  if (!region || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return null
  }
  const rawX = Number(region.x) || 0
  const rawY = Number(region.y) || 0
  const rawW = Number(region.width) || 0
  const rawH = Number(region.height) || 0

  const x = Math.max(0, Math.min(Math.floor(width), Math.floor(rawX)))
  const y = Math.max(0, Math.min(Math.floor(height), Math.floor(rawY)))
  const maxW = Math.floor(width) - x
  const maxH = Math.floor(height) - y
  const w = Math.max(0, Math.min(maxW, Math.ceil(rawW)))
  const h = Math.max(0, Math.min(maxH, Math.ceil(rawH)))

  if (w <= 0 || h <= 0) return null

  return {
    x,
    y,
    width: w,
    height: h,
    reason: typeof region.reason === 'string' && region.reason.trim() ? region.reason.trim() : 'pii',
  }
}

/**
 * Applies deterministic block pixelation/redaction directly onto an RGBA
 * pixel buffer (ImageData-compatible `{ data, width, height }`).
 */
export function applyRegionRedactionToImageData(imageData, regions = [], blockSize = 8) {
  if (!imageData || !imageData.data || !imageData.width || !imageData.height) {
    return { imageData, appliedCount: 0, normalizedRegions: [] }
  }

  const { width, height } = imageData
  const outputData = new Uint8ClampedArray(imageData.data)
  const safeBlock = Math.max(2, Math.floor(Number(blockSize) || 8))
  const normalizedRegions = []

  for (const region of Array.isArray(regions) ? regions : []) {
    const norm = normalizeRedactionRegion(region, width, height)
    if (!norm) continue
    normalizedRegions.push(norm)

    for (let by = norm.y; by < norm.y + norm.height; by += safeBlock) {
      const endY = Math.min(norm.y + norm.height, by + safeBlock)
      for (let bx = norm.x; bx < norm.x + norm.width; bx += safeBlock) {
        const endX = Math.min(norm.x + norm.width, bx + safeBlock)

        let rSum = 0
        let gSum = 0
        let bSum = 0
        let aSum = 0
        let count = 0

        for (let py = by; py < endY; py += 1) {
          for (let px = bx; px < endX; px += 1) {
            const idx = (py * width + px) * 4
            rSum += outputData[idx]
            gSum += outputData[idx + 1]
            bSum += outputData[idx + 2]
            aSum += outputData[idx + 3]
            count += 1
          }
        }

        if (count === 0) continue
        const rAvg = Math.round(rSum / count)
        const gAvg = Math.round(gSum / count)
        const bAvg = Math.round(bSum / count)
        const aAvg = Math.round(aSum / count)

        for (let py = by; py < endY; py += 1) {
          for (let px = bx; px < endX; px += 1) {
            const idx = (py * width + px) * 4
            outputData[idx] = rAvg
            outputData[idx + 1] = gAvg
            outputData[idx + 2] = bAvg
            outputData[idx + 3] = aAvg
          }
        }
      }
    }
  }

  return {
    imageData: { data: outputData, width, height },
    appliedCount: normalizedRegions.length,
    normalizedRegions,
  }
}

export async function computeBytesSha256(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0)
  const buffer = await globalThis.crypto.subtle.digest('SHA-256', view)
  return Array.from(new Uint8Array(buffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

export function buildRedactionProvenance({
  sha256,
  exifStripped = false,
  removedMetadataSegments = 0,
  redactedRegionCount = 0,
  regions = [],
  contentType = 'image/jpeg',
  originalSizeBytes = null,
  redactedSizeBytes = null,
  redactedAt = new Date().toISOString(),
}) {
  return {
    redacted: Boolean(exifStripped || redactedRegionCount > 0),
    exifStripped: Boolean(exifStripped),
    removedMetadataSegments: Number(removedMetadataSegments) || 0,
    redactedRegionCount: Number(redactedRegionCount) || 0,
    regions,
    sha256: sha256 || null,
    contentType,
    originalSizeBytes,
    redactedSizeBytes,
    redactedAt,
    pipelineVersion: '1.0',
  }
}

/**
 * Runs EXIF stripping + SHA-256 provenance hashing on raw evidence bytes.
 */
export async function redactEvidenceBytes(
  rawBytes,
  { contentType = 'image/jpeg', regions = [], redactedAt = new Date().toISOString() } = {}
) {
  const input = rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes || 0)
  const stripped =
    contentType === 'image/jpeg' || contentType === 'image/jpg'
      ? stripJpegExifMetadata(input)
      : { bytes: input, exifStripped: false, removedSegments: 0 }

  const sha256 = await computeBytesSha256(stripped.bytes)
  const provenance = buildRedactionProvenance({
    sha256,
    exifStripped: stripped.exifStripped,
    removedMetadataSegments: stripped.removedSegments,
    redactedRegionCount: Array.isArray(regions) ? regions.length : 0,
    regions,
    contentType,
    originalSizeBytes: input.length,
    redactedSizeBytes: stripped.bytes.length,
    redactedAt,
  })

  return {
    bytes: stripped.bytes,
    provenance,
  }
}
