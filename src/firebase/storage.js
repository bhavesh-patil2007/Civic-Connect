
import { listAll, ref, uploadBytes, uploadBytesResumable, getBytes, getDownloadURL, deleteObject } from 'firebase/storage'
import { storage } from './services'
import { compressImage } from '@/utils/imageCompression'

export const MAX_PHOTO_SIZE_BYTES = 5 * 1024 * 1024 // 5MB
export const ALLOWED_PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/jpg']

export const MAX_PROFILE_PHOTO_SIZE_BYTES = 2 * 1024 * 1024 // 2MB
export const ALLOWED_PROFILE_PHOTO_TYPES = [
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
]

function validateImageFile(
  file,
  { maxSizeBytes, allowedTypes, allowedExtensions, formatError, sizeError }
) {
  if (!file) {
    return { valid: false, error: 'Please select a photo file.' }
  }

  if (file.size === 0) {
    return {
      valid: false,
      error: 'The selected file is empty. Please select a valid photo.',
    }
  }

  const normalizedType = (file.type || '').toLowerCase()
  const ext = (file.name || '').split('.').pop()?.toLowerCase()
  const isAllowedType =
    allowedTypes.includes(normalizedType) ||
    (!normalizedType && allowedExtensions.includes(ext))

  if (!isAllowedType) {
    return {
      valid: false,
      error: formatError,
    }
  }

  if (file.size > maxSizeBytes) {
    return {
      valid: false,
      error: sizeError,
    }
  }

  return { valid: true }
}

/**
 * Validates a photo file for complaint attachment.
 * - Must be within 5MB limit
 * - Must be image/jpeg or image/png format
 *
 * @param {File} file
 * @returns {{ valid: boolean, error?: string }}
 */
export function validateComplaintPhoto(file) {
  return validateImageFile(file, {
    maxSizeBytes: MAX_PHOTO_SIZE_BYTES,
    allowedTypes: ALLOWED_PHOTO_TYPES,
    allowedExtensions: ['jpg', 'jpeg', 'png'],
    formatError: 'Invalid file format. Only JPG and PNG images are supported.',
    sizeError: 'File size exceeds 5MB limit. Please select a smaller photo.',
  })
}

const ATTACHMENT_MIME_TO_EXT = {
  'image/jpeg': ['jpg', 'jpeg'],
  'image/jpg': ['jpg', 'jpeg'],
  'image/png': ['png'],
}

const ATTACHMENT_EXT_TO_MIME = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
}

/**
 * Validates complaint attachment filename, extension, MIME type, and size
 * without mutating the supplied File object.
 */
export function validateComplaintAttachmentMetadata(file, { maxBytes = MAX_PHOTO_SIZE_BYTES } = {}) {
  if (!file || typeof file !== 'object') {
    return { valid: false, code: 'INVALID_FILE', error: 'Please select a photo file.' }
  }
  const size = Number(file.size ?? 0)
  if (!Number.isFinite(size) || size <= 0) {
    return { valid: false, code: 'EMPTY_FILE', error: 'Selected file is empty.' }
  }
  if (size > maxBytes) {
    return { valid: false, code: 'FILE_TOO_LARGE', error: 'File size exceeds 5MB limit.' }
  }

  const filename = String(file.name || '').trim()
  const extMatch = filename.toLowerCase().match(/\.([a-z0-9]+)$/)
  const extension = extMatch ? extMatch[1] : ''
  if (!extension || !ATTACHMENT_EXT_TO_MIME[extension]) {
    return { valid: false, code: 'UNSUPPORTED_EXTENSION', error: 'Unsupported file extension.' }
  }

  const declaredMime = String(file.type || '').trim().toLowerCase()
  const mimeType = declaredMime || ATTACHMENT_EXT_TO_MIME[extension]
  if (!ATTACHMENT_MIME_TO_EXT[mimeType]) {
    return { valid: false, code: 'UNSUPPORTED_MIME', error: 'Unsupported MIME type.' }
  }
  if (!ATTACHMENT_MIME_TO_EXT[mimeType].includes(extension)) {
    return { valid: false, code: 'MIME_EXTENSION_MISMATCH', error: 'MIME type does not match file extension.' }
  }

  return {
    valid: true,
    metadata: {
      filename,
      extension,
      mimeType,
      size,
    },
  }
}

