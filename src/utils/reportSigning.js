/**
 * Cryptographically Signed Civic Accountability Reports & Verifier (#519).
 *
 * Uses Web Crypto ECDSA (P-256 / SHA-256) with deterministic canonical JSON
 * serialization and `kid`-indexed key rotation for offline verification.
 */

export const REPORT_SIGNATURE_ALG = 'ECDSA-P256-SHA256'
export const REPORT_ENVELOPE_VERSION = '1.0'

function getSubtle() {
  const subtle = globalThis.crypto?.subtle
  if (!subtle) {
    throw new Error('Web Crypto SubtleCrypto API is unavailable in this environment.')
  }
  return subtle
}

function bytesToBase64(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  let binary = ''
  for (let i = 0; i < view.length; i += 1) {
    binary += String.fromCharCode(view[i])
  }
  return btoa(binary)
}

function base64ToBytes(base64) {
  const binary = atob(base64)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i)
  }
  return out
}

function sortCanonical(value) {
  if (value === null || value === undefined) return value
  if (Array.isArray(value)) {
    return value.map(sortCanonical)
  }
  if (typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value).sort()) {
      const entry = value[key]
      if (entry !== undefined) {
        out[key] = sortCanonical(entry)
      }
    }
    return out
  }
  return value
}

/**
 * Serializes any JSON-compatible report payload deterministically regardless
 * of object key insertion order.
 */
export function canonicalizeReportPayload(payload) {
  return JSON.stringify(sortCanonical(payload))
}

export async function computeReportDigest(payload) {
  const canonical = canonicalizeReportPayload(payload)
  const encoded = new TextEncoder().encode(canonical)
  const hashBuffer = await getSubtle().digest('SHA-256', encoded)
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

export async function generateSigningKeyPair(kid = `key-${Date.now()}`) {
  const subtle = getSubtle()
  const keyPair = await subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify']
  )
  const publicJwk = await subtle.exportKey('jwk', keyPair.publicKey)
  return {
    kid,
    publicKey: keyPair.publicKey,
    privateKey: keyPair.privateKey,
    publicJwk: { ...publicJwk, kid },
  }
}

export async function importVerificationKey(keyOrJwk) {
  if (!keyOrJwk) {
    throw new Error('Verification key is required.')
  }
  if (typeof CryptoKey !== 'undefined' && keyOrJwk instanceof CryptoKey) {
    return keyOrJwk
  }
  if (keyOrJwk.kty === 'EC') {
    return getSubtle().importKey(
      'jwk',
      keyOrJwk,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify']
    )
  }
  throw new Error('Unsupported public key format.')
}

export async function createSignedReportEnvelope({
  payload,
  privateKey,
  kid,
  issuedAt = new Date().toISOString(),
}) {
  if (!privateKey || !kid) {
    throw new Error('privateKey and kid are required to sign a report envelope.')
  }
  const canonical = canonicalizeReportPayload(payload)
  const digest = await computeReportDigest(payload)
  const signedInput = new TextEncoder().encode(`${REPORT_ENVELOPE_VERSION}|${kid}|${issuedAt}|${digest}|${canonical}`)
  const sigBuffer = await getSubtle().sign(
    { name: 'ECDSA', hash: { name: 'SHA-256' } },
    privateKey,
    signedInput
  )

  return {
    version: REPORT_ENVELOPE_VERSION,
    alg: REPORT_SIGNATURE_ALG,
    kid,
    issuedAt,
    digest,
    signature: bytesToBase64(new Uint8Array(sigBuffer)),
    payload,
  }
}

/**
 * Verifies a signed report envelope offline against a `kid`-indexed keyring.
 * Accepts either a plain object `{ [kid]: CryptoKey | JWK }` or a Map.
 */
export async function verifySignedReportEnvelope(envelope, keyRing) {
  if (!envelope || typeof envelope !== 'object') {
    return { valid: false, reason: 'Invalid envelope object.' }
  }
  if (envelope.alg !== REPORT_SIGNATURE_ALG) {
    return { valid: false, reason: `Unsupported algorithm: ${envelope.alg}` }
  }
  if (!envelope.kid || !envelope.digest || !envelope.signature || !envelope.issuedAt) {
    return { valid: false, reason: 'Envelope is missing required signature fields.' }
  }

  const keyEntry =
    keyRing instanceof Map
      ? keyRing.get(envelope.kid)
      : keyRing && typeof keyRing === 'object'
        ? keyRing[envelope.kid]
        : null

  if (!keyEntry) {
    return { valid: false, reason: `Unknown signing key id: ${envelope.kid}` }
  }

  const computedDigest = await computeReportDigest(envelope.payload)
  if (computedDigest !== envelope.digest) {
    return { valid: false, reason: 'Payload digest mismatch (report was altered).' }
  }

  try {
    const publicKey = await importVerificationKey(keyEntry)
    const canonical = canonicalizeReportPayload(envelope.payload)
    const signedInput = new TextEncoder().encode(
      `${envelope.version || REPORT_ENVELOPE_VERSION}|${envelope.kid}|${envelope.issuedAt}|${envelope.digest}|${canonical}`
    )
    const sigBytes = base64ToBytes(envelope.signature)
    const ok = await getSubtle().verify(
      { name: 'ECDSA', hash: { name: 'SHA-256' } },
      publicKey,
      sigBytes,
      signedInput
    )
    return ok
      ? { valid: true, kid: envelope.kid, digest: computedDigest, issuedAt: envelope.issuedAt }
      : { valid: false, reason: 'Cryptographic signature verification failed.' }
  } catch (err) {
    return { valid: false, reason: err?.message || 'Signature verification error.' }
  }
}
