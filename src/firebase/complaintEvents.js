import { collection, addDoc, doc, serverTimestamp } from 'firebase/firestore'
import { db } from './services'

export const GENESIS_AUDIT_HASH = '0'.repeat(64)

export function sortEvents(list) {
  if (!Array.isArray(list)) return []
  const getMillis = (val) => {
    if (!val) return 0
    if (typeof val.toMillis === 'function') return val.toMillis()
    if (typeof val.toDate === 'function') {
      const d = val.toDate()
      return d instanceof Date && !isNaN(d.getTime()) ? d.getTime() : 0
    }
    if (val instanceof Date) return isNaN(val.getTime()) ? 0 : val.getTime()
    if (typeof val.seconds === 'number') return val.seconds * 1000
    if (typeof val === 'number') return isNaN(val) ? 0 : val
    const parsed = new Date(val).getTime()
    return isNaN(parsed) ? 0 : parsed
  }
  return [...list].sort((a, b) => getMillis(a?.timestamp) - getMillis(b?.timestamp))
}

export function formatEventDate(ts) {
  if (!ts) return ''
  let date = null
  if (typeof ts?.toDate === 'function') {
    date = ts.toDate()
  } else if (ts instanceof Date) {
    date = ts
  } else if (typeof ts?.seconds === 'number') {
    date = new Date(ts.seconds * 1000)
  } else if (typeof ts === 'number' || typeof ts === 'string') {
    const d = new Date(ts)
    if (!isNaN(d.getTime())) date = d
  }
  if (!date || isNaN(date.getTime())) return ''
  return date.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  })
}

/**
 * Produces a deterministic canonical string for SHA-256 audit event hashing.
 */
export function canonicalAuditPayload({
  sequence,
  prevHash,
  actorUid = null,
  action = '',
  previousStatus = null,
  newStatus = null,
  remarks = '',
}) {
  return JSON.stringify({
    sequence: Number(sequence),
    prevHash: String(prevHash || GENESIS_AUDIT_HASH),
    actorUid: actorUid ?? null,
    action: String(action || ''),
    previousStatus: previousStatus ?? null,
    newStatus: newStatus ?? null,
    remarks: String(remarks || ''),
  })
}

/**
 * Computes lowercase hex SHA-256 digest using Web Crypto API (browser/Node 18+),
 * with a fallback to Node's built-in `crypto` module.
 */
export async function computeSha256Hex(input) {
  const text = String(input ?? '')
  if (globalThis.crypto?.subtle) {
    const encoded = new TextEncoder().encode(text)
    const digest = await globalThis.crypto.subtle.digest('SHA-256', encoded)
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('')
  }

  const nodeCrypto = await import('node:crypto')
  return nodeCrypto.createHash('sha256').update(text, 'utf8').digest('hex')
}

export async function computeAuditEventHash(eventFields) {
  return computeSha256Hex(canonicalAuditPayload(eventFields))
}

export function buildComplaintEvent({
  timestamp = null,
  actorUid = null,
  action,
  previousStatus = null,
  newStatus = null,
  remarks = '',
  sequence = undefined,
  prevHash = undefined,
  eventHash = undefined,
}) {
  const base = {
    timestamp: timestamp || serverTimestamp(),
    actorUid: actorUid ?? null,
    action,
    previousStatus: previousStatus ?? null,
    newStatus: newStatus ?? null,
    remarks: remarks || '',
  }

  if (sequence !== undefined && prevHash !== undefined && eventHash !== undefined) {
    base.sequence = sequence
    base.prevHash = prevHash
    base.eventHash = eventHash
  }

  return base
}

/**
 * Builds a tamper-evident hash-chained audit event document.
 */
export async function buildChainedComplaintEvent({
  sequence,
  prevHash = GENESIS_AUDIT_HASH,
  timestamp = null,
  actorUid = null,
  action,
  previousStatus = null,
  newStatus = null,
  remarks = '',
}) {
  const eventHash = await computeAuditEventHash({
    sequence,
    prevHash,
    actorUid,
    action,
    previousStatus,
    newStatus,
    remarks,
  })

  return buildComplaintEvent({
    timestamp,
    actorUid,
    action,
    previousStatus,
    newStatus,
    remarks,
    sequence,
    prevHash,
    eventHash,
  })
}

/**
 * Computes the next chained event and stages it in a Firestore transaction,
 * returning the new `auditEventCount` and `auditChainHeadHash` for the parent issue.
 */
export async function stageChainedComplaintEvent(
  transaction,
  firestoreDb,
  issueId,
  complaintData = {},
  eventFields = {},
  extraFields = {}
) {
  const currentCount =
    typeof complaintData?.auditEventCount === 'number' && Number.isInteger(complaintData.auditEventCount)
      ? complaintData.auditEventCount
      : 0
  const prevHash =
    typeof complaintData?.auditChainHeadHash === 'string' &&
    /^[0-9a-f]{64}$/.test(complaintData.auditChainHeadHash)
      ? complaintData.auditChainHeadHash
      : GENESIS_AUDIT_HASH

  const sequence = currentCount + 1
  const eventData = await buildChainedComplaintEvent({
    ...eventFields,
    sequence,
    prevHash,
  })
  const fullEventData = { ...eventData, ...extraFields }

  const eventRef = doc(collection(firestoreDb, `issues/${issueId}/events`))
  transaction.set(eventRef, fullEventData)

  return {
    eventRef,
    eventData: fullEventData,
    auditEventCount: sequence,
    auditChainHeadHash: eventData.eventHash,
  }
}

/**
 * Verifies cryptographic hash-chain integrity across an issue's audit events.
 * Gracefully handles legacy unchained events while detecting any modified field,
 * reordered sequence, deleted middle event, or head-hash mismatch.
 */