/**
 * Validates a user profile photo file.
 * - Must be within 2MB limit
 * - Must be PNG, JPEG, or WebP format
 *
 * @param {File} file
 * @returns {{ valid: boolean, error?: string }}
 */
export function validateProfilePhoto(file) {
  return validateImageFile(file, {
    maxSizeBytes: MAX_PROFILE_PHOTO_SIZE_BYTES,
    allowedTypes: ALLOWED_PROFILE_PHOTO_TYPES,
    allowedExtensions: ['jpg', 'jpeg', 'png', 'webp'],
    formatError:
      'Invalid file format. Only PNG, JPEG, and WebP images are supported.',
    sizeError: 'File size exceeds 2MB limit. Please select a smaller photo.',
  })
}

/**
 * Verify the actual file signature instead of trusting browser MIME metadata.
 */
export async function validateImageSignature(file, allowedFormats = ['jpeg', 'png']) {
  if (!file || typeof file.slice !== 'function') {
    return { valid: false, error: 'Invalid image file.' }
  }

  const bytes = new Uint8Array(await file.slice(0, 12).arrayBuffer())

  const isJpeg =
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff

  const isPng =
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a

  const isWebp =
    bytes.length >= 12 &&
    String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF' &&
    String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP'

  const valid =
    (allowedFormats.includes('jpeg') && isJpeg) ||
    (allowedFormats.includes('png') && isPng) ||
    (allowedFormats.includes('webp') && isWebp)

  return valid
    ? { valid: true }
    : { valid: false, error: 'File content does not match a supported image format.' }
}

/**
 * Sanitizes a filename to prevent path traversal or invalid characters.
 *
 * @param {string} name
 * @returns {string}
 */
export function sanitizeFilename(name = 'photo.jpg') {
  const base = name.replace(/^.*[\\/]/, '')
  const safe = base.replace(/[^a-zA-Z0-9._-]/g, '_')
  return safe || 'photo.jpg'
}

function readFileAsDataURL(file) {
  return new Promise((resolve) => {
    if (typeof FileReader === 'undefined') {
      resolve('https://images.unsplash.com/photo-1515162816999-a0c47dc192f7?w=800')
      return
    }

    const reader = new FileReader()
    reader.onerror = () => {
      resolve('https://images.unsplash.com/photo-1515162816999-a0c47dc192f7?w=800')
    }
    reader.onload = () => {
      const result = reader.result
      // Non-string or already compact data URL
      if (typeof result !== 'string' || result.length < 256 * 1024) {
        resolve(result)
        return
      }

      // In browser runtime, downscale large dev mock images to keep Firestore doc comfortably under 1MB limit
      if (typeof window !== 'undefined' && typeof Image !== 'undefined' && typeof document !== 'undefined') {
        try {
          const img = new Image()
          img.onload = () => {
            const maxDim = 800
            let { width, height } = img
            if (width > maxDim || height > maxDim) {
              if (width > height) {
                height = Math.round((height * maxDim) / width)
                width = maxDim
              } else {
                width = Math.round((width * maxDim) / height)
                height = maxDim
              }
            }
            const canvas = document.createElement('canvas')
            canvas.width = width
            canvas.height = height
            const ctx = canvas.getContext('2d')
            if (ctx) {
              ctx.drawImage(img, 0, 0, width, height)
              resolve(canvas.toDataURL('image/jpeg', 0.8))
              return
            }
            resolve(result)
          }
          img.onerror = () => resolve(result)
          img.src = result
          return
        } catch {
          resolve(result)
          return
        }
      }

      resolve(result)
    }
    reader.readAsDataURL(file)
  })
}

