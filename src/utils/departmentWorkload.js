import { parseTimestamp } from './sla'
import { DEPARTMENT_CONFIG, normalizeDepartmentKey, DEPARTMENT_KEYS } from './departmentCrests'

export const OPEN_TICKET_STATUSES = ['Pending', 'In Progress', 'Reopened']
const configuredThreshold = Number(import.meta.env.VITE_DEPARTMENT_WORKLOAD_THRESHOLD)
export const DEPARTMENT_WORKLOAD_THRESHOLD = Number.isFinite(configuredThreshold) && configuredThreshold > 0 ? configuredThreshold : 20

export const SEVERITY_WEIGHTS = {
  Urgent: 5,
  High: 3,
  Medium: 2,
  Low: 1,
}

export function getComplaintWorkloadPoints(complaint, nowMs = Date.now()) {
  const severity =
    complaint?.severity ||
    complaint?.priority ||
    complaint?.triageResult?.severity ||
    'Medium'

  const severityPoints = SEVERITY_WEIGHTS[severity] || SEVERITY_WEIGHTS.Medium
  const createdMs = parseTimestamp(complaint?.createdAt)
  const ageHours = createdMs
    ? Math.max(0, nowMs - createdMs) / 3600000
    : 0

  const agePoints = Math.min(3, Math.floor(ageHours / 24))

  return {
    severityPoints,
    agePoints,
    ageHours,
    totalPoints: severityPoints + agePoints,
  }
}

export function getDepartmentWorkload(
  complaints = [],
  { threshold = DEPARTMENT_WORKLOAD_THRESHOLD, nowMs = Date.now() } = {}
) {
  const departments = new Map()

  for (const complaint of complaints) {
    if (!OPEN_TICKET_STATUSES.includes(complaint?.status)) continue
    if (typeof complaint.department !== 'string' || !complaint.department.trim()) continue

    const department = complaint.department.trim()
    const points = getComplaintWorkloadPoints(complaint, nowMs)
    const current = departments.get(department) || {
      department,
      count: 0,
      workloadScore: 0,
      highSeverityCount: 0,
      agingCount: 0,
    }

    current.count += 1
    current.workloadScore += points.totalPoints
    if (points.severityPoints >= SEVERITY_WEIGHTS.High) current.highSeverityCount += 1
    if (points.ageHours >= 24) current.agingCount += 1

    departments.set(department, current)
  }

  return [...departments.values()]
    .map((department) => ({
      ...department,
      workloadScore: Math.round(department.workloadScore * 10) / 10,
      isOverCapacity: department.count > threshold,
      isHighRisk: department.workloadScore > threshold * 3,
    }))
    .sort(
      (a, b) =>
        b.workloadScore - a.workloadScore ||
        b.count - a.count ||
        a.department.localeCompare(b.department)
    )
}

export function getDepartmentRecommendation(category, workload = [], threshold = DEPARTMENT_WORKLOAD_THRESHOLD) {
  const key = normalizeDepartmentKey('', category)
  if (!key || key === DEPARTMENT_KEYS.UNASSIGNED) return null

  const config = DEPARTMENT_CONFIG[key]
  if (!config) return null

  const department = config.shortName
  const current = workload.find(
    (item) => item.department.toLowerCase() === department.toLowerCase()
  )

  return {
    department,
    count: current?.count || 0,
    workloadScore: current?.workloadScore || 0,
    isOverCapacity: (current?.count || 0) > threshold,
    reason: current?.count > threshold
      ? 'Category match; department is above its workload threshold.'
      : 'Recommended from the complaint category.',
  }
}

