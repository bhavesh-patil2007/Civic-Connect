import { describe, expect, it } from 'vitest'
import {
  computeWorkloadImbalanceMetrics,
  planDepartmentWorkloadRebalance,
} from './departmentWorkload'

describe('departmentWorkload rebalancing optimizer (#748)', () => {
  it('rebalances skewed workloads within department scope and lowers Gini imbalance', () => {
    const officers = [
      { id: 'off-a', department: 'Roads', activeComplaints: 6, maxCapacity: 6, available: true },
      { id: 'off-b', department: 'Roads', activeComplaints: 0, maxCapacity: 6, available: true },
      { id: 'off-water', department: 'Water', activeComplaints: 0, maxCapacity: 6, available: true },
    ]
    const complaints = [
      { id: 'c-1', department: 'Roads', assignedOfficerId: 'off-a', priority: 'high' },
      { id: 'c-2', department: 'Roads', assignedOfficerId: 'off-a', priority: 'normal' },
      { id: 'c-3', department: 'Roads', assignedOfficerId: 'off-a', priority: 'normal' },
    ]

    const plan = planDepartmentWorkloadRebalance(officers, complaints)
    expect(plan.overflow).toEqual([])
    expect(plan.proposals.length).toBeGreaterThan(0)
    // Strictly stays inside Roads department — never leaks to Water officer
    expect(plan.proposals.every((p) => p.toOfficerId === 'off-b')).toBe(true)
    expect(plan.afterMetrics.giniIndex).toBeLessThan(plan.beforeMetrics.giniIndex)
    // Never exceeds maxCapacity
    for (const o of plan.afterMetrics.officers) {
      expect(o.load).toBeLessThanOrEqual(o.maxCapacity)
    }
  })

  it('flags overflow complaints when all eligible officers are at zero/full capacity', () => {
    const officers = [
      { id: 'off-1', department: 'Electricity', activeComplaints: 2, maxCapacity: 2, available: true },
      { id: 'off-2', department: 'Electricity', activeComplaints: 0, maxCapacity: 0, available: true },
    ]
    const complaints = [
      { id: 'c-overflow', department: 'Electricity', assignedOfficerId: null, priority: 'critical' },
    ]

    const plan = planDepartmentWorkloadRebalance(officers, complaints)
    expect(plan.proposals).toEqual([])
    expect(plan.overflow).toEqual([
      { complaintId: 'c-overflow', department: 'Electricity', reason: 'NO_AVAILABLE_CAPACITY' },
    ])
  })

  it('reports zero Gini imbalance when all officers have equal utilization', () => {
    const metrics = computeWorkloadImbalanceMetrics([
      { id: '1', department: 'Roads', activeComplaints: 3, maxCapacity: 6 },
      { id: '2', department: 'Roads', activeComplaints: 5, maxCapacity: 10 },
    ])
    expect(metrics.giniIndex).toBe(0)
    expect(metrics.meanUtilization).toBe(0.5)
  })
})