function resolveImageContentType(file) {
  if (file?.type) return file.type
  const ext = (file?.name || '').split('.').pop()?.toLowerCase()
  if (ext === 'png') return 'image/png'
  if (ext === 'webp') return 'image/webp'
  return 'image/jpeg'
}
async function createFileSha256(file) {
  if (!globalThis.crypto?.subtle) {
    throw new Error('Secure file integrity verification is unavailable in this browser.')
  }

  const fileBytes = Object.prototype.toString.call(file) === '[object ArrayBuffer]'
    ? new Uint8Array(file)
    : ArrayBuffer.isView(file)
    ? new Uint8Array(file.buffer, file.byteOffset, file.byteLength)
    : new Uint8Array(typeof file.arrayBuffer === 'function' ? await file.arrayBuffer() : await new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(reader.result)
        reader.onerror = () => reject(reader.error)
        reader.readAsArrayBuffer(file)
      }))
  const digest = await globalThis.crypto.subtle.digest('SHA-256', fileBytes)
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
}

function uploadFileResumably(storageRef, file, onProgress, complaintId, contentHash) {
  return new Promise((resolve, reject) => {
    const task = uploadBytesResumable(storageRef, file, {
      contentType: resolveImageContentType(file),
      customMetadata: { complaintId, contentHash, uploadedAt: new Date().toISOString() },
    })

    task.on(
      'state_changed',
      (snapshot) => {
        const progress = snapshot.totalBytes
          ? Math.round((snapshot.bytesTransferred / snapshot.totalBytes) * 100)
          : 0
        onProgress?.(progress)
      },
      reject,
      () => resolve(task.snapshot)
    )
  })
}

async function uploadImageWithDevFallback(
  file,
  storagePath,
  cleanFilename,
  customStorage = storage
) {
  // Dev fixture mode: stub upload with data URL so frontend UI/state testing is unblocked.
  // In automated test runs (MODE === 'test'), do not bypass when custom test storage is passed.
  const isDevFixture =
    import.meta.env.VITE_MOCK_STORAGE === 'true' &&
    (import.meta.env.MODE !== 'test' || customStorage === storage || !customStorage)

  if (isDevFixture) {
    const downloadUrl = await readFileAsDataURL(file)
    return {
      downloadUrl,
      path: storagePath,
      filename: cleanFilename,
    }
  }

  try {
    const storageRef = ref(customStorage, storagePath)
    await uploadBytes(storageRef, file, {
      contentType: resolveImageContentType(file),
    })

    const downloadUrl = await getDownloadURL(storageRef)

    return {
      downloadUrl,
      path: storagePath,
      filename: cleanFilename,
    }
  } catch (err) {
    if (
      import.meta.env.DEV &&
      import.meta.env.MODE !== 'test' &&
      import.meta.env.VITE_USE_EMULATORS !== 'true'
    ) {
      console.warn(
        'Firebase Storage upload failed; falling back to dev fixture data URL so UI flow is unblocked:',
        err
      )
      const downloadUrl = await readFileAsDataURL(file)
      return {
        downloadUrl,
        path: storagePath,
        filename: cleanFilename,
      }
    }
    throw err
  }
}

/**
 * Uploads a complaint photo to Firebase Cloud Storage.
 * Path: complaint-photos/{complaintId}/{filename}
 *
 * In local dev without storage backend, setting VITE_MOCK_STORAGE=true
 * allows testing the full attachment UI, previews, and zoom without blocking.
 *
 * @param {File} file
 * @param {string} complaintId
 * @param {object} [customStorage] - Optional storage instance for testing
 * @returns {Promise<{ downloadUrl: string, path: string, filename: string }>}
 */
