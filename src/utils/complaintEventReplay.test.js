import { describe, expect, it } from 'vitest'
import {
  replayComplaintState,
  detectComplaintStateDrift,
  sortEventsDeterministically,
} from './complaintEventReplay'

const LIFECYCLE_EVENTS = [
  { sequence: 1, type: 'CREATED', status: 'Pending', department: 'Roads', createdAt: 1000, eventHash: 'h1' },
  { sequence: 2, type: 'ASSIGNED', officerId: 'off-1', createdAt: 2000, eventHash: 'h2' },
  { sequence: 3, type: 'ESCALATED', escalationTier: 1, createdAt: 3000, eventHash: 'h3' },
  { sequence: 4, type: 'RESOLVED', createdAt: 4000, eventHash: 'h4' },
  { sequence: 5, type: 'REOPENED', createdAt: 5000, eventHash: 'h5' },
  { sequence: 6, type: 'REJECTED', rejectionReason: 'Duplicate report', createdAt: 6000, eventHash: 'h6' },
]

describe('complaintEventReplay (#517)', () => {
  it('replays a full lifecycle including reopen and rejection', () => {
    const result = replayComplaintState(LIFECYCLE_EVENTS)

    expect(result.appliedCount).toBe(6)
    expect(result.lastSequence).toBe(6)
    expect(result.lastEventHash).toBe('h6')
    expect(result.anomalies).toEqual([])
    expect(result.state).toEqual({
      status: 'Rejected',
      department: 'Roads',
      assignedOfficerId: 'off-1',
      escalationTier: 1,
      rejectionReason: 'Duplicate report',
    })
  })

  it('supports point-in-time replay via upToSequence and upToTimestampMs', () => {
    const atSeq3 = replayComplaintState(LIFECYCLE_EVENTS, { upToSequence: 3 })
    expect(atSeq3.state.status).toBe('Assigned')
    expect(atSeq3.state.escalationTier).toBe(1)
    expect(atSeq3.appliedCount).toBe(3)

    const atTs4000 = replayComplaintState(LIFECYCLE_EVENTS, { upToTimestampMs: 4000 })
    expect(atTs4000.state.status).toBe('Resolved')
    expect(atTs4000.appliedCount).toBe(4)
  })

  it('handles out-of-order events, gaps, and unknown event types gracefully', () => {
    const messy = [
      { sequence: 3, type: 'RESOLVED', createdAt: 3000 },
      { sequence: 1, type: 'CREATED', department: 'Water', createdAt: 1000 },
      { sequence: 4, type: 'CUSTOM_FUTURE_EVENT', createdAt: 4000 },
    ]
    const { anomalies } = sortEventsDeterministically(messy)
    expect(anomalies.some((a) => a.kind === 'out_of_order')).toBe(true)
    expect(anomalies.some((a) => a.kind === 'sequence_gap')).toBe(true)

    const result = replayComplaintState(messy)
    expect(result.state.status).toBe('Resolved')
    expect(result.state.department).toBe('Water')
    expect(result.unknownEventTypes).toEqual(['CUSTOM_FUTURE_EVENT'])
  })

  it('detects field-level drift between materialized doc and replayed state', () => {
    const replayed = replayComplaintState(LIFECYCLE_EVENTS.slice(0, 4)).state
    const clean = detectComplaintStateDrift(
      {
        status: 'Resolved',
        department: 'Roads',
        assignedOfficerId: 'off-1',
        escalationTier: 1,
        rejectionReason: null,
      },
      replayed
    )
    expect(clean.hasDrift).toBe(false)
    expect(clean.diffs).toEqual([])

    const drifted = detectComplaintStateDrift(
      {
        status: 'Pending',
        department: 'Water',
        assignedOfficerId: 'off-1',
        escalationTier: 0,
        rejectionReason: null,
      },
      replayed
    )
    expect(drifted.hasDrift).toBe(true)
    expect(drifted.diffs).toEqual([
      { field: 'status', materialized: 'Pending', replayed: 'Resolved' },
      { field: 'department', materialized: 'Water', replayed: 'Roads' },
      { field: 'escalationTier', materialized: 0, replayed: 1 },
    ])
  })
})
