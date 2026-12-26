import { Timestamp } from 'firebase/firestore'

const DB_NAME = 'civic-connect-report-query-cache'
const DB_VERSION = 1
const STORE_NAME = 'report-queries'
const BROADCAST_CHANNEL_NAME = 'civic-connect-query-cache'
const STORAGE_INVALIDATION_KEY = 'civic-connect-query-cache-invalidation'

export const REPORT_CACHE_TTL = 10 * 60 * 1000
export const DEFAULT_STALE_TIME_MS = 60 * 1000
export const DEFAULT_MAX_AGE_MS = REPORT_CACHE_TTL
export const DEFAULT_MAX_CACHE_ENTRIES = 30
export const REPORT_CACHE_INVALIDATED_EVENT = 'civic-report-cache-invalidated'
export const QUERY_CACHE_INVALIDATED_EVENT = 'civic-query-cache-invalidated'

const memoryCache = new Map()
let telemetry = createEmptyTelemetry()
let sharedBroadcastChannel = null

function createEmptyTelemetry() {
  return {
    memoryHits: 0,
    indexedDbHits: 0,
    misses: 0,
    staleRevalidations: 0,
    deltaReads: 0,
    fullReads: 0,
    invalidations: 0,
    evictions: 0,
    broadcasts: 0,
  }
}

export function getQueryCacheTelemetry() {
  return {
    ...telemetry,
    memorySize: memoryCache.size,
  }
}

export function resetQueryCacheTelemetry() {
  telemetry = createEmptyTelemetry()
}

export function clearMemoryQueryCache() {
  memoryCache.clear()
}

function getBroadcastChannel() {
  if (typeof BroadcastChannel === 'undefined') return null
  if (!sharedBroadcastChannel) {
    try {
      sharedBroadcastChannel = new BroadcastChannel(BROADCAST_CHANNEL_NAME)
    } catch {
      return null
    }
  }
  return sharedBroadcastChannel
}

function isTimestampLike(value) {
  if (!value || typeof value !== 'object') return false
  if (typeof Timestamp === 'function' && value instanceof Timestamp) return true
  return (
    typeof value.seconds === 'number' &&
    typeof value.nanoseconds === 'number' &&
    typeof value.toMillis === 'function'
  )
}

function toEpochMillis(value) {
  if (value === null || value === undefined) return null
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (value instanceof Date) {
    const ms = value.getTime()
    return Number.isFinite(ms) ? ms : null
  }
  if (isTimestampLike(value)) {
    const ms = value.toMillis()
    return Number.isFinite(ms) ? ms : null
  }
  if (typeof value === 'string') {
    const ms = Date.parse(value)
    return Number.isFinite(ms) ? ms : null
  }
  if (typeof value === 'object' && typeof value.seconds === 'number') {
    return value.seconds * 1000 + Math.floor((value.nanoseconds || 0) / 1e6)
  }
  return null
}

function serialize(value) {
  if (isTimestampLike(value)) {
    return {
      __cacheType: 'timestamp',
      seconds: value.seconds,
      nanoseconds: value.nanoseconds,
    }
  }

  if (Array.isArray(value)) {
    return value.map(serialize)
  }

  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, serialize(item)])
    )
  }

  return value
}

function deserialize(value) {
  if (Array.isArray(value)) {
    return value.map(deserialize)
  }

  if (value && typeof value === 'object') {
    if (value.__cacheType === 'timestamp') {
      if (typeof Timestamp === 'function') {
        return new Timestamp(value.seconds, value.nanoseconds)
      }
      return {
        seconds: value.seconds,
        nanoseconds: value.nanoseconds,
        toMillis: () => value.seconds * 1000 + Math.floor(value.nanoseconds / 1e6),
      }
    }

    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, deserialize(item)])
    )
  }

  return value
}

function stableSortValue(value) {
  if (Array.isArray(value)) {
    return value.map(stableSortValue)
  }
  if (value && typeof value === 'object') {
    if (isTimestampLike(value)) {
      return toEpochMillis(value)
    }
    const sorted = {}
    for (const key of Object.keys(value).sort()) {
      const entry = value[key]
      if (entry === undefined || entry === null || entry === '') continue
      sorted[key] = stableSortValue(entry)
    }
    return sorted
  }
  return value
}

export function createNormalizedQueryKey(namespace, filters = {}, cursor = null) {
  const safeNamespace = String(namespace || 'default').trim() || 'default'
  const normalizedFilters = stableSortValue(filters && typeof filters === 'object' ? filters : {})
  const normalizedCursor = cursor ? stableSortValue(cursor) : null
  return `${safeNamespace}:v2:${JSON.stringify({ f: normalizedFilters, c: normalizedCursor })}`
}

