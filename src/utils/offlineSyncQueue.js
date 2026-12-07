import { findWardForCoordinates } from './geo'
import { generateIdempotencyKey } from './offlineConcurrency'

const DB_NAME = 'civic-connect-offline-sync'
const DB_VERSION = 1
const STORE_NAME = 'queued-reports'

export const OFFLINE_SYNC_TAG = 'civic-connect-offline-complaints'
export const QUEUE_CHANGE_EVENT = 'civic-offline-queue-changed'

export const SYNC_STATES = Object.freeze({
  QUEUED: 'queued',
  SYNCING: 'syncing',
  FAILED: 'failed',
  CONFLICT: 'conflict',
})

const STALE_SYNC_TIMEOUT_MS = 120000

/**
 * Generates an immediate, verifiable local receipt ID (e.g. OFF-20261204-A7F3)
 * for optimistic ticket handoff while offline.
 */
export function generateLocalReceiptId(now = new Date()) {
  const yyyy = now.getFullYear()
  const mm = String(now.getMonth() + 1).padStart(2, '0')
  const dd = String(now.getDate()).padStart(2, '0')
  const rawToken =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 4).toUpperCase()
      : Math.random().toString(16).slice(2, 6).toUpperCase()
  return `OFF-${yyyy}${mm}${dd}-${rawToken}`
}

/**
 * Exponential backoff delay in milliseconds (capped at 5 minutes).
 */
export function calculateBackoffMs(retryCount = 0, baseMs = 2000, maxMs = 300000) {
  const safeRetries = Math.max(0, Number(retryCount) || 0)
  return Math.min(maxMs, baseMs * Math.pow(2, safeRetries))
}

function notifyQueueChanged() {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent(QUEUE_CHANGE_EVENT))
  }
}

export async function registerBackgroundSync(tag = OFFLINE_SYNC_TAG) {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return false
  try {
    const registration = await navigator.serviceWorker.ready
    if (registration && 'sync' in registration) {
      await registration.sync.register(tag)
      return true
    }
  } catch {
    // Background Sync API may be unsupported or blocked; online listener remains active
  }
  return false
}

function openSyncDatabase() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is not supported in this environment'))
      return
    }

    const request = indexedDB.open(DB_NAME, DB_VERSION)

    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: 'localId' })
        store.createIndex('userId', 'userId', { unique: false })
        store.createIndex('createdAt', 'createdAt', { unique: false })
        store.createIndex('syncState', 'syncState', { unique: false })
      }
    }

    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

function sortFifo(records = []) {
  return [...records].sort((a, b) => {
    const tA = new Date(a.createdAt || 0).getTime()
    const tB = new Date(b.createdAt || 0).getTime()
    return tA - tB
  })
}

/**
 * Enqueues an offline complaint draft along with its binary photo Blob and voice recording Blob.
 */
export async function enqueueOfflineSubmission(payload) {
  const db = await openSyncDatabase()

  const photoBlob = payload.photoFile || payload.photoBlob || null
  const photoName = photoBlob?.name || payload.photoName || null
  const photoType = photoBlob?.type || payload.photoType || null

  const audioBlob = payload.audioBlob || payload.audioFile || payload.voiceNote?.blob || null
  const audioDuration = payload.audioDuration ?? payload.voiceNote?.durationSeconds ?? null
  const audioMimeType =
    audioBlob?.type || payload.audioMimeType || payload.voiceNote?.contentType || null

  let wardId = payload.wardId || null
  let wardName = payload.wardName || null
  let zoneName = payload.zoneName || null
  let jurisdictionMeta = payload.jurisdictionMeta || null

  if (!wardId && payload.latitude != null && payload.longitude != null) {
    try {
      const ward = findWardForCoordinates({ lat: payload.latitude, lng: payload.longitude })
      if (ward) {
        wardId = ward.wardId
        wardName = ward.wardName
        zoneName = ward.zoneName
        jurisdictionMeta = ward
      }
    } catch {
      // Fallback silently
    }
  }

  const now = new Date()
  const localId =
    payload.localId ||
    (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `local-${Date.now()}-${Math.random().toString(16).slice(2)}`)

  const record = {
    ...payload,
    localId,
    localReceiptId: payload.localReceiptId || generateLocalReceiptId(now),
    photoBlob,
    photoFile: photoBlob,
    photoName,
    photoType,
    audioBlob,
    audioDuration,
    audioMimeType,
    wardId,
    ward: wardId,
    wardName,
    zoneName,
    jurisdictionMeta,
    syncState: SYNC_STATES.QUEUED,
    idempotencyKey:
      payload.idempotencyKey ||
      generateIdempotencyKey(localId, payload.operationType || 'create'),
    expectedVersion: payload.expectedVersion ?? 1,
    retryCount: 0,
    nextRetryAt: 0,
    lastError: null,
    createdAt: now.toISOString(),
  }

  const saved = await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite')
    tx.objectStore(STORE_NAME).put(record)

    tx.oncomplete = () => {
      db.close()
      resolve(record)
    }
    tx.onerror = () => {
      db.close()
      reject(tx.error)
    }
    tx.onabort = () => {
      db.close()
      reject(tx.error)
    }
  })

  notifyQueueChanged()
  registerBackgroundSync()
  return saved
}