// Generates deterministic resource allocation recommendations by department and ward.
export function getResourceAllocationRecommendations(
  complaints = [],
  availableResources = [],
  { nowMs = Date.now() } = {}
) {
  const demandGroups = new Map()
  const capacities = new Map()

  for (const resource of availableResources) {
    const department = String(resource?.department || '').trim()
    const available = Number(
      resource?.available ?? resource?.availableResources ?? resource?.count
    )

    if (!department || !Number.isFinite(available) || available < 0) continue

    capacities.set(
      department.toLowerCase(),
      Math.floor(available)
    )
  }

  for (const complaint of complaints) {
    if (!OPEN_TICKET_STATUSES.includes(complaint?.status)) continue

    const department = String(complaint?.department || '').trim()
    if (!department) continue

    const ward = String(
      complaint?.wardName || complaint?.ward || complaint?.wardId || 'Unassigned'
    ).trim() || 'Unassigned'

    const key = `${department.toLowerCase()}::${ward.toLowerCase()}`
    const points = getComplaintWorkloadPoints(complaint, nowMs)

    const current = demandGroups.get(key) || {
      department,
      ward,
      complaintCount: 0,
      demandScore: 0,
      urgentCount: 0,
      highPriorityCount: 0,
    }

    current.complaintCount += 1
    current.demandScore += points.totalPoints

    if (points.severityPoints >= SEVERITY_WEIGHTS.Urgent) {
      current.urgentCount += 1
    } else if (points.severityPoints >= SEVERITY_WEIGHTS.High) {
      current.highPriorityCount += 1
    }

    demandGroups.set(key, current)
  }

  const recommendations = []

  const departments = new Map()
  for (const group of demandGroups.values()) {
    const key = group.department.toLowerCase()
    if (!departments.has(key)) departments.set(key, [])
    departments.get(key).push(group)
  }

  for (const [departmentKey, groups] of departments) {
    const available = capacities.get(departmentKey) || 0
    const totalDemand = groups.reduce((sum, group) => sum + group.demandScore, 0)

    const allocations = groups.map((group) => {
      const exact = totalDemand > 0
        ? (group.demandScore / totalDemand) * available
        : 0

      return {
        ...group,
        recommendedResources: Math.floor(exact),
        remainder: exact - Math.floor(exact),
      }
    })

    let remaining = available - allocations.reduce(
      (sum, item) => sum + item.recommendedResources,
      0
    )

    const ranked = [...allocations].sort(
      (a, b) =>
        b.remainder - a.remainder ||
        b.demandScore - a.demandScore ||
        a.ward.localeCompare(b.ward)
    )

    for (const item of ranked) {
      if (remaining <= 0) break
      item.recommendedResources += 1
      remaining -= 1
    }

    for (const item of allocations) {
      recommendations.push({
        department: item.department,
        ward: item.ward,
        complaintCount: item.complaintCount,
        demandScore: Math.round(item.demandScore * 10) / 10,
        urgentCount: item.urgentCount,
        highPriorityCount: item.highPriorityCount,
        availableDepartmentResources: available,
        recommendedResources: item.recommendedResources,
        reason: `${item.complaintCount} open complaints; demand score ${Math.round(item.demandScore * 10) / 10}, including ${item.urgentCount} urgent and ${item.highPriorityCount} high-priority complaints.`,
      })
    }
  }

  return recommendations.sort(
    (a, b) =>
      b.demandScore - a.demandScore ||
      a.department.localeCompare(b.department) ||
      a.ward.localeCompare(b.ward)
  )
}

