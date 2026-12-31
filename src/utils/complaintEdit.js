const FIELD_LIMITS = {
  title: { min: 3, max: 200 },
  description: { min: 10, max: 2000 },
  address: { min: 5, max: 300 },
}

export function getComplaintEditError(input = {}) {
  if (!input || typeof input !== 'object') {
    return 'Please enter a complaint title'
  }
  const { title, description, address } = input
  for (const [field, value] of Object.entries({ title, description, address })) {
    if (typeof value !== 'string' || !value.trim()) {
      return `Please enter a complaint ${field}`
    }
    const trimmed = value.trim()
    const { min, max } = FIELD_LIMITS[field]
    if (trimmed.length < min) {
      return `Complaint ${field} must be at least ${min} characters`
    }
    if (trimmed.length > max) {
      return `Complaint ${field} must not exceed ${max} characters`
    }
  }
  return null
}

/**
 * Computes minimal trimmed dirty-field patch between original and edited complaint objects.
 */
export function getChangedComplaintFields(original = {}, edited = {}) {
  const patch = {}
  const changedFields = []
  const orig = original && typeof original === 'object' ? original : {}
  const next = edited && typeof edited === 'object' ? edited : {}

  for (const field of Object.keys(FIELD_LIMITS)) {
    if (!Object.hasOwn(next, field)) continue
    const prevVal = typeof orig[field] === 'string' ? orig[field].trim() : ''
    const nextVal = typeof next[field] === 'string' ? next[field].trim() : ''
    if (prevVal !== nextVal) {
      patch[field] = nextVal
      changedFields.push(field)
    }
  }

  return {
    changed: changedFields.length > 0,
    patch,
    changedFields,
  }
}