export function computeHighWaterMark(docs = [], field = 'updatedAt') {
  if (!Array.isArray(docs) || docs.length === 0) return null
  let maxMs = null
  for (const doc of docs) {
    if (!doc || typeof doc !== 'object') continue
    const candidate = toEpochMillis(doc[field] ?? doc.createdAt)
    if (candidate !== null && (maxMs === null || candidate > maxMs)) {
      maxMs = candidate
    }
  }
  return maxMs
}

export function mergeDeltaDocs(existingDocs = [], deltaDocs = [], options = {}) {
  const { idField = 'id', sortField = 'createdAt', direction = 'desc', maxItems = null } = options
  const byId = new Map()

  for (const doc of Array.isArray(existingDocs) ? existingDocs : []) {
    if (!doc || typeof doc !== 'object') continue
    const id = doc[idField]
    if (id !== undefined && id !== null) {
      byId.set(String(id), doc)
    }
  }

  for (const doc of Array.isArray(deltaDocs) ? deltaDocs : []) {
    if (!doc || typeof doc !== 'object') continue
    const id = doc[idField]
    if (id === undefined || id === null) continue
    const key = String(id)
    if (doc._deleted === true || doc.deleted === true) {
      byId.delete(key)
      continue
    }
    const prev = byId.get(key)
    byId.set(key, prev ? { ...prev, ...doc } : doc)
  }

  const merged = Array.from(byId.values())

  if (sortField) {
    const dir = direction === 'asc' ? 1 : -1
    merged.sort((a, b) => {
      const aMs = toEpochMillis(a?.[sortField]) ?? 0
      const bMs = toEpochMillis(b?.[sortField]) ?? 0
      if (aMs !== bMs) return (aMs - bMs) * dir
      return String(a?.[idField] || '').localeCompare(String(b?.[idField] || ''))
    })
  }

  if (typeof maxItems === 'number' && maxItems > 0 && merged.length > maxItems) {
    return merged.slice(0, maxItems)
  }

  return merged
}

function openDatabase() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is unavailable'))
      return
    }

    const request = indexedDB.open(DB_NAME, DB_VERSION)

    request.onupgradeneeded = () => {
      const db = request.result

      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'cacheKey' })
      }
    }

    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

function createCacheKey(userId) {
  return `${userId}:my-reports:v1`
}

function touchMemoryEntry(cacheKey, entry, maxEntries = DEFAULT_MAX_CACHE_ENTRIES) {
  if (memoryCache.has(cacheKey)) {
    memoryCache.delete(cacheKey)
  }
  const now = Date.now()
  const updated = { ...entry, lastAccessedAt: now }
  memoryCache.set(cacheKey, updated)

  while (memoryCache.size > maxEntries) {
    const oldestKey = memoryCache.keys().next().value
    if (oldestKey === undefined) break
    memoryCache.delete(oldestKey)
    telemetry.evictions += 1
  }
  return updated
}

async function evictIndexedDbOverflow(db, maxEntries = DEFAULT_MAX_CACHE_ENTRIES) {
  await new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, 'readwrite')
    const store = transaction.objectStore(STORE_NAME)
    const request = store.getAll()

    request.onsuccess = () => {
      const records = Array.isArray(request.result) ? request.result : []
      if (records.length <= maxEntries) return

      records.sort((a, b) => (a.lastAccessedAt || a.cachedAt || 0) - (b.lastAccessedAt || b.cachedAt || 0))
      const excess = records.length - maxEntries
      for (let i = 0; i < excess; i += 1) {
        store.delete(records[i].cacheKey)
        memoryCache.delete(records[i].cacheKey)
        telemetry.evictions += 1
      }
    }

    transaction.oncomplete = resolve
    transaction.onerror = () => reject(transaction.error)
    transaction.onabort = () => reject(transaction.error)
  })
}

