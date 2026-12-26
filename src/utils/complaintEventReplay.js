/**
 * Deterministic Event-Sourced Complaint Replay & Drift Detection Engine (#517).
 *
 * Reconstructs complaint lifecycle state strictly from append-only audit events
 * (`issues/{id}/events`) and detects silent drift against materialized docs.
 */

export const TRACKED_REPLAY_FIELDS = Object.freeze([
  'status',
  'department',
  'assignedOfficerId',
  'escalationTier',
  'rejectionReason',
])

function toMillis(value) {
  if (value === null || value === undefined) return null
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (value instanceof Date) return value.getTime()
  if (typeof value === 'object' && typeof value.toMillis === 'function') return value.toMillis()
  if (typeof value === 'object' && typeof value.seconds === 'number') {
    return value.seconds * 1000 + Math.floor((value.nanoseconds || 0) / 1e6)
  }
  if (typeof value === 'string') {
    const ms = Date.parse(value)
    return Number.isFinite(ms) ? ms : null
  }
  return null
}

function normalizeEventType(event) {
  const raw = event?.type || event?.eventType || event?.action || ''
  return String(raw).trim().toUpperCase()
}

function getEventSequence(event) {
  const seq = event?.sequence ?? event?.seq
  return typeof seq === 'number' && Number.isFinite(seq) ? seq : null
}

function createInitialState() {
  return {
    status: 'Pending',
    department: null,
    assignedOfficerId: null,
    escalationTier: 0,
    rejectionReason: null,
  }
}

export function sortEventsDeterministically(events = []) {
  const safeList = Array.isArray(events) ? events.filter((e) => e && typeof e === 'object') : []
  const anomalies = []

  const sorted = [...safeList].sort((a, b) => {
    const seqA = getEventSequence(a)
    const seqB = getEventSequence(b)
    if (seqA !== null && seqB !== null && seqA !== seqB) {
      return seqA - seqB
    }
    if (seqA !== null && seqB === null) return -1
    if (seqA === null && seqB !== null) return 1

    const tsA = toMillis(a.createdAt ?? a.timestamp) ?? 0
    const tsB = toMillis(b.createdAt ?? b.timestamp) ?? 0
    if (tsA !== tsB) return tsA - tsB

    return String(a.eventHash || a.id || '').localeCompare(String(b.eventHash || b.id || ''))
  })

  // Detect out-of-order input and sequence gaps / duplicates.
  for (let i = 0; i < safeList.length; i += 1) {
    if (safeList[i] !== sorted[i]) {
      anomalies.push({ kind: 'out_of_order', message: 'Input events were reordered deterministically by sequence.' })
      break
    }
  }

  let prevSeq = null
  for (const ev of sorted) {
    const seq = getEventSequence(ev)
    if (seq === null) {
      anomalies.push({ kind: 'missing_sequence', eventId: ev.id || null })
      continue
    }
    if (prevSeq !== null) {
      if (seq === prevSeq) {
        anomalies.push({ kind: 'duplicate_sequence', sequence: seq, eventId: ev.id || null })
      } else if (seq > prevSeq + 1) {
        anomalies.push({ kind: 'sequence_gap', expected: prevSeq + 1, received: seq, eventId: ev.id || null })
      }
    }
    prevSeq = seq
  }

  return { sorted, anomalies }
}

