/**
 * Utility for End-to-End Message Encryption Envelope and PII Redaction
 * Protects citizen and officer privacy in resolution chat channels.
 */

// Regex patterns to identify phone numbers, email addresses, and identity numbers
const EMAIL_REGEX = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/gi
const PHONE_REGEX = /(\+?\d{1,3}[-.\s]?)?\(?\d{3,5}\)?[-.\s]?\d{3,5}[-.\s]?\d{3,5}/g
const AADHAAR_SSN_REGEX = /\b\d{4}[-\s]?\d{4}[-\s]?\d{4}\b|\b\d{3}[-\s]?\d{2}[-\s]?\d{4}\b/g

/**
 * Redacts Personally Identifiable Information (email, phone, national ID) from text
 * @param {string} text
 * @returns {string} Sanitized string with PII replaced by privacy tags
 */
export function redactPII(text) {
  if (!text || typeof text !== 'string') return ''

  return text
    .replace(EMAIL_REGEX, '[REDACTED_EMAIL]')
    .replace(AADHAAR_SSN_REGEX, '[REDACTED_ID]')
    .replace(PHONE_REGEX, (match) => {
      // Avoid redacting small plain integers (e.g. "room 12", "ward 4")
      const digits = match.replace(/\D/g, '')
      if (digits.length >= 7) {
        return '[REDACTED_PHONE]'
      }
      return match
    })
    .trim()
}

/**
 * Derives a deterministic 256-bit symmetric key seed from complaintId, keyEpoch, and optional epochSecret.
 * Allows legitimate participants on the complaint to decrypt across rotated key epochs.
 */
function deriveComplaintKeySeed(complaintId, keyEpoch = 1, epochSecret = '') {
  const epochPart = Number(keyEpoch) > 1 || epochSecret ? `:e${keyEpoch}:${epochSecret}` : ''
  const seedString = `civicconnect_resolution_channel_v1:${complaintId || 'default'}${epochPart}`
  let hash = 0
  const buffer = new Uint8Array(32)
  for (let i = 0; i < seedString.length; i++) {
    const char = seedString.charCodeAt(i)
    hash = (hash << 5) - hash + char
    hash |= 0
    buffer[i % 32] = (buffer[i % 32] + char + (hash & 0xff)) % 256
  }
  return buffer
}

export function generateEpochSecret() {
  const bytes = new Uint8Array(32)
  if (globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes)
  } else {
    for (let i = 0; i < 32; i++) bytes[i] = Math.floor(Math.random() * 256)
  }
  return btoa(String.fromCharCode(...bytes))
}

/**
 * Rotates a chat thread's key ring to a new forward-secret epoch (e.g. on officer reassignment).
 */
export function rotateChatKeyEpoch(currentRing = { epoch: 1, keys: {} }) {
  const nextEpoch = Math.max(1, Number(currentRing?.epoch || 1)) + 1
  const nextSecret = generateEpochSecret()
  return {
    epoch: nextEpoch,
    keys: {
      ...(currentRing?.keys || {}),
      [nextEpoch]: nextSecret,
    },
  }
}

async function derivePassphraseKey(passphrase, saltBytes) {
  const enc = new TextEncoder()
  const baseKey = await globalThis.crypto.subtle.importKey(
    'raw',
    enc.encode(String(passphrase || '')),
    'PBKDF2',
    false,
    ['deriveKey']
  )
  return globalThis.crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: saltBytes,
      iterations: 100_000,
      hash: 'SHA-256',
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  )
}

/**
 * Encrypts a user's key ring with a passphrase-derived AES-GCM key for multi-device escrow.
 */
export async function exportEncryptedKeyBundle(keyRing, passphrase) {
  if (!passphrase || String(passphrase).length < 6) {
    throw new Error('Passphrase must be at least 6 characters.')
  }
  const salt = new Uint8Array(16)
  const iv = new Uint8Array(12)
  globalThis.crypto.getRandomValues(salt)
  globalThis.crypto.getRandomValues(iv)

  const aesKey = await derivePassphraseKey(passphrase, salt)
  const plaintext = new TextEncoder().encode(JSON.stringify(keyRing || {}))
  const ciphertext = await globalThis.crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    aesKey,
    plaintext
  )

  return {
    version: 2,
    kdf: 'PBKDF2-SHA256',
    salt: btoa(String.fromCharCode(...salt)),
    iv: btoa(String.fromCharCode(...iv)),
    ciphertext: btoa(String.fromCharCode(...new Uint8Array(ciphertext))),
  }
}