/**
 * Retrieves all queued/syncing/failed submissions for a user in FIFO order.
 */
export async function getQueuedSubmissions(userId = null) {
  const db = await openSyncDatabase()

  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly')
    const request = tx.objectStore(STORE_NAME).getAll()

    request.onsuccess = () => {
      const all = Array.isArray(request.result) ? request.result : []
      const filtered = userId ? all.filter((item) => item.userId === userId) : all
      resolve(sortFifo(filtered))
      db.close()
    }
    request.onerror = () => {
      db.close()
      reject(request.error)
    }
  })
}

/**
 * Retrieves submissions eligible for immediate synchronization in FIFO order,
 * respecting exponential backoff timestamps for failed items.
 */
export async function getPendingSubmissionsForSync(userId, nowMs = Date.now()) {
  const all = await getQueuedSubmissions(userId)
  return all.filter((item) => {
    if (item.syncState === SYNC_STATES.QUEUED) return true
    if (item.syncState === SYNC_STATES.FAILED) {
      return !item.nextRetryAt || nowMs >= item.nextRetryAt
    }
    if (item.syncState === SYNC_STATES.SYNCING) {
      const attemptMs = item.syncAttemptAt ? new Date(item.syncAttemptAt).getTime() : 0
      return !attemptMs || nowMs - attemptMs > STALE_SYNC_TIMEOUT_MS
    }
    return false
  })
}

/**
 * Updates the syncState (`queued` | `syncing` | `failed`) and retry metadata of a record.
 */
export async function updateSubmissionState(localId, syncState, meta = {}) {
  if (!localId) return false
  const db = await openSyncDatabase()

  const updated = await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite')
    const store = tx.objectStore(STORE_NAME)
    const getReq = store.get(localId)

    getReq.onsuccess = () => {
      const record = getReq.result
      if (!record) {
        resolve(false)
        return
      }
      record.syncState = syncState
      if (syncState === SYNC_STATES.SYNCING) {
        record.syncAttemptAt = new Date().toISOString()
      }
      if (meta.retryCount !== undefined) record.retryCount = meta.retryCount
      if (meta.nextRetryAt !== undefined) record.nextRetryAt = meta.nextRetryAt
      if (meta.lastError !== undefined) record.lastError = meta.lastError
      store.put(record)
    }

    tx.oncomplete = () => {
      db.close()
      resolve(true)
    }
    tx.onerror = () => {
      db.close()
      reject(tx.error)
    }
  })

  if (updated) notifyQueueChanged()
  return updated
}

/**
 * Removes a successfully synchronized submission from IndexedDB.
 */
export async function removeSyncedSubmission(localId) {
  if (!localId) return
  const db = await openSyncDatabase()

  await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite')
    tx.objectStore(STORE_NAME).delete(localId)

    tx.oncomplete = () => {
      db.close()
      resolve()
    }
    tx.onerror = () => {
      db.close()
      reject(tx.error)
    }
  })

  notifyQueueChanged()
}

/**
 * Subscribes to IndexedDB outbox queue changes in the current tab.
 */
export function subscribeOfflineQueueChanges(listener) {
  if (typeof window === 'undefined' || typeof listener !== 'function') {
    return () => {}
  }
  window.addEventListener(QUEUE_CHANGE_EVENT, listener)
  return () => window.removeEventListener(QUEUE_CHANGE_EVENT, listener)
}