export async function getQueryCacheEntry(cacheKey, options = {}) {
  if (!cacheKey) return null
  const { maxAgeMs = DEFAULT_MAX_AGE_MS, staleTimeMs = DEFAULT_STALE_TIME_MS } = options
  const now = Date.now()

  const memEntry = memoryCache.get(cacheKey)
  if (memEntry) {
    const ageMs = now - memEntry.cachedAt
    if (ageMs < maxAgeMs) {
      touchMemoryEntry(cacheKey, memEntry)
      telemetry.memoryHits += 1
      return {
        ...memEntry,
        data: deserialize(memEntry.data),
        source: 'memory',
        isStale: ageMs >= staleTimeMs,
      }
    }
    memoryCache.delete(cacheKey)
  }

  let db
  try {
    db = await openDatabase()
    const record = await new Promise((resolve, reject) => {
      const transaction = db.transaction(STORE_NAME, 'readonly')
      const request = transaction.objectStore(STORE_NAME).get(cacheKey)
      request.onsuccess = () => resolve(request.result || null)
      request.onerror = () => reject(request.error)
    })

    if (!record) {
      telemetry.misses += 1
      return null
    }

    const ageMs = now - record.cachedAt
    if (ageMs >= maxAgeMs) {
      telemetry.misses += 1
      return null
    }

    const hydrated = {
      cacheKey: record.cacheKey,
      namespace: record.namespace || null,
      data: record.data,
      meta: record.meta || {},
      watermarkMs: record.watermarkMs ?? null,
      cachedAt: record.cachedAt,
      lastAccessedAt: now,
    }
    touchMemoryEntry(cacheKey, hydrated)
    telemetry.indexedDbHits += 1
    return {
      ...hydrated,
      data: deserialize(hydrated.data),
      source: 'indexeddb',
      isStale: ageMs >= staleTimeMs,
    }
  } catch {
    telemetry.misses += 1
    return null
  } finally {
    if (db) db.close()
  }
}

export async function setQueryCacheEntry(cacheKey, data, options = {}) {
  if (!cacheKey) return null
  const {
    namespace = null,
    meta = {},
    watermarkMs = Array.isArray(data) ? computeHighWaterMark(data) : null,
    maxEntries = DEFAULT_MAX_CACHE_ENTRIES,
  } = options

  const now = Date.now()
  const serializedRecord = {
    cacheKey,
    namespace,
    data: serialize(data),
    meta: serialize(meta),
    watermarkMs,
    cachedAt: now,
    lastAccessedAt: now,
  }

  touchMemoryEntry(cacheKey, serializedRecord, maxEntries)

  let db
  try {
    db = await openDatabase()
    await new Promise((resolve, reject) => {
      const transaction = db.transaction(STORE_NAME, 'readwrite')
      transaction.objectStore(STORE_NAME).put(serializedRecord)
      transaction.oncomplete = resolve
      transaction.onerror = () => reject(transaction.error)
      transaction.onabort = () => reject(transaction.error)
    })
    await evictIndexedDbOverflow(db, maxEntries)
  } catch {
    // Gracefully fall back to in-memory cache when IndexedDB is unavailable
  } finally {
    if (db) db.close()
  }

  return {
    cacheKey,
    namespace,
    data,
    meta,
    watermarkMs,
    cachedAt: now,
    lastAccessedAt: now,
  }
}

export async function deleteQueryCacheEntry(cacheKey) {
  if (!cacheKey) return
  memoryCache.delete(cacheKey)

  let db
  try {
    db = await openDatabase()
    await new Promise((resolve, reject) => {
      const transaction = db.transaction(STORE_NAME, 'readwrite')
      transaction.objectStore(STORE_NAME).delete(cacheKey)
      transaction.oncomplete = resolve
      transaction.onerror = () => reject(transaction.error)
      transaction.onabort = () => reject(transaction.error)
    })
  } catch {
    // Ignore storage unavailability
  } finally {
    if (db) db.close()
  }
}

export async function clearQueryCacheByNamespace(namespace) {
  if (!namespace) return
  for (const [key, entry] of memoryCache.entries()) {
    if (entry.namespace === namespace || key.startsWith(`${namespace}:`)) {
      memoryCache.delete(key)
    }
  }

  let db
  try {
    db = await openDatabase()
    await new Promise((resolve, reject) => {
      const transaction = db.transaction(STORE_NAME, 'readwrite')
      const store = transaction.objectStore(STORE_NAME)
      const request = store.getAll()
      request.onsuccess = () => {
        const records = Array.isArray(request.result) ? request.result : []
        for (const record of records) {
          if (record.namespace === namespace || String(record.cacheKey).startsWith(`${namespace}:`)) {
            store.delete(record.cacheKey)
          }
        }
      }
      transaction.oncomplete = resolve
      transaction.onerror = () => reject(transaction.error)
      transaction.onabort = () => reject(transaction.error)
    })
  } catch {
    // Ignore storage unavailability
  } finally {
    if (db) db.close()
  }
}

