import { createStore, entries, set, del } from 'idb-keyval'
import { compressImage } from './imageCompression'
import { generateDraftId } from './offlineReceipt'

const QUEUE_CHANGE_EVENT = 'civic-offline-queue-changed'
const IDB_DRAFT_STORE = createStore('civic-connect-idb-drafts', 'pending-drafts')

export const DRAFT_SCHEMA_VERSION = 1
export const DEFAULT_DRAFT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000

function dispatchQueueChange() {
  if (
    typeof window !== 'undefined' &&
    typeof window.dispatchEvent === 'function' &&
    typeof CustomEvent === 'function'
  ) {
    window.dispatchEvent(new CustomEvent(QUEUE_CHANGE_EVENT))
  }
}

function isQuotaError(err) {
  return (
    err?.name === 'QuotaExceededError' ||
    err?.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    err?.code === 22 ||
    err?.code === 1014
  )
}

function wrapIdbError(err, operation) {
  if (isQuotaError(err)) {
    return new Error(
      'Offline storage quota exceeded. Please delete old drafts or free up browser storage.',
      { cause: err }
    )
  }

  return new Error(`IndexedDB ${operation} failed: ${err?.message || 'Unknown error'}`, {
    cause: err,
  })
}

function isValidTimestamp(value) {
  return (
    typeof value === 'string' &&
    value.trim() !== '' &&
    Number.isFinite(Date.parse(value))
  )
}

function isValidDraft(record, userId = null) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return false

  return (
    record.schemaVersion === DRAFT_SCHEMA_VERSION &&
    record.recordType === 'draft' &&
    record.isDraft === true &&
    typeof record.localId === 'string' &&
    record.localId.length > 0 &&
    typeof record.userId === 'string' &&
    record.userId.length > 0 &&
    (!userId || record.userId === userId) &&
    isValidTimestamp(record.createdAt) &&
    isValidTimestamp(record.updatedAt)
  )
}

function isExpiredDraft(record, maxAgeMs, now = Date.now()) {
  const timestamp = Date.parse(record.updatedAt || record.createdAt)
  return !Number.isFinite(timestamp) || now - timestamp > maxAgeMs
}

/**
 * Compresses an image File/Blob client-side before storing in IndexedDB.
 */
export function compressImageForOffline(file, { maxWidth = 1280, quality = 0.78 } = {}) {
  return compressImage(file, { maxWidth, quality, defaultFilename: 'offline-evidence.jpg' })
}

export async function saveComplaintDraft(payload) {
  if (!payload?.userId || typeof payload.userId !== 'string') {
    throw new Error('A signed-in user is required to save a complaint draft.')
  }

  let allEntries
  try {
    allEntries = await entries(IDB_DRAFT_STORE)
  } catch (err) {
    throw wrapIdbError(err, 'read')
  }

  const matchingEntry = payload.localId
    ? allEntries.find(
        ([key, item]) =>
          key === payload.localId &&
          item?.localId === payload.localId
      )
    : null

  if (matchingEntry && matchingEntry[1]?.userId !== payload.userId) {
    throw new Error('This complaint draft belongs to another user.')
  }

  const existing = matchingEntry && isValidDraft(matchingEntry[1], payload.userId)
    ? matchingEntry[1]
    : null

  const now = new Date()
  const localId = existing?.localId || payload.localId || generateDraftId(now)

  const photo = payload.photoFile
    ? await compressImageForOffline(payload.photoFile)
    : (payload.photoBlob ?? existing?.photoBlob ?? null)

  const record = {
    ...existing,
    ...payload,
    localId,
    userId: payload.userId,
    schemaVersion: DRAFT_SCHEMA_VERSION,
    recordType: 'draft',
    isDraft: true,
    photoBlob: photo,
    photoFile: photo,
    photoName: photo?.name || payload.photoName || null,
    photoType: photo?.type || payload.photoType || null,
    voiceNote: payload.voiceNote
      ? { ...payload.voiceNote, blob: payload.voiceNote.blob || null }
      : (payload.voiceNote === null ? null : existing?.voiceNote || null),
    createdAt: existing?.createdAt || now.toISOString(),
    updatedAt: now.toISOString(),
  }

  try {
    await set(localId, record, IDB_DRAFT_STORE)
  } catch (err) {
    throw wrapIdbError(err, 'save')
  }

  dispatchQueueChange()
  return record
}

/**
 * Returns valid, unexpired drafts belonging to the requested user.
 * Invalid, unsupported, and expired draft records are discarded.
 */
export async function getSavedComplaintDrafts(
  userId = null,
  maxAgeMs = DEFAULT_DRAFT_RETENTION_MS
) {
  if (typeof maxAgeMs !== 'number' || !Number.isFinite(maxAgeMs) || maxAgeMs < 0) {
    throw new Error('maxAgeMs must be a non-negative finite number.')
  }

  const allEntries = await getOfflineDraftEntries()
  const drafts = []
  let removedCount = 0

  for (const [key, value] of allEntries) {
    if (!value || typeof value !== 'object') continue
    if (value.isDraft !== true && value.recordType !== 'draft') continue
    if (userId && value.userId && value.userId !== userId) continue

    if (!isValidDraft(value, userId) || isExpiredDraft(value, maxAgeMs)) {
      try {
        await del(key, IDB_DRAFT_STORE)
        removedCount += 1
      } catch (err) {
        throw wrapIdbError(err, 'delete')
      }
      continue
    }

    drafts.push(value)
  }

  if (removedCount > 0) dispatchQueueChange()

  return drafts.sort(
    (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)
  )
}

async function getOfflineDraftEntries() {
  try {
    return await entries(IDB_DRAFT_STORE)
  } catch (err) {
    throw wrapIdbError(err, 'read')
  }
}

export async function getOfflineDraftsWithIdb(userId = null) {
  const allEntries = await getOfflineDraftEntries()

  return allEntries
    .map(([, value]) => value)
    .filter((item) => item && typeof item === 'object' && (!userId || item.userId === userId))
    .sort((a, b) => new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime())
}

export async function removeOfflineDraftWithIdb(localId) {
  if (!localId) return

  try {
    await del(localId, IDB_DRAFT_STORE)
  } catch (err) {
    throw wrapIdbError(err, 'delete')
  }

  dispatchQueueChange()
}

/**
 * Prunes expired complaint drafts belonging to the specified user.
 */
export async function pruneStaleComplaintDrafts(userId, maxAgeMs) {
  if (!userId || typeof userId !== 'string') {
    throw new Error('A valid userId is required to prune stale complaint drafts.')
  }

  if (typeof maxAgeMs !== 'number' || !Number.isFinite(maxAgeMs) || maxAgeMs < 0) {
    throw new Error('maxAgeMs must be a non-negative finite number.')
  }

  const allEntries = await getOfflineDraftEntries()
  let removedCount = 0

  for (const [key, value] of allEntries) {
    if (!value || typeof value !== 'object' || value.userId !== userId) continue
    if (value.isDraft !== true && value.recordType !== 'draft') continue

    if (!isValidDraft(value, userId) || isExpiredDraft(value, maxAgeMs)) {
      try {
        await del(key, IDB_DRAFT_STORE)
        removedCount += 1
      } catch (err) {
        throw wrapIdbError(err, 'prune')
      }
    }
  }

  if (removedCount > 0) dispatchQueueChange()

  return { removedCount }
}
