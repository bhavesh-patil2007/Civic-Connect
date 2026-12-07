import { describe, expect, it } from 'vitest'
import {
  applyOptimisticMutation,
  assertExpectedVersion,
  generateIdempotencyKey,
} from './offlineConcurrency'

describe('offlineConcurrency OCC & idempotency (Issue #366)', () => {
  it('generates deterministic idempotency keys per localId and operationType', () => {
    const k1 = generateIdempotencyKey('local-123', 'update')
    const k2 = generateIdempotencyKey('local-123', 'update')
    const k3 = generateIdempotencyKey('local-123', 'create')

    expect(k1).toBe(k2)
    expect(k1).not.toBe(k3)
    expect(k1).toMatch(/^idem-update-[0-9a-f]{16}$/)
  })

  it('increments version monotonically and records idempotency key', () => {
    const initial = { id: 'CMP-1', status: 'Pending', version: 1 }
    const key = generateIdempotencyKey('local-1', 'update')

    const res = applyOptimisticMutation(
      initial,
      { status: 'In Progress' },
      { expectedVersion: 1, idempotencyKey: key }
    )

    expect(res.applied).toBe(true)
    expect(res.idempotentReplay).toBe(false)
    expect(res.document.version).toBe(2)
    expect(res.document.status).toBe('In Progress')
    expect(res.document.appliedIdempotencyKeys).toContain(key)
  })

  it('treats duplicate idempotencyKey replays as safe no-ops', () => {
    const key = generateIdempotencyKey('local-1', 'update')
    const serverAfterFirst = {
      id: 'CMP-1',
      status: 'In Progress',
      version: 2,
      appliedIdempotencyKeys: [key],
    }

    const replay = applyOptimisticMutation(
      serverAfterFirst,
      { status: 'In Progress' },
      { expectedVersion: 1, idempotencyKey: key }
    )

    expect(replay.applied).toBe(false)
    expect(replay.idempotentReplay).toBe(true)
    expect(replay.document.version).toBe(2)
  })

  it('rejects stale expectedVersion with VERSION_CONFLICT and serverSnapshot', () => {
    const serverDoc = { id: 'CMP-1', status: 'Resolved', version: 3 }
    const tabBKey = generateIdempotencyKey('local-tab-b', 'update')

    expect(() => assertExpectedVersion(serverDoc, 2)).toThrowError(/Version conflict/)

    try {
      applyOptimisticMutation(
        serverDoc,
        { status: 'In Progress' },
        { expectedVersion: 2, idempotencyKey: tabBKey }
      )
      throw new Error('Expected VERSION_CONFLICT')
    } catch (err) {
      expect(err.code).toBe('VERSION_CONFLICT')
      expect(err.expectedVersion).toBe(2)
      expect(err.serverVersion).toBe(3)
      expect(err.serverSnapshot).toEqual(serverDoc)
    }
  })
})