export function broadcastQueryCacheInvalidation(payload = {}) {
  const message = {
    namespace: payload.namespace || null,
    cacheKey: payload.cacheKey || null,
    userId: payload.userId || null,
    invalidatedAt: Date.now(),
  }
  telemetry.broadcasts += 1

  const channel = getBroadcastChannel()
  if (channel) {
    try {
      channel.postMessage(message)
    } catch {
      // Ignore postMessage failures
    }
  }

  if (typeof window !== 'undefined' && typeof window.localStorage !== 'undefined') {
    try {
      window.localStorage.setItem(STORAGE_INVALIDATION_KEY, JSON.stringify(message))
    } catch {
      // Ignore quota/security errors
    }
  }

  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent(QUERY_CACHE_INVALIDATED_EVENT, { detail: message }))
  }

  return message
}

export async function invalidateQueryCache(target = {}) {
  telemetry.invalidations += 1
  if (typeof target === 'string') {
    await deleteQueryCacheEntry(target)
    broadcastQueryCacheInvalidation({ cacheKey: target })
    return
  }

  if (target.cacheKey) {
    await deleteQueryCacheEntry(target.cacheKey)
  } else if (target.namespace) {
    await clearQueryCacheByNamespace(target.namespace)
  }
  broadcastQueryCacheInvalidation(target)
}

export function subscribeQueryCacheInvalidation(onInvalidate, options = {}) {
  if (typeof onInvalidate !== 'function') return () => {}
  const { namespace = null, cacheKey = null } = options

  const matches = (detail) => {
    if (!detail) return false
    if (cacheKey && detail.cacheKey && detail.cacheKey !== cacheKey) return false
    if (namespace && detail.namespace && detail.namespace !== namespace) return false
    return true
  }

  const handleMessage = (detail) => {
    if (!matches(detail)) return
    if (detail.cacheKey) {
      memoryCache.delete(detail.cacheKey)
    } else if (detail.namespace) {
      for (const [key, entry] of memoryCache.entries()) {
        if (entry.namespace === detail.namespace || key.startsWith(`${detail.namespace}:`)) {
          memoryCache.delete(key)
        }
      }
    }
    onInvalidate(detail)
  }

  const channel = getBroadcastChannel()
  const onChannelMessage = (event) => handleMessage(event?.data)
  if (channel && typeof channel.addEventListener === 'function') {
    channel.addEventListener('message', onChannelMessage)
  }

  const onStorageEvent = (event) => {
    if (event.key !== STORAGE_INVALIDATION_KEY || !event.newValue) return
    try {
      handleMessage(JSON.parse(event.newValue))
    } catch {
      // Ignore malformed payloads
    }
  }

  const onCustomEvent = (event) => handleMessage(event?.detail)

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('storage', onStorageEvent)
    window.addEventListener(QUERY_CACHE_INVALIDATED_EVENT, onCustomEvent)
  }

  return () => {
    if (channel && typeof channel.removeEventListener === 'function') {
      channel.removeEventListener('message', onChannelMessage)
    }
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('storage', onStorageEvent)
      window.removeEventListener(QUERY_CACHE_INVALIDATED_EVENT, onCustomEvent)
    }
  }
}

