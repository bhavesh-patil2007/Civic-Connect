import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  validateComplaintPhoto,
  validateComplaintAttachmentMetadata,
  validateProfilePhoto,
  sanitizeFilename,
  uploadComplaintPhoto,
  uploadProfilePhoto,
  deleteStorageFile,
  deleteComplaintEvidence,
  listComplaintAttemptEvidence,
  MAX_PHOTO_SIZE_BYTES,
  MAX_PROFILE_PHOTO_SIZE_BYTES,
} from './storage'

vi.mock('./config', () => ({
  default: {
    apiKey: 'mock-api-key',
    authDomain: 'civicconnect-dev.firebaseapp.com',
    projectId: 'civicconnect-dev',
    storageBucket: 'civicconnect-dev.firebasestorage.app',
    messagingSenderId: '12345',
    appId: '1:12345:web:mock',
  },
}))
vi.mock('firebase/app', () => ({
  initializeApp: vi.fn(() => ({ name: '[DEFAULT]' })),
}))
vi.mock('firebase/auth', () => ({
  getAuth: vi.fn(() => ({ currentUser: null })),
  connectAuthEmulator: vi.fn(),
}))
vi.mock('firebase/firestore', () => ({
  getFirestore: vi.fn(() => ({})),
  connectFirestoreEmulator: vi.fn(),
}))
vi.mock('firebase/storage', () => ({
  getStorage: vi.fn(() => ({})),
  connectStorageEmulator: vi.fn(),
  ref: vi.fn((_storage, path) => ({ _path: path })),
  uploadBytes: vi.fn(() => Promise.resolve({})),
  getBytes: vi.fn(async () => new TextEncoder().encode('image-content')),
  uploadBytesResumable: vi.fn(() => {
    const snapshot = { bytesTransferred: 12, totalBytes: 12 }
    return {
      snapshot,
      on: vi.fn((_event, onProgress, _onError, onComplete) => {
        onProgress?.(snapshot)
        onComplete?.()
      }),
    }
  }),
  getDownloadURL: vi.fn(() => Promise.resolve('https://storage.googleapis.com/test-bucket/photo.jpg')),
  deleteObject: vi.fn(() => Promise.resolve()),
  listAll: vi.fn(() => Promise.resolve({ items: [] })),
}))
vi.mock('./services', () => ({
  auth: { currentUser: null },
  db: {},
  storage: {},
}))

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])
const WEBP_BYTES = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50])