export async function uploadComplaintPhoto(
  file,
  complaintId,
  customStorage = storage,
  progressOrAttempt,
  attemptIdArg = null
) {
  const onProgress = typeof progressOrAttempt === 'function' ? progressOrAttempt : undefined
  const attemptId = typeof progressOrAttempt === 'string' ? progressOrAttempt : attemptIdArg
  if (!complaintId) {
    throw new Error('A valid complaint ID is required for photo upload.')
  }

  const validation = validateComplaintPhoto(file)
  if (!validation.valid) {
    throw new Error(validation.error)
  }
  const signatureValidation = await validateImageSignature(file, ['jpeg', 'png'])
  if (!signatureValidation.valid) {
    throw new Error(signatureValidation.error)
  }

  const cleanFilename = `${attemptId ? `attempt-${attemptId}-` : ''}${sanitizeFilename(file.name)}`
  const storagePath = `complaint-photos/${complaintId}/${cleanFilename}`

  const isDevFixture =
    import.meta.env.VITE_MOCK_STORAGE === 'true' &&
    (import.meta.env.MODE !== 'test' || customStorage === storage || !customStorage)

  if (isDevFixture) {
    const downloadUrl = await readFileAsDataURL(file)
    const sha256 = await createFileSha256(file)
    onProgress?.(100)
    return {
      downloadUrl,
      path: storagePath,
      filename: cleanFilename,
      sha256,
    }
  }

  try {
    const sha256 = await createFileSha256(file)
    const storageRef = ref(customStorage, storagePath)

    await uploadFileResumably(storageRef, file, onProgress, complaintId, sha256)

    const uploadedBytes = await getBytes(storageRef)
    const uploadedSha256 = await createFileSha256(uploadedBytes)
    if (uploadedSha256 !== sha256) {
      throw new Error('Uploaded evidence integrity verification failed.')
    }

    const downloadUrl = await getDownloadURL(storageRef)
    onProgress?.(100)

    return {
      downloadUrl,
      path: storagePath,
      filename: cleanFilename,
      sha256,
    }
  } catch (err) {
    if (
      import.meta.env.DEV &&
      import.meta.env.MODE !== 'test' &&
      import.meta.env.VITE_USE_EMULATORS !== 'true'
    ) {
      console.warn('Firebase Storage upload failed; using dev fixture fallback:', err)
      const downloadUrl = await readFileAsDataURL(file)
      const fallbackSha256 = await createFileSha256(file)
      onProgress?.(100)

      return {
        downloadUrl,
        path: storagePath,
        filename: cleanFilename,
        sha256: fallbackSha256,
      }
    }

    throw err
  }
}

/**
 * Uploads a user's profile photo to Firebase Cloud Storage.
 * Path: profile-photos/{userId}/{timestamp}-{filename}
 *
 * @param {File} file
 * @param {string} userId
 * @param {object} [customStorage] - Optional storage instance for testing
 * @returns {Promise<{ downloadUrl: string, path: string, filename: string }>}
 */
export async function uploadProfilePhoto(file, userId, customStorage = storage) {
  if (!userId) {
    throw new Error('A valid user ID is required for profile photo upload.')
  }

  const validation = validateProfilePhoto(file)
  if (!validation.valid) {
    throw new Error(validation.error)
  }
  const signatureValidation = await validateImageSignature(file, ['jpeg', 'png', 'webp'])
  if (!signatureValidation.valid) {
    throw new Error(signatureValidation.error)
  }

  const cleanFilename = sanitizeFilename(file.name)
  const uniqueFilename = `${Date.now()}-${cleanFilename}`
  const storagePath = `profile-photos/${userId}/${uniqueFilename}`

  return uploadImageWithDevFallback(file, storagePath, uniqueFilename, customStorage)
}

// ============================================================
// AUDIO RECORDING CONFIGURATION
// ============================================================

export const MAX_AUDIO_DURATION_SECONDS = 60
export const MAX_AUDIO_SIZE_BYTES = 10 * 1024 * 1024 // 10MB

export const ALLOWED_AUDIO_TYPES = [
  'audio/webm',
  'audio/ogg',
  'audio/mp4',
  'audio/wav',
  'audio/x-wav',
  'audio/mpeg',
  'audio/aac',
]

/**
 * Validates a complaint voice recording.
 */