export async function executeSwrDeltaQuery({
  cacheKey,
  namespace = null,
  fetchFull,
  fetchDelta = null,
  onData = null,
  staleTimeMs = DEFAULT_STALE_TIME_MS,
  maxAgeMs = DEFAULT_MAX_AGE_MS,
  maxEntries = DEFAULT_MAX_CACHE_ENTRIES,
  mergeOptions = {},
  watermarkField = 'updatedAt',
  forceRevalidate = false,
}) {
  if (!cacheKey || typeof fetchFull !== 'function') {
    throw new Error('executeSwrDeltaQuery requires cacheKey and fetchFull')
  }

  const cached = await getQueryCacheEntry(cacheKey, { staleTimeMs, maxAgeMs })

  if (cached && !forceRevalidate) {
    if (typeof onData === 'function') {
      onData(cached.data, {
        source: cached.source,
        isStale: cached.isStale,
        meta: cached.meta,
        watermarkMs: cached.watermarkMs,
      })
    }

    if (!cached.isStale) {
      return {
        data: cached.data,
        meta: cached.meta,
        source: cached.source,
        revalidated: false,
      }
    }

    telemetry.staleRevalidations += 1
    try {
      let nextData
      let nextMeta = cached.meta || {}
      let usedDelta = false

      if (typeof fetchDelta === 'function' && cached.watermarkMs !== null) {
        const deltaResult = await fetchDelta(cached.watermarkMs)
        const deltaDocs = Array.isArray(deltaResult) ? deltaResult : deltaResult?.data || []
        const deltaMeta = !Array.isArray(deltaResult) && deltaResult?.meta ? deltaResult.meta : null
        telemetry.deltaReads += deltaDocs.length
        nextData = mergeDeltaDocs(cached.data, deltaDocs, mergeOptions)
        nextMeta = deltaMeta ? { ...nextMeta, ...deltaMeta } : nextMeta
        usedDelta = true
      } else {
        const fullResult = await fetchFull()
        nextData = Array.isArray(fullResult) ? fullResult : fullResult?.data || []
        nextMeta = !Array.isArray(fullResult) && fullResult?.meta ? fullResult.meta : {}
        telemetry.fullReads += Array.isArray(nextData) ? nextData.length : 1
      }

      const watermarkMs = computeHighWaterMark(nextData, watermarkField) ?? cached.watermarkMs
      await setQueryCacheEntry(cacheKey, nextData, {
        namespace,
        meta: nextMeta,
        watermarkMs,
        maxEntries,
      })

      if (typeof onData === 'function') {
        onData(nextData, {
          source: usedDelta ? 'delta' : 'network',
          isStale: false,
          meta: nextMeta,
          watermarkMs,
        })
      }

      return {
        data: nextData,
        meta: nextMeta,
        source: usedDelta ? 'delta' : 'network',
        revalidated: true,
      }
    } catch {
      return {
        data: cached.data,
        meta: cached.meta,
        source: cached.source,
        revalidated: false,
      }
    }
  }

  const fullResult = await fetchFull()
  const freshData = Array.isArray(fullResult) ? fullResult : fullResult?.data || []
  const freshMeta = !Array.isArray(fullResult) && fullResult?.meta ? fullResult.meta : {}
  telemetry.fullReads += Array.isArray(freshData) ? freshData.length : 1

  const watermarkMs = computeHighWaterMark(freshData, watermarkField)
  await setQueryCacheEntry(cacheKey, freshData, {
    namespace,
    meta: freshMeta,
    watermarkMs,
    maxEntries,
  })

  if (typeof onData === 'function') {
    onData(freshData, {
      source: 'network',
      isStale: false,
      meta: freshMeta,
      watermarkMs,
    })
  }

  return {
    data: freshData,
    meta: freshMeta,
    source: 'network',
    revalidated: true,
  }
}

export async function invalidateReportQueryCache(userId) {
  if (!userId) return
  await clearReportQueryCache(userId)
  broadcastQueryCacheInvalidation({
    namespace: 'my-reports',
    cacheKey: createCacheKey(userId),
    userId,
  })
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(
      new CustomEvent(REPORT_CACHE_INVALIDATED_EVENT, { detail: { userId, invalidatedAt: Date.now() } })
    )
  }
}

export async function getReportQueryCache(userId) {
  if (!userId) return null

  const db = await openDatabase()

  try {
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction(STORE_NAME, 'readonly')
      const request = transaction.objectStore(STORE_NAME).get(
        createCacheKey(userId)
      )

      request.onsuccess = () => {
        const record = request.result

        if (!record || record.userId !== userId) {
          resolve(null)
          return
        }

        if (Date.now() - record.cachedAt >= REPORT_CACHE_TTL) {
          resolve(null)
          return
        }

        resolve(deserialize(record.data))
      }

      request.onerror = () => reject(request.error)
    })
  } finally {
    db.close()
  }
}

export async function setReportQueryCache(userId, reports) {
  if (!userId || !Array.isArray(reports)) return

  const db = await openDatabase()

  try {
    await new Promise((resolve, reject) => {
      const transaction = db.transaction(STORE_NAME, 'readwrite')

      transaction.objectStore(STORE_NAME).put({
        cacheKey: createCacheKey(userId),
        userId,
        data: serialize(reports),
        cachedAt: Date.now(),
        lastAccessedAt: Date.now(),
      })

      transaction.oncomplete = resolve
      transaction.onerror = () => reject(transaction.error)
      transaction.onabort = () => reject(transaction.error)
    })
  } finally {
    db.close()
  }
}

export async function clearReportQueryCache(userId) {
  if (!userId) return

  memoryCache.delete(createCacheKey(userId))
  const db = await openDatabase()

  try {
    await new Promise((resolve, reject) => {
      const transaction = db.transaction(STORE_NAME, 'readwrite')

      transaction.objectStore(STORE_NAME).delete(createCacheKey(userId))

      transaction.oncomplete = resolve
      transaction.onerror = () => reject(transaction.error)
      transaction.onabort = () => reject(transaction.error)
    })
  } finally {
    db.close()
  }
}