describe('Firebase Storage Helper', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal('crypto', {
      subtle: {
        digest: vi.fn(async () => new Uint8Array(32).buffer),
      },
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('names a complaint photo for its upload attempt without changing folder depth', async () => {
    const file = new File([PNG_BYTES], 'front page.png', { type: 'image/png' })
    const result = await uploadComplaintPhoto(file, 'local-1', {}, 'abc-123')
    expect(result.path).toBe('complaint-photos/local-1/attempt-abc-123-front_page.png')
  })

  it('lists only files belonging to the specified attempt', async () => {
    const { listAll } = await import('firebase/storage')
    listAll.mockResolvedValue({ items: [
      { name: 'attempt-abc-123-owned.png' }, { name: 'attempt-other-shared.png' },
    ] })
    expect(await listComplaintAttemptEvidence('local-1', 'abc-123', {})).toEqual([
      'complaint-photos/local-1/attempt-abc-123-owned.png',
      'complaint-audio/local-1/attempt-abc-123-owned.png',
    ])
  })

  describe('validateComplaintPhoto', () => {
    it('returns invalid if no file is provided', () => {
      const result = validateComplaintPhoto(null)
      expect(result.valid).toBe(false)
      expect(result.error).toBe('Please select a photo file.')
    })

    it('returns invalid if selected file is empty (0 bytes)', () => {
      const emptyFile = new File([], 'empty.jpg', { type: 'image/jpeg' })
      const result = validateComplaintPhoto(emptyFile)
      expect(result.valid).toBe(false)
      expect(result.error).toContain('file is empty')
    })

    it('accepts valid JPEG image under 5MB', () => {
      const file = new File(['fake-image-bytes'], 'pothole.jpg', { type: 'image/jpeg' })
      const result = validateComplaintPhoto(file)
      expect(result.valid).toBe(true)
      expect(result.error).toBeUndefined()
    })

    it('accepts valid PNG image under 5MB', () => {
      const file = new File(['fake-image-bytes'], 'leak.png', { type: 'image/png' })
      const result = validateComplaintPhoto(file)
      expect(result.valid).toBe(true)
      expect(result.error).toBeUndefined()
    })

    it('accepts image by extension when browser omits MIME type', () => {
      const file = new File(['fake-image-bytes'], 'camera_shot.JPG', { type: '' })
      const result = validateComplaintPhoto(file)
      expect(result.valid).toBe(true)
      expect(result.error).toBeUndefined()
    })

    it('rejects files larger than 5MB', () => {
      const largeBytes = new Uint8Array(MAX_PHOTO_SIZE_BYTES + 1)
      const file = new File([largeBytes], 'huge.jpg', { type: 'image/jpeg' })
      const result = validateComplaintPhoto(file)
      expect(result.valid).toBe(false)
      expect(result.error).toContain('exceeds 5MB limit')
    })

    it('rejects unsupported file formats like pdf, gif, or text', () => {
      const pdfFile = new File(['%PDF-1.4'], 'doc.pdf', { type: 'application/pdf' })
      expect(validateComplaintPhoto(pdfFile).valid).toBe(false)
      expect(validateComplaintPhoto(pdfFile).error).toContain('Only JPG and PNG images are supported')

      const gifFile = new File(['GIF89a'], 'anim.gif', { type: 'image/gif' })
      expect(validateComplaintPhoto(gifFile).valid).toBe(false)

      const txtFile = new File(['hello'], 'note.txt', { type: 'text/plain' })
      expect(validateComplaintPhoto(txtFile).valid).toBe(false)
    })
  })

  describe('validateComplaintAttachmentMetadata', () => {
    it('accepts valid JPEG metadata', () => {
      const file = new File(['image'], 'photo.jpg', { type: 'image/jpeg' })

      const result = validateComplaintAttachmentMetadata(file)

      expect(result.valid).toBe(true)
      expect(result.metadata).toEqual({
        filename: 'photo.jpg',
        extension: 'jpg',
        mimeType: 'image/jpeg',
        size: 5,
      })
    })

    it('accepts PNG files with missing MIME metadata', () => {
      const file = new File(['image'], 'photo.png', { type: '' })

      const result = validateComplaintAttachmentMetadata(file)

      expect(result.valid).toBe(true)
      expect(result.metadata.mimeType).toBe('image/png')
    })

    it('rejects MIME and extension mismatches', () => {
      const file = new File(['image'], 'photo.pdf', { type: 'image/jpeg' })

      const result = validateComplaintAttachmentMetadata(file)

      expect(result.valid).toBe(false)
      expect(result.code).toBe('UNSUPPORTED_EXTENSION')
    })

    it('rejects mismatched image MIME and extension', () => {
      const file = new File(['image'], 'photo.png', { type: 'image/jpeg' })

      const result = validateComplaintAttachmentMetadata(file)

      expect(result.valid).toBe(false)
      expect(result.code).toBe('MIME_EXTENSION_MISMATCH')
    })

    it('rejects empty files', () => {
      const file = new File([], 'photo.jpg', { type: 'image/jpeg' })

      expect(validateComplaintAttachmentMetadata(file).code).toBe('EMPTY_FILE')
    })

    it('rejects files exceeding the size limit', () => {
      const file = new File(
        [new Uint8Array(MAX_PHOTO_SIZE_BYTES + 1)],
        'photo.jpg',
        { type: 'image/jpeg' }
      )

      expect(validateComplaintAttachmentMetadata(file).code).toBe('FILE_TOO_LARGE')
    })

    it('accepts files exactly at the size limit', () => {
      const file = new File(
        [new Uint8Array(MAX_PHOTO_SIZE_BYTES)],
        'photo.jpg',
        { type: 'image/jpeg' }
      )

      expect(validateComplaintAttachmentMetadata(file).valid).toBe(true)
    })

    it('does not mutate the original file metadata', () => {
      const file = new File(['image'], 'my photo.jpg', { type: 'image/jpeg' })
      const originalName = file.name
      const originalType = file.type

      validateComplaintAttachmentMetadata(file)

      expect(file.name).toBe(originalName)
      expect(file.type).toBe(originalType)
    })
  })
  describe('sanitizeFilename', () => {
    it('strips directory paths from filename', () => {
      expect(sanitizeFilename('../../../secret.jpg')).toBe('secret.jpg')
      expect(sanitizeFilename('/etc/passwd.png')).toBe('passwd.png')
    })

    it('replaces dangerous and special characters with underscores', () => {
      expect(sanitizeFilename('my photo (1) [final]!.jpg')).toBe('my_photo__1___final__.jpg')
    })

    it('falls back to default if name evaluates to empty', () => {
      expect(sanitizeFilename('')).toBe('photo.jpg')
      expect(sanitizeFilename('///')).toBe('photo.jpg')
    })
  })

  describe('uploadComplaintPhoto', () => {
    it('throws error if complaintId is missing', async () => {
      const file = new File(['test'], 'img.jpg', { type: 'image/jpeg' })
      await expect(uploadComplaintPhoto(file, '')).rejects.toThrow(
        'A valid complaint ID is required for photo upload.'
      )
    })

    it('throws error if file validation fails', async () => {
      const pdfFile = new File(['pdf'], 'doc.pdf', { type: 'application/pdf' })
      await expect(uploadComplaintPhoto(pdfFile, 'CMP-2026-0001')).rejects.toThrow(
        'Invalid file format'
      )
    })

    it('uploads to path complaint-photos/{complaintId}/{filename} and returns download URL', async () => {
      const { ref, uploadBytesResumable, getBytes, getDownloadURL } = await import('firebase/storage')
      const fakeStorage = {}
      const file = new File([JPEG_BYTES], 'evidence.jpg', { type: 'image/jpeg' })
      const onProgress = vi.fn()

      const result = await uploadComplaintPhoto(file, 'CMP-2026-0001', fakeStorage, onProgress)

      expect(ref).toHaveBeenCalledWith(
        fakeStorage,
        'complaint-photos/CMP-2026-0001/evidence.jpg'
      )
      expect(uploadBytesResumable).toHaveBeenCalledWith(
        expect.anything(),
        file,
        {
          contentType: 'image/jpeg',
          customMetadata: expect.objectContaining({
            complaintId: 'CMP-2026-0001',
            contentHash: expect.any(String),
            uploadedAt: expect.any(String),
          }),
        }
      )
      expect(getBytes).toHaveBeenCalled()
      expect(onProgress).toHaveBeenCalledWith(100)
      expect(result.sha256).toMatch(/^[a-f0-9]{64}$/)
      expect(getDownloadURL).toHaveBeenCalled()
      expect(result.downloadUrl).toBe('https://storage.googleapis.com/test-bucket/photo.jpg')
      expect(result.path).toBe('complaint-photos/CMP-2026-0001/evidence.jpg')
    })

    it('supports local dev fixture mode when VITE_MOCK_STORAGE is true', async () => {
      const origEnv = import.meta.env.VITE_MOCK_STORAGE
      try {
        import.meta.env.VITE_MOCK_STORAGE = 'true'
        const file = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], 'preview.png', { type: 'image/png' })
        const result = await uploadComplaintPhoto(file, 'CMP-2026-MOCK')
        expect(result.downloadUrl).toBeDefined()
        expect(result.path).toBe('complaint-photos/CMP-2026-MOCK/preview.png')
        expect(result.filename).toBe('preview.png')
      } finally {
        import.meta.env.VITE_MOCK_STORAGE = origEnv
      }
    })
  })

  describe('deleteStorageFile and deleteComplaintEvidence', () => {
    it('deletes storage object using reference path', async () => {
      const { ref, deleteObject } = await import('firebase/storage')
      const fakeStorage = {}

      const success = await deleteStorageFile('complaint-photos/issue-123/evidence.jpg', fakeStorage)
      expect(success).toBe(true)
      expect(ref).toHaveBeenCalledWith(fakeStorage, 'complaint-photos/issue-123/evidence.jpg')
      expect(deleteObject).toHaveBeenCalled()
    })

    it('returns false gracefully when path is empty or falsy', async () => {
      expect(await deleteStorageFile('')).toBe(false)
      expect(await deleteStorageFile(null)).toBe(false)
      expect(await deleteStorageFile(undefined)).toBe(false)
    })

    it('catches deleteObject rejection gracefully without throwing', async () => {
      const { deleteObject } = await import('firebase/storage')
      deleteObject.mockRejectedValueOnce(new Error('Storage object not found'))

      const success = await deleteStorageFile('complaint-photos/issue-123/missing.jpg', {})
      expect(success).toBe(false)
    })

    it('cleans up multiple uploaded evidence files concurrently', async () => {
      const { ref, deleteObject } = await import('firebase/storage')
      const fakeStorage = {}

      const results = await deleteComplaintEvidence(
        [
          'complaint-photos/issue-123/photo.jpg',
          { path: 'complaint-audio/issue-123/audio.webm' },
        ],
        fakeStorage
      )

      expect(results).toHaveLength(2)
      expect(ref).toHaveBeenCalledWith(fakeStorage, 'complaint-photos/issue-123/photo.jpg')
      expect(ref).toHaveBeenCalledWith(fakeStorage, 'complaint-audio/issue-123/audio.webm')
      expect(deleteObject).toHaveBeenCalledTimes(2)
    })

    it('handles empty or non-array inputs to deleteComplaintEvidence safely', async () => {
      expect(await deleteComplaintEvidence([])).toEqual([])
      expect(await deleteComplaintEvidence(null)).toEqual([])
      expect(await deleteComplaintEvidence(undefined)).toEqual([])
    })
  })

  describe('validateProfilePhoto & uploadProfilePhoto', () => {
    it('accepts valid PNG, JPEG, and WebP images within 2MB', () => {
      const png = new File(['png-bytes'], 'avatar.png', { type: 'image/png' })
      const jpg = new File(['jpg-bytes'], 'avatar.jpg', { type: 'image/jpeg' })
      const webp = new File(['webp-bytes'], 'avatar.webp', { type: 'image/webp' })

      expect(validateProfilePhoto(png)).toEqual({ valid: true })
      expect(validateProfilePhoto(jpg)).toEqual({ valid: true })
      expect(validateProfilePhoto(webp)).toEqual({ valid: true })
    })

    it('rejects empty files, unsupported types, and files exceeding 2MB', () => {
      const empty = new File([], 'empty.png', { type: 'image/png' })
      expect(validateProfilePhoto(empty).valid).toBe(false)

      const gif = new File(['GIF89a'], 'anim.gif', { type: 'image/gif' })
      expect(validateProfilePhoto(gif)).toEqual({
        valid: false,
        error: 'Invalid file format. Only PNG, JPEG, and WebP images are supported.',
      })

      const oversized = new File(
        [new Uint8Array(MAX_PROFILE_PHOTO_SIZE_BYTES + 1)],
        'large.webp',
        { type: 'image/webp' }
      )
      expect(validateProfilePhoto(oversized)).toEqual({
        valid: false,
        error: 'File size exceeds 2MB limit. Please select a smaller photo.',
      })
    })

    it('uploads valid profile photo to profile-photos/{userId}/ path', async () => {
      const { ref, uploadBytes, getDownloadURL } = await import('firebase/storage')
      const fakeStorage = {}
      const file = new File([WEBP_BYTES], 'my avatar.webp', { type: 'image/webp' })

      const result = await uploadProfilePhoto(file, 'user-123', fakeStorage)

      expect(ref).toHaveBeenCalledWith(
        fakeStorage,
        expect.stringMatching(/^profile-photos\/user-123\/\d+-my_avatar\.webp$/)
      )
      expect(uploadBytes).toHaveBeenCalledWith(
        expect.anything(),
        file,
        { contentType: 'image/webp' }
      )
      expect(getDownloadURL).toHaveBeenCalled()
      expect(result.downloadUrl).toBe('https://storage.googleapis.com/test-bucket/photo.jpg')
    })

    it('throws error when userId is missing or file is invalid', async () => {
      const file = new File(['png'], 'avatar.png', { type: 'image/png' })
      await expect(uploadProfilePhoto(file, '')).rejects.toThrow(
        'A valid user ID is required for profile photo upload.'
      )

      const invalid = new File(['svg'], 'bad.svg', { type: 'image/svg+xml' })
      await expect(uploadProfilePhoto(invalid, 'user-123')).rejects.toThrow(
        'Invalid file format'
      )
    })
  })
})