// Validates whether a field officer can receive a complaint without dispatching it.
export function validateWorkerAssignmentEligibility(
  worker,
  complaintDepartment,
  { maxWorkload } = {}
) {
  const reasons = []

  if (!worker || typeof worker !== 'object' || Array.isArray(worker)) {
    return {
      eligible: false,
      reasons: [{ code: 'INVALID_WORKER', message: 'Worker record is missing or invalid.' }],
    }
  }

  const workerDepartment = String(worker.department || '').trim().toLowerCase()
  const requiredDepartment = String(complaintDepartment || '').trim().toLowerCase()

  if (!workerDepartment || !requiredDepartment) {
    reasons.push({
      code: 'MISSING_DEPARTMENT',
      message: 'Worker or complaint department is missing.',
    })
  } else if (workerDepartment !== requiredDepartment) {
    reasons.push({
      code: 'DEPARTMENT_MISMATCH',
      message: 'Worker department does not match the complaint department.',
    })
  }

  if (
    worker.active === false ||
    ['inactive', 'disabled', 'suspended'].includes(
      String(worker.status || '').trim().toLowerCase()
    )
  ) {
    reasons.push({
      code: 'WORKER_INACTIVE',
      message: 'Worker is not active.',
    })
  }

  if (
    worker.available === false ||
    ['unavailable', 'off-duty', 'on-leave'].includes(
      String(worker.availability || '').trim().toLowerCase()
    )
  ) {
    reasons.push({
      code: 'WORKER_UNAVAILABLE',
      message: 'Worker is currently unavailable.',
    })
  }

  const currentWorkload = Number(worker.activeComplaints ?? worker.activeCount ?? 0)
  const configuredLimit = maxWorkload ?? worker.maxCapacity ?? worker.capacity

  if (!Number.isFinite(currentWorkload) || currentWorkload < 0) {
    reasons.push({
      code: 'INVALID_WORKLOAD',
      message: 'Worker workload is invalid.',
    })
  } else if (configuredLimit !== undefined && configuredLimit !== null) {
    const limit = Number(configuredLimit)

    if (!Number.isFinite(limit) || limit < 0) {
      reasons.push({
        code: 'INVALID_WORKLOAD_LIMIT',
        message: 'Worker workload limit is invalid.',
      })
    } else if (currentWorkload >= limit) {
      reasons.push({
        code: 'WORKLOAD_LIMIT_REACHED',
        message: 'Worker has reached the maximum workload.',
      })
    }
  }

  return {
    eligible: reasons.length === 0,
    reasons,
  }
}

function getOfficerLoad(officer) {
  const raw = Number(officer?.activeComplaints ?? officer?.activeCount ?? 0)
  return Number.isFinite(raw) && raw > 0 ? raw : 0
}

function getOfficerCapacity(officer, fallbackCapacity = 10) {
  const raw = officer?.maxCapacity ?? officer?.capacity
  if (raw === undefined || raw === null) return fallbackCapacity
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0
}

function computeGini(values = []) {
  const nums = values.filter((v) => Number.isFinite(v) && v >= 0).sort((a, b) => a - b)
  if (nums.length <= 1) return 0
  const total = nums.reduce((s, v) => s + v, 0)
  if (total === 0) return 0
  let weightedSum = 0
  for (let i = 0; i < nums.length; i += 1) {
    weightedSum += (i + 1) * nums[i]
  }
  const gini = (2 * weightedSum) / (nums.length * total) - (nums.length + 1) / nums.length
  return Number(Math.max(0, Math.min(1, gini)).toFixed(4))
}

/**
 * Computes utilization ratios and Gini imbalance index across officers.
 */
export function computeWorkloadImbalanceMetrics(officers = [], { defaultCapacity = 10 } = {}) {
  const list = Array.isArray(officers) ? officers.filter((o) => o && typeof o === 'object') : []
  const snapshot = list.map((officer) => {
    const id = officer.id || officer.uid || officer.officerId || ''
    const load = getOfficerLoad(officer)
    const maxCapacity = getOfficerCapacity(officer, defaultCapacity)
    const utilization = maxCapacity > 0 ? load / maxCapacity : load > 0 ? 1 : 0
    return {
      id,
      department: String(officer.department || '').trim(),
      available: officer.available !== false,
      load,
      maxCapacity,
      utilization: Number(utilization.toFixed(4)),
    }
  })

  const totalLoad = snapshot.reduce((s, o) => s + o.load, 0)
  const totalCapacity = snapshot.reduce((s, o) => s + o.maxCapacity, 0)
  const meanUtilization =
    snapshot.length > 0
      ? Number((snapshot.reduce((s, o) => s + o.utilization, 0) / snapshot.length).toFixed(4))
      : 0

  return {
    officerCount: snapshot.length,
    totalLoad,
    totalCapacity,
    meanUtilization,
    giniIndex: computeGini(snapshot.map((o) => o.utilization)),
    officers: snapshot,
  }
}

function getUrgencyWeight(complaint) {
  const priority = String(complaint?.priority || '').toLowerCase()
  if (priority === 'critical' || priority === 'urgent' || complaint?.isEscalated) return 3
  if (priority === 'high') return 2
  return 1
}