export async function verifyAuditChain(events = [], complaintOrHeadHash = null) {
  const expectedHeadHash =
    typeof complaintOrHeadHash === 'string'
      ? complaintOrHeadHash
      : complaintOrHeadHash?.auditChainHeadHash || null
  const expectedEventCount =
    complaintOrHeadHash && typeof complaintOrHeadHash === 'object' &&
    Number.isInteger(complaintOrHeadHash.auditEventCount)
      ? complaintOrHeadHash.auditEventCount
      : null

  if (!Array.isArray(events) || events.length === 0) {
    const missingExpectedEvents = expectedEventCount !== null && expectedEventCount > 0
    const nonGenesisHeadWithoutEvents =
      expectedHeadHash && expectedHeadHash !== GENESIS_AUDIT_HASH
    const errors = []
    if (missingExpectedEvents) {
      errors.push(`Missing audit events: complaint metadata expects ${expectedEventCount}, found 0`)
    } else if (nonGenesisHeadWithoutEvents) {
      errors.push('Chain head exists but no audit events were found')
    }
    return {
      valid: errors.length === 0,
      status: errors.length > 0 ? 'tampered' : 'empty',
      verifiedCount: 0,
      legacyCount: 0,
      headHash: GENESIS_AUDIT_HASH,
      expectedHeadHash,
      expectedEventCount,
      brokenAtIndex: errors.length > 0 ? 0 : null,
      errors,
    }
  }

  const legacyEvents = events.filter(
    (e) => typeof e?.sequence !== 'number' || typeof e?.eventHash !== 'string'
  )
  const chainedEvents = events.filter(
    (e) => typeof e?.sequence === 'number' && typeof e?.eventHash === 'string'
  )

  if (chainedEvents.length === 0) {
    return {
      valid: true,
      status: 'legacy',
      verifiedCount: 0,
      legacyCount: legacyEvents.length,
      headHash: expectedHeadHash || null,
      errors: [],
    }
  }

  const errors = []
  let brokenAtIndex = null
  let expectedSeq = 1
  let expectedPrevHash = GENESIS_AUDIT_HASH
  let lastHash = GENESIS_AUDIT_HASH

  for (let i = 0; i < chainedEvents.length; i++) {
    const evt = chainedEvents[i]

    if (evt.sequence !== expectedSeq) {
      if (brokenAtIndex === null) brokenAtIndex = i
      errors.push(
        `Sequence mismatch at index ${i}: expected ${expectedSeq}, found ${evt.sequence}`
      )
    }

    if (evt.prevHash !== expectedPrevHash) {
      if (brokenAtIndex === null) brokenAtIndex = i
      errors.push(
        `Previous hash link broken at sequence ${evt.sequence}`
      )
    }

    const recomputedHash = await computeAuditEventHash({
      sequence: evt.sequence,
      prevHash: evt.prevHash,
      actorUid: evt.actorUid ?? null,
      action: evt.action ?? '',
      previousStatus: evt.previousStatus ?? null,
      newStatus: evt.newStatus ?? null,
      remarks: evt.remarks ?? '',
    })

    if (evt.eventHash !== recomputedHash) {
      if (brokenAtIndex === null) brokenAtIndex = i
      errors.push(
        `Payload hash mismatch at sequence ${evt.sequence}: event may have been tampered with`
      )
    }

    expectedSeq = evt.sequence + 1
    expectedPrevHash = evt.eventHash
    lastHash = evt.eventHash
  }

  if (expectedEventCount !== null && chainedEvents.length !== expectedEventCount) {
    if (brokenAtIndex === null) {
      brokenAtIndex = Math.min(chainedEvents.length, expectedEventCount)
    }
    errors.push(
      `Event count mismatch: expected ${expectedEventCount}, found ${chainedEvents.length}`
    )
  }

  if (expectedHeadHash && lastHash !== expectedHeadHash) {
    if (brokenAtIndex === null) brokenAtIndex = Math.max(0, chainedEvents.length - 1)
    errors.push(
      `Chain head hash mismatch: expected ${expectedHeadHash}, computed ${lastHash}`
    )
  }

  return {
    valid: errors.length === 0,
    status: errors.length === 0 ? 'verified' : 'tampered',
    verifiedCount: chainedEvents.length,
    legacyCount: legacyEvents.length,
    headHash: lastHash,
    expectedHeadHash: expectedHeadHash || null,
    expectedEventCount,
    brokenAtIndex,
    errors,
  }
}

export function buildAuditIntegrityProof(complaint = null, events = [], verification = null) {
  return {
    complaintId: complaint?.complaintId || complaint?.id || null,
    verifiedAt: new Date().toISOString(),
    status: verification?.status || 'unknown',
    valid: Boolean(verification?.valid),
    verifiedCount: verification?.verifiedCount ?? 0,
    legacyCount: verification?.legacyCount ?? 0,
    headHash: verification?.headHash ?? null,
    expectedHeadHash: complaint?.auditChainHeadHash ?? null,
    brokenAtIndex: verification?.brokenAtIndex ?? null,
    errors: verification?.errors ?? [],
    eventCount: Array.isArray(events) ? events.length : 0,
  }
}

export async function logComplaintEvent(issueId, eventFields) {
  const eventData = buildComplaintEvent(eventFields)
  return await addDoc(collection(db, `issues/${issueId}/events`), eventData)
}

export function addComplaintEventToBatch(batch, issueId, eventFields, customDb = db) {
  const eventRef = doc(collection(customDb, `issues/${issueId}/events`))
  const eventData = buildComplaintEvent(eventFields)
  batch.set(eventRef, eventData)
  return eventRef
}


// Issue #367 public name; retain verifyAuditChain for existing callers.
export const verifyComplaintAuditChain = verifyAuditChain
