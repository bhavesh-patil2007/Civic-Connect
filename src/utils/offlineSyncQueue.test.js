// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  SYNC_STATES,
  MAX_SYNC_RETRIES,
  calculateBackoffMs,
  checkOfflineStorageQuota,
  classifySyncFailure,
  enqueueOfflineSubmission,
  generateLocalReceiptId,
  getPendingSubmissionsForSync,
  getQueuedSubmissions,
  partitionStaleDeadLetters,
  removeSyncedSubmission,
  subscribeOfflineQueueChanges,
  updateSubmissionState,
} from './offlineSyncQueue'

import { migrateOfflineSubmissions } from './offlineMigration'

const legacy = vi.hoisted(() => ({
  drafts: vi.fn(), pending: vi.fn(), removeDraft: vi.fn(), removePending: vi.fn(),
}))
vi.mock('./idbOfflineDrafts', () => ({
  getOfflineDraftsWithIdb: legacy.drafts, removeOfflineDraftWithIdb: legacy.removeDraft,
  compressImageForOffline: file => file,
}))
vi.mock('./offlineQueue', () => ({
  getPendingComplaints: legacy.pending, removeOfflineComplaint: legacy.removePending,
}))

describe('offlineSyncQueue integration & retry logic (Issue #352)', () => {
  let mockStore

  beforeEach(() => {
    mockStore = new Map()

    const mockIDBStore = {
      put: vi.fn((record) => {
        mockStore.set(record.localId, structuredClone(record))
      }),
      get: vi.fn((localId) => {
        const record = mockStore.get(localId)
        const req = { result: record ? structuredClone(record) : undefined }
        queueMicrotask(() => req.onsuccess?.())
        return req
      }),
      getAll: vi.fn(() => {
        const req = {
          result: Array.from(mockStore.values()).map((r) => structuredClone(r)),
        }
        queueMicrotask(() => req.onsuccess?.())
        return req
      }),
      delete: vi.fn((localId) => {
        mockStore.delete(localId)
      }),
    }

    const mockDB = {
      transaction: vi.fn(() => {
        const tx = {
          objectStore: vi.fn(() => mockIDBStore),
          oncomplete: null,
          onerror: null,
          onabort: null,
        }
        setTimeout(() => tx.oncomplete?.(), 0)
        return tx
      }),
      close: vi.fn(),
      objectStoreNames: { contains: vi.fn(() => true) },
    }

    vi.stubGlobal('indexedDB', {
      open: vi.fn(() => {
        const req = { result: mockDB }
        queueMicrotask(() => req.onsuccess?.())
        return req
      }),
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('keeps the source on write failure and resumes migration without resetting retries or evidence', async () => {
    const item = {
      localId: 'old', userId: 'owner', localReceiptId: 'OFF-original',
      createdAt: '2026-01-01T00:00:00Z', photoBlob: new Uint8Array([3, 4]),
      audioBlob: new Uint8Array([5]), retryCount: 2, nextRetryAt: 50, syncState: 'failed',
      evidenceAttemptIds: ['first'],
    }
    legacy.drafts.mockResolvedValue([item, { ...item, userId: 'other', localId: 'other' }])
    legacy.pending.mockResolvedValue([])
    vi.spyOn(mockStore, 'set').mockImplementationOnce(() => { throw new Error('quota') })
    expect(await migrateOfflineSubmissions('owner')).toHaveLength(1)
    expect(legacy.removeDraft).not.toHaveBeenCalled()
    legacy.removeDraft.mockRejectedValueOnce(new Error('interrupted'))
    expect(await migrateOfflineSubmissions('owner')).toHaveLength(1)
    expect(await getQueuedSubmissions('owner')).toMatchObject([structuredClone(item)])
    await updateSubmissionState('old', SYNC_STATES.CONFLICT, { retryCount: 3 })
    legacy.drafts.mockResolvedValue([])
    legacy.pending.mockResolvedValue([{ ...item, syncStatus: 'pending' }])
    expect(await migrateOfflineSubmissions('owner')).toEqual([])
    expect(await getQueuedSubmissions()).toMatchObject([{ ...structuredClone(item), syncState: 'conflict', retryCount: 3 }])
    expect(legacy.removePending).toHaveBeenCalledWith('old')
    expect(legacy.removeDraft).not.toHaveBeenCalledWith('other')
  })

  it('leaves unfinished drafts editable without queuing or deleting them', async () => {
    legacy.drafts.mockResolvedValue([
      { localId: 'draft1', userId: 'a', recordType: 'draft' },
      { localId: 'draft2', userId: 'a', isDraft: true },
    ])
    legacy.pending.mockResolvedValue([])
    expect(await migrateOfflineSubmissions('a')).toEqual([])
    expect(await getQueuedSubmissions('a')).toEqual([])
    expect(legacy.removeDraft).not.toHaveBeenCalled()
  })

  it('rejects collisions across accounts and concurrent claims on an active upload', async () => {
    const item = { userId: 'a', localId: 'collision' }
    await enqueueOfflineSubmission(item)
    await expect(enqueueOfflineSubmission({ ...item, userId: 'b' })).rejects.toThrow('collision')
    expect(await updateSubmissionState(item.localId, 'syncing', { claim: true })).toBe(true)
    expect(await updateSubmissionState(item.localId, 'syncing', { claim: true })).toBe(false)
    expect(await getQueuedSubmissions('b')).toEqual([])
  })

  it('generates formatted local receipt IDs and exponential backoff delays', () => {
    const receipt = generateLocalReceiptId(new Date('2026-12-07T10:00:00Z'))
    expect(receipt).toMatch(/^OFF-20261207-[A-Z0-9]{4}$/)

    expect(calculateBackoffMs(0, 2000, 300000)).toBe(2000)
    expect(calculateBackoffMs(1, 2000, 300000)).toBe(4000)
    expect(calculateBackoffMs(2, 2000, 300000)).toBe(8000)
    expect(calculateBackoffMs(10, 2000, 300000)).toBe(300000)
  })

  it('enqueues complaints in FIFO order and notifies subscribers', async () => {
    const listener = vi.fn()
    const unsubscribe = subscribeOfflineQueueChanges(listener)

    const first = await enqueueOfflineSubmission({
      localId: 'local-1',
      userId: 'citizen-1',
      title: 'Broken streetlight',
    })
    await new Promise((r) => setTimeout(r, 5))
    const second = await enqueueOfflineSubmission({
      localId: 'local-2',
      userId: 'citizen-1',
      title: 'Water main leak',
    })

    expect(first.syncState).toBe(SYNC_STATES.QUEUED)
    expect(second.syncState).toBe(SYNC_STATES.QUEUED)
    expect(listener).toHaveBeenCalledTimes(2)

    const queued = await getQueuedSubmissions('citizen-1')
    expect(queued.map((q) => q.localId)).toEqual(['local-1', 'local-2'])
    unsubscribe()
  })

  it('respects nextRetryAt backoff window for failed items and recovers stale syncing items', async () => {
    await enqueueOfflineSubmission({
      localId: 'q-queued',
      userId: 'citizen-1',
      title: 'Queued item',
    })
    await enqueueOfflineSubmission({
      localId: 'q-failed-wait',
      userId: 'citizen-1',
      title: 'Waiting backoff',
    })
    await enqueueOfflineSubmission({
      localId: 'q-failed-ready',
      userId: 'citizen-1',
      title: 'Ready for retry',
    })
    await enqueueOfflineSubmission({
      localId: 'q-stale-sync',
      userId: 'citizen-1',
      title: 'Stale sync',
    })

    const now = Date.now()
    await updateSubmissionState('q-failed-wait', SYNC_STATES.FAILED, {
      retryCount: 1,
      nextRetryAt: now + 60_000,
      lastError: 'network-timeout',
    })
    await updateSubmissionState('q-failed-ready', SYNC_STATES.FAILED, {
      retryCount: 1,
      nextRetryAt: now - 1_000,
      lastError: 'unavailable',
    })

    // Force stale syncAttemptAt on q-stale-sync
    const stale = mockStore.get('q-stale-sync')
    stale.syncState = SYNC_STATES.SYNCING
    stale.syncAttemptAt = new Date(now - 180_000).toISOString()
    mockStore.set('q-stale-sync', stale)

    const eligible = await getPendingSubmissionsForSync('citizen-1', now)
    const eligibleIds = eligible.map((e) => e.localId)

    expect(eligibleIds).toContain('q-queued')
    expect(eligibleIds).toContain('q-failed-ready')
    expect(eligibleIds).toContain('q-stale-sync')
    expect(eligibleIds).not.toContain('q-failed-wait')
  })

  it('retains failed items with incremented retry metadata and removes them after successful retry', async () => {
    await enqueueOfflineSubmission({
      localId: 'retry-1',
      userId: 'citizen-1',
      title: 'Pothole on 5th Ave',
    })

    let attempt = 0
    const syncFn = vi.fn(async () => {
      attempt += 1
      if (attempt === 1) throw new Error('503 Service Unavailable')
      return { id: 'CMP-2026-0100' }
    })

    const t0 = 1_700_000_000_000
    // First drain attempt fails
    for (const item of await getPendingSubmissionsForSync('citizen-1', t0)) {
      await updateSubmissionState(item.localId, SYNC_STATES.SYNCING)
      try {
        await syncFn(item)
        await removeSyncedSubmission(item.localId)
      } catch (err) {
        const nextRetry = (item.retryCount || 0) + 1
        await updateSubmissionState(item.localId, SYNC_STATES.FAILED, {
          retryCount: nextRetry,
          nextRetryAt: t0 + calculateBackoffMs(nextRetry - 1),
          lastError: err.message,
        })
      }
    }

    const afterFail = await getQueuedSubmissions('citizen-1')
    expect(afterFail).toHaveLength(1)
    expect(afterFail[0].syncState).toBe(SYNC_STATES.FAILED)
    expect(afterFail[0].retryCount).toBe(1)
    expect(afterFail[0].lastError).toBe('503 Service Unavailable')

    // Before backoff expires, nothing is eligible
    expect(await getPendingSubmissionsForSync('citizen-1', t0 + 1000)).toHaveLength(0)

    // After backoff expires, retry succeeds and removes item from IndexedDB
    const t1 = t0 + 5000
    for (const item of await getPendingSubmissionsForSync('citizen-1', t1)) {
      await updateSubmissionState(item.localId, SYNC_STATES.SYNCING)
      await syncFn(item)
      await removeSyncedSubmission(item.localId)
    }

    expect(syncFn).toHaveBeenCalledTimes(2)
    expect(await getQueuedSubmissions('citizen-1')).toHaveLength(0)
  })
})

describe('offlineSyncQueue quota & dead-letter management (#637)', () => {
  it('rejects oversized attachment bundles before touching IndexedDB', async () => {
    await expect(
      checkOfflineStorageQuota(20 * 1024 * 1024, { maxAttachmentBytes: 15 * 1024 * 1024 })
    ).rejects.toMatchObject({ code: 'OFFLINE_ATTACHMENT_TOO_LARGE' })
  })

  it('rejects enqueue when remaining storage quota lacks safety headroom', async () => {
    await expect(
      checkOfflineStorageQuota(4 * 1024 * 1024, {
        minFreeBytes: 2 * 1024 * 1024,
        estimateFn: vi.fn().mockResolvedValue({ quota: 10 * 1024 * 1024, usage: 8 * 1024 * 1024 }),
      })
    ).rejects.toMatchObject({ code: 'OFFLINE_QUOTA_EXCEEDED', availableBytes: 2 * 1024 * 1024 })
  })

  it('allows enqueue when sufficient storage quota is available', async () => {
    const res = await checkOfflineStorageQuota(1024, {
      estimateFn: vi.fn().mockResolvedValue({ quota: 50 * 1024 * 1024, usage: 10 * 1024 * 1024 }),
    })
    expect(res.allowed).toBe(true)
    expect(res.availableBytes).toBe(40 * 1024 * 1024)
  })

  it('transitions failed items to DEAD_LETTER after MAX_SYNC_RETRIES', () => {
    expect(classifySyncFailure(1)).toBe(SYNC_STATES.FAILED)
    expect(classifySyncFailure(MAX_SYNC_RETRIES - 1)).toBe(SYNC_STATES.FAILED)
    expect(classifySyncFailure(MAX_SYNC_RETRIES)).toBe(SYNC_STATES.DEAD_LETTER)
    expect(classifySyncFailure(MAX_SYNC_RETRIES + 3)).toBe(SYNC_STATES.DEAD_LETTER)
  })

  it('evicts only expired DEAD_LETTER items and retains active/fresh records', () => {
    const nowMs = Date.UTC(2026, 11, 26, 12, 0, 0)
    const tenDaysAgo = new Date(nowMs - 10 * 24 * 60 * 60 * 1000).toISOString()
    const oneHourAgo = new Date(nowMs - 60 * 60 * 1000).toISOString()

    const { retained, evicted } = partitionStaleDeadLetters(
      [
        { localId: 'old-dead', syncState: SYNC_STATES.DEAD_LETTER, updatedAt: tenDaysAgo },
        { localId: 'fresh-dead', syncState: SYNC_STATES.DEAD_LETTER, updatedAt: oneHourAgo },
        { localId: 'old-queued', syncState: SYNC_STATES.QUEUED, updatedAt: tenDaysAgo },
      ],
      { nowMs }
    )
    expect(evicted.map((r) => r.localId)).toEqual(['old-dead'])
    expect(retained.map((r) => r.localId)).toEqual(['fresh-dead', 'old-queued'])
  })
})
