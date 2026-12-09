// @vitest-environment node
import { describe, expect, it, vi, beforeEach } from 'vitest'
import {
  submitResolutionForVerification,
  reviewComplaintDispute,
} from './complaintLifecycle'

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  update: vi.fn(),
  set: vi.fn(),
  doc: vi.fn((...args) => args.slice(1).join('/')),
  collection: vi.fn((_, path) => path),
  serverTimestamp: vi.fn(() => 'SERVER_TIMESTAMP'),
  Timestamp: {
    fromMillis: vi.fn((ms) => ({ toMillis: () => ms })),
  },
}))

vi.mock('firebase/firestore', () => ({
  doc: mocks.doc,
  collection: mocks.collection,
  runTransaction: vi.fn(async (_db, fn) =>
    fn({
      get: mocks.get,
      update: mocks.update,
      set: mocks.set,
    })
  ),
  serverTimestamp: mocks.serverTimestamp,
  Timestamp: mocks.Timestamp,
}))

vi.mock('./services', () => ({
  db: {},
}))

vi.mock('./notifications', () => ({
  addNotificationToBatch: vi.fn(),
}))

vi.mock('./complaintEvents', () => ({
  buildComplaintEvent: vi.fn((data) => ({ ...data, timestamp: 'SERVER_TIMESTAMP' })),
  stageChainedComplaintEvent: vi.fn(async (transaction, _db, issueId, complaint, fields) => {
    const sequence = (complaint?.auditEventCount || 0) + 1
    const eventHash = 'a'.repeat(64)
    const eventData = {
      ...fields,
      sequence,
      prevHash: complaint?.auditChainHeadHash || '0'.repeat(64),
      eventHash,
      timestamp: 'SERVER_TIMESTAMP',
    }
    const eventRef = `issues/${issueId}/events/evt-${sequence}`
    transaction.set(eventRef, eventData)
    return { eventRef, eventData, auditEventCount: sequence, auditChainHeadHash: eventHash }
  }),
}))

describe('Field Officer RBAC & Workload Synchronization (Issue #318)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  const validProof = {
    downloadUrl: 'https://storage.test/proof.jpg',
    path: 'complaint-resolution-proof/issue-1/proof.jpg',
  }

  it('allows assigned officer to submit resolution proof and decrements officer workload', async () => {
    mocks.get
      .mockResolvedValueOnce({
        exists: () => true,
        data: () => ({
          complaintId: 'CMP-2026-0010',
          status: 'In Progress',
          reportedBy: 'citizen-1',
          assignedOfficerId: 'officer-1',
          assignedOfficerUid: 'officer-1',
          workloadReleased: false,
        }),
      })
      .mockResolvedValueOnce({
        exists: () => true,
        data: () => ({
          name: 'Inspector Rajesh',
          activeComplaints: 3,
          activeCount: 3,
        }),
      })

    const res = await submitResolutionForVerification(
      'issue-1',
      { resolutionNotes: 'Fixed street light.', resolutionProof: validProof },
      { uid: 'officer-1', role: 'officer' }
    )

    expect(res.status).toBe('Pending Verification')
    expect(mocks.update).toHaveBeenCalledWith(
      'issues/issue-1',
      expect.objectContaining({
        status: 'Pending Verification',
        workloadReleased: true,
        submittedForVerificationBy: 'officer-1',
      })
    )
    expect(mocks.update).toHaveBeenCalledWith('officers/officer-1', {
      activeComplaints: 2,
      activeCount: 2,
    })
  })

  it('denies unassigned officer from submitting resolution proof', async () => {
    mocks.get.mockResolvedValueOnce({
      exists: () => true,
      data: () => ({
        status: 'In Progress',
        assignedOfficerUid: 'officer-2',
      }),
    })

    await expect(
      submitResolutionForVerification(
        'issue-1',
        { resolutionNotes: 'Done', resolutionProof: validProof },
        { uid: 'officer-1', role: 'officer' }
      )
    ).rejects.toThrow('Only the assigned field officer')
  })

  it('denies citizen from submitting resolution proof', async () => {
    await expect(
      submitResolutionForVerification(
        'issue-1',
        { resolutionNotes: 'Done', resolutionProof: validProof },
        { uid: 'citizen-1', role: 'citizen' }
      )
    ).rejects.toThrow('Only authorized municipal administrators or assigned field officers')
  })

  it('re-increments officer workload when a dispute is upheld after workloadReleased=true', async () => {
    mocks.get
      .mockResolvedValueOnce({
        exists: () => true,
        data: () => ({
          status: 'Disputed',
          assignedOfficerId: 'officer-1',
          workloadReleased: true,
          reportedBy: 'citizen-1',
        }),
      })
      .mockResolvedValueOnce({
        exists: () => true,
        data: () => ({
          activeComplaints: 2,
          activeCount: 2,
        }),
      })

    const res = await reviewComplaintDispute(
      'issue-1',
      { outcome: 'UPHOLD_DISPUTE', remarks: 'Needs rework' },
      { uid: 'admin-1', role: 'admin' }
    )

    expect(res.status).toBe('In Progress')
    expect(mocks.update).toHaveBeenCalledWith(
      'issues/issue-1',
      expect.objectContaining({
        status: 'In Progress',
        workloadReleased: false,
      })
    )
    expect(mocks.update).toHaveBeenCalledWith('officers/officer-1', {
      activeComplaints: 3,
      activeCount: 3,
    })
  })
})