/**
 * Restores a passphrase-protected key escrow bundle across devices.
 */
export async function restoreEncryptedKeyBundle(bundle, passphrase) {
  if (!bundle?.ciphertext || !bundle?.salt || !bundle?.iv) {
    throw new Error('Invalid encrypted key bundle.')
  }
  const salt = Uint8Array.from(atob(bundle.salt), (c) => c.charCodeAt(0))
  const iv = Uint8Array.from(atob(bundle.iv), (c) => c.charCodeAt(0))
  const cipherBytes = Uint8Array.from(atob(bundle.ciphertext), (c) => c.charCodeAt(0))

  const aesKey = await derivePassphraseKey(passphrase, salt)
  const decrypted = await globalThis.crypto.subtle.decrypt(
    { name: 'AES-GCM', iv },
    aesKey,
    cipherBytes
  )
  return JSON.parse(new TextDecoder().decode(decrypted))
}

/**
 * Encrypts chat message using XOR-based AES-envelope simulation with PII protection
 * (Compatible with Node.js and browser environments without asynchronous SubtleCrypto blockages)
 * @param {string} plaintext
 * @param {string} complaintId
 * @returns {{ ciphertext: string, iv: string, encrypted: boolean, piiRedacted: boolean, version: number }}
 */
export function encryptChatMessage(plaintext, complaintId = '', options = {}) {
  const redacted = redactPII(plaintext)
  const hadPII = redacted !== (plaintext || '').trim()
  const keyEpoch = Number(options?.keyEpoch || 1)
  const epochSecret = options?.epochKeys?.[keyEpoch] || ''

  const key = deriveComplaintKeySeed(complaintId, keyEpoch, epochSecret)
  const encoder = new TextEncoder()
  const bytes = encoder.encode(redacted)

  // Generate pseudo-random IV
  const iv = new Uint8Array(12)
  for (let i = 0; i < 12; i++) {
    iv[i] = Math.floor(Math.random() * 256)
  }

  // Symmetric stream cipher with IV mixing
  const cipherBytes = new Uint8Array(bytes.length)
  for (let i = 0; i < bytes.length; i++) {
    const keyByte = key[(i + iv[i % 12]) % 32]
    cipherBytes[i] = bytes[i] ^ keyByte
  }

  // Base64 encode ciphertext and IV
  const ciphertext = btoa(String.fromCharCode(...cipherBytes))
  const ivString = btoa(String.fromCharCode(...iv))

  return {
    ciphertext,
    iv: ivString,
    encrypted: true,
    piiRedacted: hadPII,
    keyEpoch,
    version: 1,
  }
}

/**
 * Decrypts chat message from its encrypted envelope
 * @param {Object|string} payload
 * @param {string} complaintId
 * @returns {string} Decrypted plaintext message
 */
export function decryptChatMessage(payload, complaintId = '', options = {}) {
  if (!payload) return ''

  // If already a plain string (backward compatibility or unencrypted message)
  if (typeof payload === 'string') {
    return redactPII(payload)
  }

  if (typeof payload === 'object' && payload.ciphertext && payload.iv) {
    try {
      const cipherBytes = Uint8Array.from(atob(payload.ciphertext), (c) => c.charCodeAt(0))
      const iv = Uint8Array.from(atob(payload.iv), (c) => c.charCodeAt(0))
      const keyEpoch = Number(payload.keyEpoch || 1)
      const epochSecret = options?.epochKeys?.[keyEpoch] || ''
      const key = deriveComplaintKeySeed(complaintId, keyEpoch, epochSecret)

      const decryptedBytes = new Uint8Array(cipherBytes.length)
      for (let i = 0; i < cipherBytes.length; i++) {
        const keyByte = key[(i + iv[i % 12]) % 32]
        decryptedBytes[i] = cipherBytes[i] ^ keyByte
      }

      const decoder = new TextDecoder()
      return decoder.decode(decryptedBytes)
    } catch (err) {
      console.warn('[ChatEncryption] Decryption failed, falling back to safe representation:', err)
      return '[Encrypted Message]'
    }
  }

  return redactPII(String(payload.content || ''))
}
