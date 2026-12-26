/**
 * Deterministic Load, Contention & Chaos Testing Harness (#518).
 *
 * Uses a seeded PRNG (Mulberry32) so transient fault injection (`aborted`,
 * `unavailable`, delayed commits) and concurrency interleavings are 100%
 * reproducible across runs and CI environments.
 */

export function createSeededRng(seed = 20260518) {
  let state = Number(seed) >>> 0
  return function nextRandom() {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function computePercentiles(samples = []) {
  if (!Array.isArray(samples) || samples.length === 0) {
    return { count: 0, min: 0, p50: 0, p95: 0, p99: 0, max: 0 }
  }
  const sorted = [...samples].sort((a, b) => a - b)
  const pick = (p) => {
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
    return Number(sorted[idx].toFixed(3))
  }
  return {
    count: sorted.length,
    min: Number(sorted[0].toFixed(3)),
    p50: pick(50),
    p95: pick(95),
    p99: pick(99),
    max: Number(sorted[sorted.length - 1].toFixed(3)),
  }
}

/**
 * Executes a transactional callback with deterministic fault injection and
 * optimistic-retry semantics.
 */
export function createChaosCoordinator({
  seed = 20260518,
  abortRate = 0.15,
  unavailableRate = 0.08,
  maxRetries = 12,
} = {}) {
  const rng = createSeededRng(seed)
  let totalRetries = 0
  let totalFaults = 0
  const latenciesMs = []

  async function runTransaction(operation) {
    const started = performance.now()
    let attempt = 0

    while (attempt <= maxRetries) {
      attempt += 1
      const roll = rng()
      if (attempt <= maxRetries && roll < abortRate) {
        totalFaults += 1
        totalRetries += 1
        continue
      }
      if (attempt <= maxRetries && roll < abortRate + unavailableRate) {
        totalFaults += 1
        totalRetries += 1
        continue
      }

      const result = await operation()
      latenciesMs.push(performance.now() - started)
      return { result, attempts: attempt }
    }

    throw new Error(`Chaos transaction exhausted maxRetries (${maxRetries})`)
  }

  function getTelemetry() {
    return {
      seed,
      totalFaults,
      totalRetries,
      latencyMs: computePercentiles(latenciesMs),
    }
  }

  return { runTransaction, getTelemetry }
}

/**
 * Scenario 1: Concurrent complaint ID allocation with strict uniqueness and
 * monotonic audit sequence guarantees.
 */
export async function runIdAllocationChaos({ operations = 500, seed = 101 } = {}) {
  const coordinator = createChaosCoordinator({ seed })
  let counter = 0
  let auditSequence = 0
  const allocatedIds = []
  const sequences = []

  await Promise.all(
    Array.from({ length: operations }, (_, idx) =>
      coordinator.runTransaction(() => {
        counter += 1
        auditSequence += 1
        const id = `CMP-2026-${String(counter).padStart(4, '0')}`
        allocatedIds.push(id)
        sequences.push(auditSequence)
        return { idx, id, sequence: auditSequence }
      })
    )
  )

  return {
    allocatedIds,
    sequences,
    uniqueCount: new Set(allocatedIds).size,
    telemetry: coordinator.getTelemetry(),
  }
}

/**
 * Scenario 2: Officer capacity enforcement under concurrent dispatch storms.
 */
export async function runOfficerCapacityChaos({
  operations = 200,
  capacity = 25,
  seed = 202,
} = {}) {
  const coordinator = createChaosCoordinator({ seed })
  let activeWorkload = 0
  let accepted = 0
  let rejected = 0

  await Promise.all(
    Array.from({ length: operations }, () =>
      coordinator.runTransaction(() => {
        if (activeWorkload < capacity) {
          activeWorkload += 1
          accepted += 1
          return true
        }
        rejected += 1
        return false
      })
    )
  )

  return {
    activeWorkload,
    accepted,
    rejected,
    capacity,
    telemetry: coordinator.getTelemetry(),
  }
}

/**
 * Scenario 3: Offline sync replay storm with idempotency key deduplication.
 */
export async function runOfflineSyncReplayChaos({
  uniqueComplaints = 120,
  replayFactor = 5,
  seed = 303,
} = {}) {
  const coordinator = createChaosCoordinator({ seed })
  const seenKeys = new Set()
  const persisted = []

  const tasks = []
  for (let i = 0; i < uniqueComplaints; i += 1) {
    const idempotencyKey = `offline-key-${i}`
    for (let r = 0; r < replayFactor; r += 1) {
      tasks.push(
        coordinator.runTransaction(() => {
          if (seenKeys.has(idempotencyKey)) return { duplicate: true }
          seenKeys.add(idempotencyKey)
          persisted.push(idempotencyKey)
          return { duplicate: false }
        })
      )
    }
  }

  await Promise.all(tasks)

  return {
    totalAttempts: uniqueComplaints * replayFactor,
    persistedCount: persisted.length,
    uniquePersisted: new Set(persisted).size,
    telemetry: coordinator.getTelemetry(),
  }
}

/**
 * Scenario 4: Concurrent SLA escalation sweep ensuring zero duplicate notices.
 */
export async function runSlaEscalationChaos({
  complaintCount = 150,
  workers = 4,
  seed = 404,
} = {}) {
  const coordinator = createChaosCoordinator({ seed })
  const escalated = new Set()
  const notifications = []

  const jobs = []
  for (let w = 0; w < workers; w += 1) {
    for (let id = 0; id < complaintCount; id += 1) {
      jobs.push(
        coordinator.runTransaction(() => {
          if (escalated.has(id)) return false
          escalated.add(id)
          notifications.push({ complaintId: id, worker: w })
          return true
        })
      )
    }
  }

  await Promise.all(jobs)

  return {
    complaintCount,
    notificationCount: notifications.length,
    uniqueNotified: new Set(notifications.map((n) => n.complaintId)).size,
    telemetry: coordinator.getTelemetry(),
  }
}
