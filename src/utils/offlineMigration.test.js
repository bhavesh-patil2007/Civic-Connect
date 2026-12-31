import { beforeEach, describe, expect, it, vi } from 'vitest'
import { migrateOfflineSubmissions } from './offlineMigration'

const mocks = vi.hoisted(() => ({
  getOfflineDraftsWithIdb: vi.fn(),
  removeOfflineDraftWithIdb: vi.fn(),
  getPendingComplaints: vi.fn(),
  removeOfflineComplaint: vi.fn(),
  persistSubmission: vi.fn(),
}))

vi.mock('./idbOfflineDrafts', () => ({
  getOfflineDraftsWithIdb: mocks.getOfflineDraftsWithIdb,
  removeOfflineDraftWithIdb: mocks.removeOfflineDraftWithIdb,
}))

vi.mock('./offlineQueue', () => ({
  getPendingComplaints: mocks.getPendingComplaints,
  removeOfflineComplaint: mocks.removeOfflineComplaint,
}))

vi.mock('./offlineSyncQueue', () => ({
  persistSubmission: mocks.persistSubmission,
}))

describe('offlineMigration partial-failure isolation and duplicate guardrails (Issue #817)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.getOfflineDraftsWithIdb.mockResolvedValue([])
    mocks.getPendingComplaints.mockResolvedValue([])
    mocks.persistSubmission.mockResolvedValue(undefined)
    mocks.removeOfflineDraftWithIdb.mockResolvedValue(undefined)
    mocks.removeOfflineComplaint.mockResolvedValue(undefined)
  })

  it('returns empty array for missing uid or empty stores', async () => {
    expect(await migrateOfflineSubmissions(null)).toEqual([])
    expect(await migrateOfflineSubmissions('user-1')).toEqual([])
    expect(mocks.persistSubmission).not.toHaveBeenCalled()
  })

  it('isolates per-record failures so valid records still migrate', async () => {
    mocks.getOfflineDraftsWithIdb.mockResolvedValue([
      { localId: 'id-1', userId: 'user-1', title: 'Bad' },
      { localId: 'id-2', userId: 'user-1', title: 'Good' },
    ])
    mocks.persistSubmission
      .mockRejectedValueOnce(new Error('Write failed'))
      .mockResolvedValueOnce(undefined)

    const errors = await migrateOfflineSubmissions('user-1')

    expect(errors).toHaveLength(1)
    expect(errors[0].message).toBe('Write failed')
    expect(mocks.removeOfflineDraftWithIdb).toHaveBeenCalledTimes(1)
    expect(mocks.removeOfflineDraftWithIdb).toHaveBeenCalledWith('id-2')
  })

  it('prevents duplicate migration of the same localId across stores and skips drafts/malformed records', async () => {
    mocks.getOfflineDraftsWithIdb.mockResolvedValue([
      null,
      { localId: 'draft-1', userId: 'user-1', isDraft: true },
      { localId: 'shared-1', userId: 'user-1', title: 'First' },
    ])
    mocks.getPendingComplaints.mockResolvedValue([
      { localId: 'shared-1', userId: 'user-1', title: 'Duplicate' },
    ])

    const errors = await migrateOfflineSubmissions('user-1')

    expect(errors).toEqual([])
    expect(mocks.persistSubmission).toHaveBeenCalledTimes(1)
    expect(mocks.removeOfflineDraftWithIdb).toHaveBeenCalledWith('shared-1')
    expect(mocks.removeOfflineComplaint).not.toHaveBeenCalled()
  })
})
