// @vitest-environment node
import { describe, expect, it, vi, beforeEach } from 'vitest'
import {
  GENESIS_AUDIT_HASH,
  canonicalAuditPayload,
  computeAuditEventHash,
  buildChainedComplaintEvent,
  stageChainedComplaintEvent,
  verifyAuditChain,
} from './complaintEvents'
import { createTransactionStore } from './testSupport/transactionStore'

const runtime = vi.hoisted(() => ({ store: null, counter: 0 }))
vi.mock('./services', () => ({ db: {} }))
vi.mock('firebase/firestore', () => ({
  doc: (ref, ...parts) => (parts.length ? parts.join('/') : `${ref}/evt-${++runtime.counter}`),
  collection: (_db, name) => name,
  addDoc: async () => ({}),
  serverTimestamp: () => 'server-time',
}))


async function buildTwoAuditEventsForVerification() {
  const event1 = await buildChainedComplaintEvent({
    sequence: 1,
    prevHash: GENESIS_AUDIT_HASH,
    actorUid: 'citizen-1',
    action: 'Complaint submitted',
    previousStatus: null,
    newStatus: 'Pending',
    remarks: 'Created',
  })
  const event2 = await buildChainedComplaintEvent({
    sequence: 2,
    prevHash: event1.eventHash,
    actorUid: 'admin-1',
    action: 'Status changed',
    previousStatus: 'Pending',
    newStatus: 'In Progress',
    remarks: 'Assigned',
  })
  return { event1, event2 }
}