export function validateComplaintAudio(audioBlob, durationSeconds) {
  if (!audioBlob) {
    return { valid: false, error: 'Please record an audio note.' }
  }

  if (audioBlob.size === 0) {
    return { valid: false, error: 'The audio recording is empty.' }
  }

  const mimeType = (audioBlob.type || '').toLowerCase().split(';')[0].trim()

  if (!ALLOWED_AUDIO_TYPES.includes(mimeType)) {
    return {
      valid: false,
      error: 'Unsupported audio format. Please record in a supported audio format.',
    }
  }

  if (
    durationSeconds !== undefined &&
    (!Number.isFinite(durationSeconds) ||
      durationSeconds <= 0 ||
      durationSeconds > MAX_AUDIO_DURATION_SECONDS)
  ) {
    return {
      valid: false,
      error: 'Audio recording must be between 1 and 60 seconds.',
    }
  }

  if (audioBlob.size > MAX_AUDIO_SIZE_BYTES) {
    return {
      valid: false,
      error: 'Audio file size exceeds 10MB limit. Please record a shorter audio note.',
    }
  }

  return { valid: true }
}

/**
 * Uploads a complaint voice recording to Firebase Storage.
 * Path: complaint-audio/{complaintId}/{filename}
 */
export async function uploadComplaintAudio(
  audioBlob,
  complaintId,
  durationSeconds,
  customStorage = storage,
  attemptId = null
) {
  if (!complaintId) {
    throw new Error('A valid complaint ID is required for audio upload.')
  }

  const validation = validateComplaintAudio(audioBlob, durationSeconds)

  if (!validation.valid) {
    throw new Error(validation.error)
  }

  const mimeType = (audioBlob.type || '').toLowerCase().split(';')[0].trim()

  const extensions = {
    'audio/webm': 'webm',
    'audio/ogg': 'ogg',
    'audio/mp4': 'm4a',
    'audio/wav': 'wav',
    'audio/x-wav': 'wav',
    'audio/mpeg': 'mp3',
    'audio/aac': 'aac',
  }

  const extension = extensions[mimeType]
  const filename = `${attemptId ? `attempt-${attemptId}-` : ''}${sanitizeFilename(
    `voice-note-${Date.now()}.${extension}`
  )}`

  const storagePath = `complaint-audio/${complaintId}/${filename}`
  const storageRef = ref(customStorage, storagePath)

  await uploadBytes(storageRef, audioBlob, {
    contentType: mimeType,
  })

  const downloadUrl = await getDownloadURL(storageRef)

  return {
    downloadUrl,
    path: storagePath,
    filename,
    durationSeconds,
    contentType: mimeType,
  }
}

/**
 * Deletes a file from Firebase Cloud Storage by its path.
 * Safe against errors (logs and continues).
 *
 * @param {string} storagePath - The storage path to delete (e.g. complaint-photos/...)
 * @param {object} [customStorage] - Optional storage instance for testing
 * @returns {Promise<boolean>} True if deleted, false if file was not found or deletion failed
 */
export async function deleteStorageFile(storagePath, customStorage = storage) {
  if (!storagePath) return false
  try {
    const storageRef = ref(customStorage, storagePath)
    await deleteObject(storageRef)
    return true
  } catch (err) {
    if (err?.code === 'storage/object-not-found') return true
    if (
      import.meta.env.DEV &&
      import.meta.env.MODE !== 'test' &&
      import.meta.env.VITE_USE_EMULATORS !== 'true'
    ) {
      console.warn(`Failed to delete storage file at ${storagePath}:`, err)
    }
    return false
  }
}

/**
 * Cleans up multiple uploaded complaint evidence files from storage.
 *
 * @param {Array<string | { path: string }>} uploads - Array of storage paths or upload result objects
 * @param {object} [customStorage] - Optional storage instance
 * @returns {Promise<PromiseSettledResult<boolean>[]>}
 */
export async function deleteComplaintEvidence(uploads = [], customStorage = storage) {
  if (!Array.isArray(uploads) || uploads.length === 0) return []
  return Promise.allSettled(
    uploads.map((item) => {
      const path = typeof item === 'string' ? item : item?.path
      return deleteStorageFile(path, customStorage)
    })
  )
}

// Used by a queued retry after the previous tab closed between upload and commit.
// Storage rules permit authenticated reads of these existing complaint folders.
export async function listComplaintAttemptEvidence(complaintId, attemptId, customStorage = storage) {
  const paths = []
  for (const root of ['complaint-photos', 'complaint-audio']) {
    const folder = `${root}/${complaintId}`
    const listing = await listAll(ref(customStorage, folder))
    for (const item of listing.items) {
      if (item.name.startsWith(`attempt-${attemptId}-`)) paths.push(`${folder}/${item.name}`)
    }
  }
  return paths
}

