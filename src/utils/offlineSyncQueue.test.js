// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  QUEUE_CHANGE_EVENT,
  SYNC_STATES,
  calculateBackoffMs,
  enqueueOfflineSubmission,
  generateLocalReceiptId,
  getPendingSubmissionsForSync,
  getQueuedSubmissions,
  removeSyncedSubmission,
  subscribeOfflineQueueChanges,
  updateSubmissionState,
} from './offlineSyncQueue'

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