describe('Cryptographic Hash-Chain Audit Engine (Issue #320)', () => {
  beforeEach(() => {
    runtime.counter = 0
    runtime.store = createTransactionStore({
      'issues/iss-1': { status: 'Pending', auditEventCount: 0, auditChainHeadHash: GENESIS_AUDIT_HASH },
    })
  })

  it('produces deterministic SHA-256 hashes from canonical audit payloads', async () => {
    const p1 = canonicalAuditPayload({
      sequence: 1,
      prevHash: GENESIS_AUDIT_HASH,
      actorUid: 'admin-1',
      action: 'Department assigned',
      previousStatus: 'Pending',
      newStatus: 'Pending',
      remarks: 'Roads',
    })
    const p2 = canonicalAuditPayload({
      remarks: 'Roads',
      newStatus: 'Pending',
      previousStatus: 'Pending',
      action: 'Department assigned',
      actorUid: 'admin-1',
      prevHash: GENESIS_AUDIT_HASH,
      sequence: 1,
    })
    expect(p1).toBe(p2)

    const h1 = await computeAuditEventHash({
      sequence: 1,
      prevHash: GENESIS_AUDIT_HASH,
      actorUid: 'admin-1',
      action: 'Department assigned',
      previousStatus: 'Pending',
      newStatus: 'Pending',
      remarks: 'Roads',
    })
    expect(h1).toMatch(/^[0-9a-f]{64}$/)
  })

  it('stages multi-step chained events and verifies valid chain', async () => {
    await runtime.store.runTransaction({}, async (tx) => {
      const issue = await tx.get('issues/iss-1')
      const c1 = await stageChainedComplaintEvent(tx, {}, 'iss-1', issue.data(), {
        actorUid: 'citizen-1',
        action: 'Complaint submitted',
        previousStatus: null,
        newStatus: 'Pending',
        remarks: 'Initial report',
      })
      tx.update('issues/iss-1', {
        auditEventCount: c1.auditEventCount,
        auditChainHeadHash: c1.auditChainHeadHash,
      })
    })

    await runtime.store.runTransaction({}, async (tx) => {
      const issue = await tx.get('issues/iss-1')
      const c2 = await stageChainedComplaintEvent(tx, {}, 'iss-1', issue.data(), {
        actorUid: 'admin-1',
        action: 'Department assigned',
        previousStatus: 'Pending',
        newStatus: 'In Progress',
        remarks: 'Assigned to Roads',
      })
      tx.update('issues/iss-1', {
        status: 'In Progress',
        auditEventCount: c2.auditEventCount,
        auditChainHeadHash: c2.auditChainHeadHash,
      })
    })

    const issueDoc = runtime.store.read('issues/iss-1')
    const evt1 = runtime.store.read('issues/iss-1/events/evt-1')
    const evt2 = runtime.store.read('issues/iss-1/events/evt-2')

    expect(issueDoc.auditEventCount).toBe(2)
    expect(evt1.sequence).toBe(1)
    expect(evt1.prevHash).toBe(GENESIS_AUDIT_HASH)
    expect(evt2.sequence).toBe(2)
    expect(evt2.prevHash).toBe(evt1.eventHash)
    expect(issueDoc.auditChainHeadHash).toBe(evt2.eventHash)

    const verification = await verifyAuditChain([evt1, evt2], issueDoc.auditChainHeadHash)
    expect(verification.valid).toBe(true)
    expect(verification.status).toBe('verified')
    expect(verification.verifiedCount).toBe(2)
  })

  it('detects tampered fields, deleted middle events, reordered sequences, and head-hash mismatch', async () => {
    const e1 = await buildChainedComplaintEvent({
      sequence: 1,
      prevHash: GENESIS_AUDIT_HASH,
      actorUid: 'citizen-1',
      action: 'Complaint submitted',
      newStatus: 'Pending',
      remarks: 'Pothole',
    })
    const e2 = await buildChainedComplaintEvent({
      sequence: 2,
      prevHash: e1.eventHash,
      actorUid: 'admin-1',
      action: 'Department assigned',
      previousStatus: 'Pending',
      newStatus: 'In Progress',
      remarks: 'Roads',
    })
    const e3 = await buildChainedComplaintEvent({
      sequence: 3,
      prevHash: e2.eventHash,
      actorUid: 'admin-1',
      action: 'Status changed',
      previousStatus: 'In Progress',
      newStatus: 'Resolved',
      remarks: 'Fixed',
    })

    // 1. Tampered field
    const tamperedField = await verifyAuditChain([e1, { ...e2, remarks: 'Tampered!' }, e3], e3.eventHash)
    expect(tamperedField.valid).toBe(false)
    expect(tamperedField.status).toBe('tampered')

    // 2. Deleted middle event
    const deletedMiddle = await verifyAuditChain([e1, e3], e3.eventHash)
    expect(deletedMiddle.valid).toBe(false)
    expect(deletedMiddle.status).toBe('tampered')

    // 3. Reordered sequence
    const reordered = await verifyAuditChain([e2, e1, e3], e3.eventHash)
    expect(reordered.valid).toBe(false)
    expect(reordered.status).toBe('tampered')

    // 4. Head-hash mismatch
    const headMismatch = await verifyAuditChain([e1, e2, e3], 'f'.repeat(64))
    expect(headMismatch.valid).toBe(false)
    expect(headMismatch.status).toBe('tampered')
  })


  it('flags an entirely missing chain when the complaint metadata expects events', async () => {
    const res = await verifyAuditChain([], {
      auditEventCount: 2,
      auditChainHeadHash: 'a'.repeat(64),
    })
    expect(res.valid).toBe(false)
    expect(res.status).toBe('tampered')
    expect(res.verifiedCount).toBe(0)
    expect(res.expectedEventCount).toBe(2)
    expect(res.brokenAtIndex).toBe(0)
    expect(res.errors.join(' ')).toContain('Missing audit events')
  })

  it('flags a mismatch between the complaint event count and the verified chain', async () => {
    const { event1, event2 } = await buildTwoAuditEventsForVerification()
    const res = await verifyAuditChain([event1, event2], {
      auditEventCount: 3,
      auditChainHeadHash: event2.eventHash,
    })
    expect(res.valid).toBe(false)
    expect(res.status).toBe('tampered')
    expect(res.errors.join(' ')).toContain('Event count mismatch')
  })

  it('handles legacy unchained events gracefully', async () => {
    const legacy = [
      { action: 'Complaint submitted', actorUid: 'citizen-1', remarks: 'Old format' },
    ]
    const res = await verifyAuditChain(legacy)
    expect(res.valid).toBe(true)
    expect(res.status).toBe('legacy')
    expect(res.legacyCount).toBe(1)
  })
})
