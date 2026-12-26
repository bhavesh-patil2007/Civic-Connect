import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Timestamp } from 'firebase/firestore'
import {
  getReportQueryCache,
  setReportQueryCache,
  clearReportQueryCache,
  REPORT_CACHE_TTL,
  createNormalizedQueryKey,
  computeHighWaterMark,
  mergeDeltaDocs,
  getQueryCacheEntry,
  setQueryCacheEntry,
  executeSwrDeltaQuery,
  broadcastQueryCacheInvalidation,
  subscribeQueryCacheInvalidation,
  getQueryCacheTelemetry,
  resetQueryCacheTelemetry,
  clearMemoryQueryCache,
} from './reportQueryCache'
import 'fake-indexeddb/auto'

const DB_NAME = 'civic-connect-report-query-cache'

describe('reportQueryCache', () => {
  beforeEach(async () => {
    clearMemoryQueryCache()
    resetQueryCacheTelemetry()
    await new Promise((resolve, reject) => {
      const request = indexedDB.deleteDatabase(DB_NAME)
      request.onsuccess = resolve
      request.onerror = () => reject(request.error)
      request.onblocked = resolve
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    clearMemoryQueryCache()
  })

  it('returns null when no cache exists', async () => {
    expect(await getReportQueryCache('user-1')).toBeNull()
  })

  it('stores and retrieves reports for the same user', async () => {
    const reports = [{ id: 'report-1', title: 'Broken road' }]

    await setReportQueryCache('user-1', reports)

    expect(await getReportQueryCache('user-1')).toEqual(reports)
  })

  it('keeps different users’ reports isolated', async () => {
    await setReportQueryCache('user-1', [{ id: 'private-1' }])
    await setReportQueryCache('user-2', [{ id: 'private-2' }])

    expect(await getReportQueryCache('user-1')).toEqual([{ id: 'private-1' }])
    expect(await getReportQueryCache('user-2')).toEqual([{ id: 'private-2' }])
  })

  it('returns null for expired cache entries', async () => {
    const now = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(now)

    await setReportQueryCache('user-1', [{ id: 'report-1' }])

    vi.spyOn(Date, 'now').mockReturnValue(now + REPORT_CACHE_TTL + 1)

    expect(await getReportQueryCache('user-1')).toBeNull()
  })

  it('preserves Firestore timestamps', async () => {
    const timestamp = new Timestamp(100, 500)
    await setReportQueryCache('user-1', [{ id: 'report-1', createdAt: timestamp }])

    const result = await getReportQueryCache('user-1')

    expect(result[0].createdAt).toBeInstanceOf(Timestamp)
    expect(result[0].createdAt.seconds).toBe(100)
    expect(result[0].createdAt.nanoseconds).toBe(500)
  })

  it('clears only the selected user cache', async () => {
    await setReportQueryCache('user-1', [{ id: 'report-1' }])
    await setReportQueryCache('user-2', [{ id: 'report-2' }])

    await clearReportQueryCache('user-1')

    expect(await getReportQueryCache('user-1')).toBeNull()
    expect(await getReportQueryCache('user-2')).toEqual([{ id: 'report-2' }])
  })

  it('ignores missing user IDs and invalid report values', async () => {
    await expect(getReportQueryCache(null)).resolves.toBeNull()
    await expect(setReportQueryCache(null, [{ id: 'report-1' }])).resolves.toBeUndefined()
    await expect(setReportQueryCache('user-1', null)).resolves.toBeUndefined()
    await expect(clearReportQueryCache(null)).resolves.toBeUndefined()
  })

  describe('SWR delta sync engine', () => {
    it('creates deterministic normalized query keys regardless of key order', () => {
      const k1 = createNormalizedQueryKey('public', { status: 'Open', ward: 'W1', empty: '' })
      const k2 = createNormalizedQueryKey('public', { ward: 'W1', status: 'Open', unused: undefined })
      expect(k1).toBe(k2)
    })

    it('computes high-water mark across Timestamp, Date, and epoch values', () => {
      const mark = computeHighWaterMark([
        { id: '1', updatedAt: 1000 },
        { id: '2', updatedAt: new Timestamp(5, 0) },
        { id: '3', updatedAt: new Date(3000) },
      ])
      expect(mark).toBe(5000)
    })

    it('merges delta updates deterministically and respects tombstones', () => {
      const existing = [
        { id: 'a', title: 'Old A', createdAt: 2000 },
        { id: 'b', title: 'Remove me', createdAt: 1500 },
      ]
      const delta = [
        { id: 'a', title: 'Updated A', updatedAt: 3000 },
        { id: 'b', _deleted: true },
        { id: 'c', title: 'New C', createdAt: 2500 },
      ]
      const merged = mergeDeltaDocs(existing, delta, { sortField: 'createdAt', direction: 'desc' })
      expect(merged.map((d) => d.id)).toEqual(['c', 'a'])
      expect(merged.find((d) => d.id === 'a').title).toBe('Updated A')
    })

    it('serves memory hit then IndexedDB hit after memory clear', async () => {
      const key = createNormalizedQueryKey('public', { limit: 10 })
      await setQueryCacheEntry(key, [{ id: '1', updatedAt: 100 }], { namespace: 'public' })

      const memHit = await getQueryCacheEntry(key)
      expect(memHit.source).toBe('memory')

      clearMemoryQueryCache()
      const idbHit = await getQueryCacheEntry(key)
      expect(idbHit.source).toBe('indexeddb')
      expect(idbHit.data).toEqual([{ id: '1', updatedAt: 100 }])

      const stats = getQueryCacheTelemetry()
      expect(stats.memoryHits).toBe(1)
      expect(stats.indexedDbHits).toBe(1)
    })

    it('revalidates stale entries via delta fetch and tracks telemetry', async () => {
      const key = createNormalizedQueryKey('public', { limit: 50 })
      const t0 = 1_700_000_000_000
      vi.spyOn(Date, 'now').mockReturnValue(t0)

      const fetchFull = vi.fn().mockResolvedValue([{ id: '1', title: 'Initial', updatedAt: 1000, createdAt: 1000 }])
      const fetchDelta = vi.fn().mockResolvedValue([{ id: '2', title: 'Delta', updatedAt: 2000, createdAt: 2000 }])
      const onData = vi.fn()

      await executeSwrDeltaQuery({ cacheKey: key, namespace: 'public', fetchFull, fetchDelta, onData })
      expect(fetchFull).toHaveBeenCalledTimes(1)
      expect(fetchDelta).not.toHaveBeenCalled()

      // Fresh hit — no refetch
      vi.spyOn(Date, 'now').mockReturnValue(t0 + 10_000)
      await executeSwrDeltaQuery({ cacheKey: key, namespace: 'public', fetchFull, fetchDelta, onData, staleTimeMs: 60_000 })
      expect(fetchFull).toHaveBeenCalledTimes(1)
      expect(fetchDelta).not.toHaveBeenCalled()

      // Stale hit — serves cached first then runs delta sync
      vi.spyOn(Date, 'now').mockReturnValue(t0 + 120_000)
      const result = await executeSwrDeltaQuery({
        cacheKey: key,
        namespace: 'public',
        fetchFull,
        fetchDelta,
        onData,
        staleTimeMs: 60_000,
      })

      expect(fetchDelta).toHaveBeenCalledWith(1000)
      expect(result.source).toBe('delta')
      expect(result.data.map((d) => d.id)).toEqual(['2', '1'])

      const stats = getQueryCacheTelemetry()
      expect(stats.staleRevalidations).toBe(1)
      expect(stats.deltaReads).toBe(1)
      expect(stats.fullReads).toBe(1)
    })

    it('evicts least-recently-used entries when maxEntries is exceeded', async () => {
      for (let i = 0; i < 5; i += 1) {
        await setQueryCacheEntry(`k-${i}`, [{ id: String(i) }], { maxEntries: 3 })
      }
      expect(getQueryCacheTelemetry().memorySize).toBe(3)
      expect(getQueryCacheTelemetry().evictions).toBeGreaterThanOrEqual(2)
    })

    it('broadcasts invalidation events to subscribers', () => {
      const received = vi.fn()
      const unsub = subscribeQueryCacheInvalidation(received, { namespace: 'public-transparency' })

      broadcastQueryCacheInvalidation({ namespace: 'public-transparency' })
      expect(received).toHaveBeenCalledTimes(1)

      unsub()
      broadcastQueryCacheInvalidation({ namespace: 'public-transparency' })
      expect(received).toHaveBeenCalledTimes(1)
    })
  })
})