export function applyComplaintEvent(state, event) {
  const next = { ...state }
  const type = normalizeEventType(event)
  const payload = event?.payload && typeof event.payload === 'object' ? event.payload : event

  switch (type) {
    case 'CREATED':
    case 'COMPLAINT_CREATED':
      if (payload.status) next.status = payload.status
      if (payload.department !== undefined) next.department = payload.department || null
      if (payload.assignedOfficerId !== undefined) next.assignedOfficerId = payload.assignedOfficerId || null
      if (typeof payload.escalationTier === 'number') next.escalationTier = payload.escalationTier
      next.rejectionReason = payload.rejectionReason || null
      return { state: next, known: true }

    case 'STATUS_CHANGED':
    case 'STATUS_UPDATED':
      if (payload.nextStatus || payload.status) {
        next.status = payload.nextStatus || payload.status
      }
      if (payload.rejectionReason !== undefined) {
        next.rejectionReason = payload.rejectionReason || null
      }
      return { state: next, known: true }

    case 'DEPARTMENT_CHANGED':
    case 'ROUTED':
      next.department = payload.department ?? payload.nextDepartment ?? next.department
      return { state: next, known: true }

    case 'ASSIGNED':
    case 'OFFICER_ASSIGNED':
      next.assignedOfficerId =
        payload.assignedOfficerId ?? payload.officerId ?? payload.assignedOfficerUid ?? next.assignedOfficerId
      if (payload.department !== undefined) {
        next.department = payload.department || null
      }
      if (payload.nextStatus || payload.status) {
        next.status = payload.nextStatus || payload.status
      } else if (next.status === 'Pending') {
        next.status = 'Assigned'
      }
      return { state: next, known: true }

    case 'UNASSIGNED':
      next.assignedOfficerId = null
      return { state: next, known: true }

    case 'ESCALATED':
    case 'SLA_ESCALATED': {
      const nextTier =
        typeof payload.escalationTier === 'number'
          ? payload.escalationTier
          : typeof payload.tier === 'number'
            ? payload.tier
            : next.escalationTier + 1
      next.escalationTier = nextTier
      if (payload.nextStatus || payload.status) {
        next.status = payload.nextStatus || payload.status
      }
      return { state: next, known: true }
    }

    case 'RESOLVED':
      next.status = 'Resolved'
      next.rejectionReason = null
      return { state: next, known: true }

    case 'REOPENED':
      next.status = 'Reopened'
      next.rejectionReason = null
      return { state: next, known: true }

    case 'REJECTED':
      next.status = 'Rejected'
      next.rejectionReason = payload.rejectionReason ?? payload.reason ?? next.rejectionReason
      return { state: next, known: true }

    default:
      return { state: next, known: false, unknownType: type || 'UNKNOWN' }
  }
}

export function replayComplaintState(events = [], options = {}) {
  const { upToSequence = null, upToTimestampMs = null } = options
  const { sorted, anomalies } = sortEventsDeterministically(events)
  const unknownEventTypes = []

  let state = createInitialState()
  let appliedCount = 0
  let lastSequence = 0
  let lastEventHash = null

  for (const event of sorted) {
    const seq = getEventSequence(event)
    if (upToSequence !== null && seq !== null && seq > upToSequence) {
      break
    }
    const evMs = toMillis(event.createdAt ?? event.timestamp)
    if (upToTimestampMs !== null && evMs !== null && evMs > upToTimestampMs) {
      break
    }

    const step = applyComplaintEvent(state, event)
    state = step.state
    appliedCount += 1
    if (seq !== null) lastSequence = seq
    if (event.eventHash) lastEventHash = event.eventHash
    if (!step.known) {
      unknownEventTypes.push(step.unknownType)
    }
  }

  return {
    state,
    appliedCount,
    lastSequence,
    lastEventHash,
    anomalies,
    unknownEventTypes,
  }
}

export function detectComplaintStateDrift(currentDoc, replayedState, options = {}) {
  const fields = Array.isArray(options.fields) ? options.fields : TRACKED_REPLAY_FIELDS
  const docObj = currentDoc && typeof currentDoc === 'object' ? currentDoc : {}
  const replayObj = replayedState && typeof replayedState === 'object' ? replayedState : {}
  const diffs = []

  for (const field of fields) {
    const materialized =
      field === 'escalationTier'
        ? Number(docObj[field] ?? 0)
        : field === 'assignedOfficerId'
          ? (docObj.assignedOfficerId ?? docObj.assignedOfficerUid ?? null)
          : (docObj[field] ?? null)

    const replayed =
      field === 'escalationTier'
        ? Number(replayObj[field] ?? 0)
        : (replayObj[field] ?? null)

    if (materialized !== replayed) {
      diffs.push({ field, materialized, replayed })
    }
  }

  return {
    hasDrift: diffs.length > 0,
    diffs,
    checkedFields: [...fields],
  }
}