/**
 * Uploads resolution proof photograph for Issue #253.
 * Storage path: complaint-resolution-proof/{complaintId}/{filename}
 *
 * @param {File} file - Resolution proof photo
 * @param {string} complaintId - Document ID in `issues`
 * @param {object} [customStorage] - Optional storage instance
 * @returns {Promise<{ downloadUrl: string, path: string, filename: string, contentType: string, size: number, uploadedAt: string }>}
 */
export async function uploadResolutionProof(file, complaintId, customStorage = storage) {
  if (!complaintId) {
    throw new Error('A valid complaint ID is required for resolution proof upload.')
  }
  const validation = validateComplaintPhoto(file)
  if (!validation.valid) {
    throw new Error(validation.error)
  }
  const signatureValidation = await validateImageSignature(file, ['jpeg', 'png'])
  if (!signatureValidation.valid) {
    throw new Error(signatureValidation.error)
  }

  const cleanFilename = sanitizeFilename(file.name)
  const storagePath = `complaint-resolution-proof/${complaintId}/${cleanFilename}`
  const contentType = file.type || 'image/jpeg'

  const isDevFixture =
    import.meta.env.VITE_MOCK_STORAGE === 'true' &&
    (import.meta.env.MODE !== 'test' || customStorage === storage || !customStorage)

  if (isDevFixture) {
    const downloadUrl = await readFileAsDataURL(file)
    return {
      downloadUrl,
      path: storagePath,
      filename: cleanFilename,
      contentType,
      size: file.size,
      uploadedAt: new Date().toISOString(),
    }
  }

  try {
    const storageRef = ref(customStorage, storagePath)
    await uploadBytes(storageRef, file, { contentType })
    const downloadUrl = await getDownloadURL(storageRef)
    return {
      downloadUrl,
      path: storagePath,
      filename: cleanFilename,
      contentType,
      size: file.size,
      uploadedAt: new Date().toISOString(),
    }
  } catch (err) {
    if (
      import.meta.env.DEV &&
      import.meta.env.MODE !== 'test' &&
      import.meta.env.VITE_USE_EMULATORS !== 'true'
    ) {
      const downloadUrl = await readFileAsDataURL(file)
      return {
        downloadUrl,
        path: storagePath,
        filename: cleanFilename,
        contentType,
        size: file.size,
        uploadedAt: new Date().toISOString(),
      }
    }
    throw err
  }
}

/**
 * Uploads citizen dispute photo evidence for Issue #253.
 * Storage path: complaint-disputes/{complaintId}/{filename}
 *
 * @param {File} file - Dispute evidence photo
 * @param {string} complaintId - Document ID in `issues`
 * @param {object} [customStorage] - Optional storage instance
 * @returns {Promise<{ downloadUrl: string, path: string, filename: string, contentType: string, size: number, uploadedAt: string }>}
 */
export async function uploadDisputePhoto(file, complaintId, customStorage = storage) {
  if (!complaintId) {
    throw new Error('A valid complaint ID is required for dispute photo upload.')
  }
  const validation = validateComplaintPhoto(file)
  if (!validation.valid) {
    throw new Error(validation.error)
  }
  const signatureValidation = await validateImageSignature(file, ['jpeg', 'png'])
  if (!signatureValidation.valid) {
    throw new Error(signatureValidation.error)
  }

  const cleanFilename = sanitizeFilename(file.name)
  const storagePath = `complaint-disputes/${complaintId}/${cleanFilename}`
  const contentType = file.type || 'image/jpeg'

  const isDevFixture =
    import.meta.env.VITE_MOCK_STORAGE === 'true' &&
    (import.meta.env.MODE !== 'test' || customStorage === storage || !customStorage)

  if (isDevFixture) {
    const downloadUrl = await readFileAsDataURL(file)
    return {
      downloadUrl,
      path: storagePath,
      filename: cleanFilename,
      contentType,
      size: file.size,
      uploadedAt: new Date().toISOString(),
    }
  }

  try {
    const storageRef = ref(customStorage, storagePath)
    await uploadBytes(storageRef, file, { contentType })
    const downloadUrl = await getDownloadURL(storageRef)
    return {
      downloadUrl,
      path: storagePath,
      filename: cleanFilename,
      contentType,
      size: file.size,
      uploadedAt: new Date().toISOString(),
    }
  } catch (err) {
    if (
      import.meta.env.DEV &&
      import.meta.env.MODE !== 'test' &&
      import.meta.env.VITE_USE_EMULATORS !== 'true'
    ) {
      const downloadUrl = await readFileAsDataURL(file)
      return {
        downloadUrl,
        path: storagePath,
        filename: cleanFilename,
        contentType,
        size: file.size,
        uploadedAt: new Date().toISOString(),
      }
    }
    throw err
  }
}

