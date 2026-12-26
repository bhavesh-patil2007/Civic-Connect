import { describe, expect, it } from 'vitest'
import {
  createSeededRng,
  computePercentiles,
  runIdAllocationChaos,
  runOfficerCapacityChaos,
  runOfflineSyncReplayChaos,
  runSlaEscalationChaos,
} from './testSupport/chaosHarness'

describe('chaosConcurrency (#518)', () => {
  it('produces 100% deterministic sequences for the same PRNG seed', () => {
    const a = createSeededRng(42)
    const b = createSeededRng(42)
    expect(Array.from({ length: 10 }, () => a())).toEqual(
      Array.from({ length: 10 }, () => b())
    )
  })

  it('computes accurate latency percentile telemetry', () => {
    const stats = computePercentiles([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    expect(stats.count).toBe(10)
    expect(stats.min).toBe(1)
    expect(stats.p50).toBe(5)
    expect(stats.p95).toBe(10)
    expect(stats.p99).toBe(10)
    expect(stats.max).toBe(10)
  })

  it('allocates 500+ unique complaint IDs with monotonic audit sequence under faults', async () => {
    const res = await runIdAllocationChaos({ operations: 520, seed: 2026 })
    expect(res.allocatedIds).toHaveLength(520)
    expect(res.uniqueCount).toBe(520)
    expect(res.sequences[0]).toBe(1)
    expect(res.sequences[res.sequences.length - 1]).toBe(520)
    expect(res.telemetry.totalFaults).toBeGreaterThan(0)
    expect(res.telemetry.totalRetries).toBe(res.telemetry.totalFaults)
  })

  it('enforces officer capacity conservation under concurrent dispatch storm', async () => {
    const res = await runOfficerCapacityChaos({ operations: 250, capacity: 25, seed: 99 })
    expect(res.activeWorkload).toBe(25)
    expect(res.accepted).toBe(25)
    expect(res.rejected).toBe(225)
  })

  it('deduplicates 600 offline sync replay storm operations to unique complaints', async () => {
    const res = await runOfflineSyncReplayChaos({ uniqueComplaints: 120, replayFactor: 5, seed: 77 })
    expect(res.totalAttempts).toBe(600)
    expect(res.persistedCount).toBe(120)
    expect(res.uniquePersisted).toBe(120)
  })

  it('guarantees zero duplicate SLA escalation notifications across 4 concurrent workers', async () => {
    const res = await runSlaEscalationChaos({ complaintCount: 150, workers: 4, seed: 88 })
    expect(res.notificationCount).toBe(150)
    expect(res.uniqueNotified).toBe(150)
  })
})
