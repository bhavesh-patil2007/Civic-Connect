import { getOfflineDraftsWithIdb, removeOfflineDraftWithIdb } from './idbOfflineDrafts'
import { getPendingComplaints, removeOfflineComplaint } from './offlineQueue'
import { persistSubmission } from './offlineSyncQueue'

// Called under the sync lock. Source deletion must follow destination tx.oncomplete.
export async function migrateOfflineSubmissions(uid) {
  if (!uid || typeof uid !== 'string') return []
  const errors = []
  const seenLocalIds = new Set()

  for (const [read, remove] of [
    [getOfflineDraftsWithIdb, removeOfflineDraftWithIdb],
    [getPendingComplaints, removeOfflineComplaint],
  ]) {
    try {
      const records = await read(uid, true)
      if (!Array.isArray(records)) continue

      for (const item of records) {
        if (!item || typeof item !== 'object') continue
        if (item.isDraft === true || item.recordType === 'draft') continue
        if (item.userId !== uid || !item.localId) continue
        if (seenLocalIds.has(item.localId)) continue
        seenLocalIds.add(item.localId)

        try {
          await persistSubmission(item)
          await remove(item.localId)
        } catch (error) {
          errors.push(error)
        }
      }
    } catch (error) {
      errors.push(error)
    }
  }
  return errors
}

export const LATEST_QUEUE_SCHEMA_VERSION = 3

function canonicalStringify(value) {
  if (value === null || value === undefined || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalStringify).join(',')}]`
  }
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(value[k])}`).join(',')}}`
}

function deepClone(value) {
  if (typeof structuredClone === 'function') {
    return structuredClone(value)
  }
  return JSON.parse(JSON.stringify(value))
}

export async function computeRecordChecksum(value) {
  const bytes = new TextEncoder().encode(canonicalStringify(value))
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

export const DEFAULT_SCHEMA_MIGRATIONS = Object.freeze([
  {
    fromVersion: 1,
    toVersion: 2,
    migrate(record) {
      return {
        ...record,
        schemaVersion: 2,
        retryCount: Number.isFinite(record.retryCount) ? record.retryCount : 0,
        syncStatus: record.syncStatus || 'pending',
        updatedAt: record.updatedAt || record.createdAt || null,
      }
    },
  },
  {
    fromVersion: 2,
    toVersion: 3,
    migrate(record) {
      return {
        ...record,
        schemaVersion: 3,
        idempotencyKey: record.idempotencyKey || `${record.userId || 'anon'}:${record.localId}`,
        evidence: Array.isArray(record.evidence) ? record.evidence : [],
      }
    },
  },
])

/**
 * Runs multi-hop schema migrations with pre-migration snapshot rollback,
 * SHA-256 checksum integrity verification, and a quarantine lane for corrupt records.
 */
export async function migrateQueueRecordsWithRollback(
  records = [],
  {
    targetVersion = LATEST_QUEUE_SCHEMA_VERSION,
    migrations = DEFAULT_SCHEMA_MIGRATIONS,
    atomic = false,
  } = {}
) {
  const safeInput = Array.isArray(records) ? records : []
  const snapshot = deepClone(safeInput)
  const snapshotChecksum = await computeRecordChecksum(snapshot)

  const byFrom = new Map()
  for (const step of Array.isArray(migrations) ? migrations : []) {
    if (step && typeof step.fromVersion === 'number' && typeof step.migrate === 'function') {
      byFrom.set(step.fromVersion, step)
    }
  }

  const migrated = []
  const quarantined = []
  let migratedCount = 0

  for (let idx = 0; idx < safeInput.length; idx += 1) {
    const raw = safeInput[idx]
    if (!raw || typeof raw !== 'object' || !raw.localId) {
      const reason = !raw || typeof raw !== 'object' ? 'Record is not an object.' : 'Missing required localId.'
      if (atomic) {
        return {
          records: snapshot,
          quarantined: [{ index: idx, record: raw, reason }],
          rolledBack: true,
          snapshotChecksum,
          resultChecksum: snapshotChecksum,
          migratedCount: 0,
        }
      }
      quarantined.push({ index: idx, record: raw, reason })
      continue
    }

    let current = deepClone(raw)
    let version = Number.isInteger(current.schemaVersion) ? current.schemaVersion : 1
    let hops = 0
    const maxHops = Math.max(10, byFrom.size + 1)

    try {
      const startVersion = version
      while (version < targetVersion) {
        if (hops >= maxHops) {
          throw new Error(`Migration cycle or excessive hops detected from v${startVersion}.`)
        }
        const step = byFrom.get(version)
        if (!step) {
          throw new Error(`Missing migration step from schema v${version} toward v${targetVersion}.`)
        }
        current = await step.migrate(current)
        if (!current || typeof current !== 'object') {
          throw new Error(`Migration v${step.fromVersion}->v${step.toVersion} returned invalid record.`)
        }
        version = Number.isInteger(current.schemaVersion) ? current.schemaVersion : step.toVersion
        current.schemaVersion = version
        hops += 1
      }

      const checksum = await computeRecordChecksum(current)
      migrated.push({ ...current, checksum })
      if (hops > 0) migratedCount += 1
    } catch (error) {
      const reason = error?.message || 'Migration failed.'
      if (atomic) {
        return {
          records: snapshot,
          quarantined: [{ index: idx, record: raw, reason }],
          rolledBack: true,
          snapshotChecksum,
          resultChecksum: snapshotChecksum,
          migratedCount: 0,
        }
      }
      quarantined.push({ index: idx, record: raw, reason })
    }
  }

  const resultChecksum = await computeRecordChecksum(migrated)
  return {
    records: migrated,
    quarantined,
    rolledBack: false,
    snapshotChecksum,
    resultChecksum,
    migratedCount,
  }
}