/**
 * Uploads citizen dispute audio recording for Issue #253.
 * Storage path: complaint-disputes/{complaintId}/{filename}
 */
export async function uploadDisputeAudio(
  audioBlob,
  complaintId,
  durationSeconds,
  customStorage = storage
) {
  if (!complaintId) {
    throw new Error('A valid complaint ID is required for dispute audio upload.')
  }

  const validation = validateComplaintAudio(audioBlob, durationSeconds)
  if (!validation.valid) {
    throw new Error(validation.error)
  }

  const mimeType = (audioBlob.type || '').toLowerCase().split(';')[0].trim()
  const extensions = {
    'audio/webm': 'webm',
    'audio/ogg': 'ogg',
    'audio/mp4': 'm4a',
    'audio/wav': 'wav',
    'audio/x-wav': 'wav',
    'audio/mpeg': 'mp3',
    'audio/aac': 'aac',
  }
  const extension = extensions[mimeType] || 'webm'
  const filename = sanitizeFilename(`dispute-voice-${Date.now()}.${extension}`)
  const storagePath = `complaint-disputes/${complaintId}/${filename}`

  const isDevFixture =
    import.meta.env.VITE_MOCK_STORAGE === 'true' &&
    (import.meta.env.MODE !== 'test' || customStorage === storage || !customStorage)

  if (isDevFixture) {
    const downloadUrl = await readFileAsDataURL(audioBlob)
    return {
      downloadUrl,
      path: storagePath,
      filename,
      durationSeconds,
      contentType: mimeType,
      uploadedAt: new Date().toISOString(),
    }
  }

  const storageRef = ref(customStorage, storagePath)
  await uploadBytes(storageRef, audioBlob, { contentType: mimeType })
  const downloadUrl = await getDownloadURL(storageRef)

  return {
    downloadUrl,
    path: storagePath,
    filename,
    durationSeconds,
    contentType: mimeType,
    uploadedAt: new Date().toISOString(),
  }
}

/**
 * Compresses an image file client-side via <canvas> before uploading to Firebase Cloud Storage.
 */
export function compressImageForWorker(file, { maxWidth = 1280, quality = 0.78 } = {}) {
  return compressImage(file, { maxWidth, quality, defaultFilename: 'proof.jpg' })
}

/**
 * Compresses and uploads a worker before/after proof photo to Firebase Cloud Storage.
 */
export async function uploadWorkerProofImage(file, ticketId, stage = 'after', customStorage = storage) {
  const validation = validateComplaintPhoto(file)
  if (!validation.valid) {
    throw new Error(validation.error)
  }

  const compressed = await compressImageForWorker(file)
  const timestamp = Date.now()
  const storagePath = `worker-proof/${ticketId}/${stage}-${timestamp}.jpg`
  const storageRef = ref(customStorage, storagePath)
  await uploadBytes(storageRef, compressed, { contentType: compressed.type || 'image/jpeg' })
  const downloadUrl = await getDownloadURL(storageRef)

  return {
    downloadUrl,
    path: storagePath,
    stage,
    size: compressed.size,
    contentType: compressed.type || 'image/jpeg',
    uploadedAt: new Date().toISOString(),
  }
}
