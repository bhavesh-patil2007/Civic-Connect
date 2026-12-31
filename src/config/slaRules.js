import { Timestamp } from 'firebase/firestore'

export const SLA_CATEGORY_RULES = Object.freeze({
  'Potholes & Road Damage': { targetHours: 168, department: 'Roads' },
  'Streetlight Issues': { targetHours: 24, department: 'Electricity' },
  'Water Leakage': { targetHours: 24, department: 'Water' },
  'Garbage & Sanitation': { targetHours: 48, department: 'Sanitation' },
  'Noise Pollution': { targetHours: 24, department: 'Public Safety' },
  'Illegal Construction': { targetHours: 48, department: 'Public Safety' },
  'Traffic Issues': { targetHours: 24, department: 'Public Safety' },
  Other: { targetHours: 48, department: 'Sanitation' },
})

export const DEFAULT_SLA_TARGET_HOURS = 48

const NORMALIZED_RULES = Object.entries(SLA_CATEGORY_RULES).reduce((acc, [key, rule]) => {
  acc[key.toLowerCase()] = rule
  return acc
}, {})

export function getSlaRuleForCategory(category, department = '') {
  if (category && typeof category === 'string') {
    const matched = NORMALIZED_RULES[category.trim().toLowerCase()]
    if (matched) return matched
  }
  return {
    targetHours: DEFAULT_SLA_TARGET_HOURS,
    department: department || 'General Municipal Operations',
  }
}

export function getSlaHoursForCategory(category, department = '', slaMultiplier = 1.0) {
  const baseHours = getSlaRuleForCategory(category, department).targetHours
  const safeMult = Math.min(2.0, Math.max(0.25, Number(slaMultiplier) || 1.0))
  return Math.max(1, Math.round(baseHours * safeMult))
}

/**
 * Computes the Firestore Timestamp `slaDeadline` at ticket creation,
 * applying any active seasonal `slaMultiplier`.
 */
export function computeSlaDeadlineTimestamp(
  category,
  department = '',
  createdAt = new Date(),
  { slaMultiplier = 1.0 } = {}
) {
  const hours = getSlaHoursForCategory(category, department, slaMultiplier)
  const baseDate = createdAt instanceof Date ? createdAt : new Date(createdAt)
  return Timestamp.fromDate(new Date(baseDate.getTime() + hours * 3600000))
}

/**
 * Auto-elevates priority to `Urgent` if `category` is in the active seasonal `priorityCategories`.
 */
export function resolveSeasonalPriority({
  category,
  basePriority = 'Medium',
  seasonalMode = null,
}) {
  if (!seasonalMode || seasonalMode.mode === 'normal') {
    return basePriority || 'Medium'
  }
  const list = Array.isArray(seasonalMode.priorityCategories)
    ? seasonalMode.priorityCategories.map((c) => String(c).trim().toLowerCase())
    : []
  if (category && list.includes(String(category).trim().toLowerCase())) {
    return 'Urgent'
  }
  return basePriority || 'Medium'
}

/**
 * Formats a compact SLA countdown badge state (`{ overdue, text }`) for admin tables.
 * Returns `null` when a complaint has no SLA deadline or is already terminal.
 */
export function formatCompactSlaCountdown(complaint, nowMs = Date.now()) {
  if (!complaint || typeof complaint !== 'object') return null
  if (['Resolved', 'Rejected', 'Merged - Duplicate'].includes(complaint.status)) return null

  const raw = complaint.slaDeadline
  if (!raw) return null
  const deadlineMs =
    typeof raw === 'number'
      ? raw
      : typeof raw?.toMillis === 'function'
        ? raw.toMillis()
        : typeof raw?.seconds === 'number'
          ? raw.seconds * 1000
          : Date.parse(String(raw))

  if (!Number.isFinite(deadlineMs)) return null

  const diffMs = deadlineMs - nowMs
  const overdue = diffMs < 0
  const absMinutes = Math.floor(Math.abs(diffMs) / 60_000)
  const hours = Math.floor(absMinutes / 60)
  const mins = absMinutes % 60
  const label = hours > 0 ? `${hours}h ${mins}m` : `${mins}m`

  return {
    overdue,
    text: overdue ? `${label} overdue` : `${label} left`,
  }
}
