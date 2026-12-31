import { describe, expect, it } from 'vitest'
import {
  LATEST_QUEUE_SCHEMA_VERSION,
  computeRecordChecksum,
  migrateQueueRecordsWithRollback,
} from './offlineMigration'

describe('offlineMigration schema engine (#747)', () => {
  it('migrates legacy v1 records through v3 idempotently with checksums', async () => {
    const legacy = [{ localId: 'loc-1', userId: 'u-1', title: 'Pothole', createdAt: 1000 }]
    const first = await migrateQueueRecordsWithRollback(legacy)

    expect(first.rolledBack).toBe(false)
    expect(first.migratedCount).toBe(1)
    expect(first.quarantined).toEqual([])
    expect(first.records[0]).toMatchObject({
      localId: 'loc-1',
      schemaVersion: LATEST_QUEUE_SCHEMA_VERSION,
      retryCount: 0,
      syncStatus: 'pending',
      idempotencyKey: 'u-1:loc-1',
      evidence: [],
    })
    expect(first.records[0].checksum).toMatch(/^[0-9a-f]{64}$/)

    const second = await migrateQueueRecordsWithRollback(first.records)
    expect(second.migratedCount).toBe(0)
    expect(second.records[0].schemaVersion).toBe(LATEST_QUEUE_SCHEMA_VERSION)
  })

  it('quarantines corrupt records while allowing healthy entries to migrate', async () => {
    const input = [
      null,
      { title: 'Missing id' },
      { localId: 'loc-ok', userId: 'u-2', title: 'Streetlight' },
    ]
    const res = await migrateQueueRecordsWithRollback(input)
    expect(res.rolledBack).toBe(false)
    expect(res.records).toHaveLength(1)
    expect(res.records[0].localId).toBe('loc-ok')
    expect(res.quarantined).toHaveLength(2)
  })

  it('rolls back atomically to pre-migration snapshot on failure when atomic=true', async () => {
    const input = [
      { localId: 'loc-1', schemaVersion: 1, title: 'Valid' },
      { localId: 'loc-2', schemaVersion: 1, title: 'Boom' },
    ]
    const originalChecksum = await computeRecordChecksum(input)

    const res = await migrateQueueRecordsWithRollback(input, {
      atomic: true,
      targetVersion: 2,
      migrations: [
        {
          fromVersion: 1,
          toVersion: 2,
          migrate(rec) {
            if (rec.title === 'Boom') throw new Error('Simulated disk write failure')
            return { ...rec, schemaVersion: 2 }
          },
        },
      ],
    })

    expect(res.rolledBack).toBe(true)
    expect(res.snapshotChecksum).toBe(originalChecksum)
    expect(res.resultChecksum).toBe(originalChecksum)
    expect(res.records).toEqual(input)
    expect(res.quarantined[0].reason).toContain('Simulated disk write failure')
  })

  it('produces identical SHA-256 checksums regardless of key order', async () => {
    const c1 = await computeRecordChecksum({ b: 2, a: 1 })
    const c2 = await computeRecordChecksum({ a: 1, b: 2 })
    expect(c1).toBe(c2)
  })
})