/**
 * Produces a deterministic, dry-run rebalancing plan honoring department scope,
 * officer availability, and strict per-officer `maxCapacity` caps.
 */
export function planDepartmentWorkloadRebalance(
  officers = [],
  complaints = [],
  { defaultCapacity = 10 } = {}
) {
  const beforeMetrics = computeWorkloadImbalanceMetrics(officers, { defaultCapacity })
  const stateById = new Map()
  for (const item of beforeMetrics.officers) {
    stateById.set(item.id, { ...item })
  }

  const orderedComplaints = (Array.isArray(complaints) ? complaints : [])
    .filter((c) => c && typeof c === 'object' && c.id)
    .map((c) => ({ ...c }))
    .sort((a, b) => {
      const urgDiff = getUrgencyWeight(b) - getUrgencyWeight(a)
      if (urgDiff !== 0) return urgDiff
      return String(a.id).localeCompare(String(b.id))
    })

  const proposals = []
  const overflow = []

  const getEligibleTargets = (department) => {
    const deptKey = String(department || '').trim().toLowerCase()
    return Array.from(stateById.values()).filter((o) => {
      if (!o.available) return false
      if (o.maxCapacity <= 0 || o.load >= o.maxCapacity) return false
      if (deptKey && o.department.toLowerCase() !== deptKey) return false
      return true
    })
  }

  for (const complaint of orderedComplaints) {
    const currentId = complaint.assignedOfficerId || complaint.assignedOfficerUid || null
    const current = currentId ? stateById.get(currentId) : null
    const dept = complaint.department || current?.department || ''
    const candidates = getEligibleTargets(dept)

    if (candidates.length === 0) {
      if (!current || current.load > current.maxCapacity || !current.available) {
        overflow.push({
          complaintId: complaint.id,
          department: dept,
          reason: 'NO_AVAILABLE_CAPACITY',
        })
      }
      continue
    }

    candidates.sort((a, b) => {
      const nextUtilA = (a.load + 1) / a.maxCapacity
      const nextUtilB = (b.load + 1) / b.maxCapacity
      if (nextUtilA !== nextUtilB) return nextUtilA - nextUtilB
      if (a.load !== b.load) return a.load - b.load
      return String(a.id).localeCompare(String(b.id))
    })

    const target = candidates[0]

    // Unassigned complaint: assign directly to least-utilized eligible officer.
    if (!current) {
      target.load += 1
      target.utilization = Number((target.load / target.maxCapacity).toFixed(4))
      proposals.push({
        complaintId: complaint.id,
        department: dept,
        fromOfficerId: null,
        toOfficerId: target.id,
        reason: 'ASSIGN_TO_LEAST_LOADED',
      })
      continue
    }

    // Rebalance only when moving strictly improves balance or relieves over-capacity / unavailable officer.
    const currentIsOverloaded = !current.available || current.load > current.maxCapacity
    const currentUtil = current.maxCapacity > 0 ? current.load / current.maxCapacity : 1
    const projectedTargetUtil = (target.load + 1) / target.maxCapacity

    if (target.id !== current.id && (currentIsOverloaded || projectedTargetUtil < currentUtil)) {
      current.load = Math.max(0, current.load - 1)
      current.utilization = current.maxCapacity > 0 ? Number((current.load / current.maxCapacity).toFixed(4)) : 0
      target.load += 1
      target.utilization = Number((target.load / target.maxCapacity).toFixed(4))
      proposals.push({
        complaintId: complaint.id,
        department: dept,
        fromOfficerId: current.id,
        toOfficerId: target.id,
        reason: currentIsOverloaded ? 'RELIEVE_OVERCAPACITY' : 'REDUCE_IMBALANCE',
      })
    }
  }

  const afterOfficers = Array.from(stateById.values()).map((o) => ({
    ...o,
    activeComplaints: o.load,
  }))
  const afterMetrics = computeWorkloadImbalanceMetrics(afterOfficers, { defaultCapacity })

  return {
    proposals,
    overflow,
    beforeMetrics,
    afterMetrics,
  }
}
