/**
 * Deterministic idempotency and optimistic concurrency control helpers
 * for offline-to-online complaint mutations.
 */

export function generateIdempotencyKey(localId, operationType = 'create') {
  const normalizedId = String(localId || '').trim()
  const normalizedOp = String(operationType || 'create').trim().toLowerCase()
  const input = `${normalizedId}:${normalizedOp}`

  // Deterministic FNV-1a 64-bit-equivalent hex pair for synchronous key generation
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b9
  for (let i = 0; i < input.length; i += 1) {
    const ch = input.charCodeAt(i)
    h1 ^= ch
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= ch + i
    h2 = Math.imul(h2, 0x85ebca6b)
  }
  const p1 = (h1 >>> 0).toString(16).padStart(8, '0')
  const p2 = (h2 >>> 0).toString(16).padStart(8, '0')
  return `idem-${normalizedOp}-${p1}${p2}`
}

export function assertExpectedVersion(serverDoc, expectedVersion) {
  const serverVersion = Number(serverDoc?.version ?? 1)
  const targetVersion = Number(expectedVersion ?? 1)
  if (serverVersion !== targetVersion) {
    const err = new Error(
      `Version conflict: expected v${targetVersion}, but server is at v${serverVersion}.`
    )
    err.code = 'VERSION_CONFLICT'
    err.expectedVersion = targetVersion
    err.serverVersion = serverVersion
    err.serverSnapshot = serverDoc ? { ...serverDoc } : null
    throw err
  }
}

export function applyOptimisticMutation(
  serverDoc,
  mutation = {},
  { expectedVersion = 1, idempotencyKey = null } = {}
) {
  const existingKeys = Array.isArray(serverDoc?.appliedIdempotencyKeys)
    ? serverDoc.appliedIdempotencyKeys
    : []

  if (idempotencyKey && existingKeys.includes(idempotencyKey)) {
    return {
      applied: false,
      idempotentReplay: true,
      document: serverDoc,
    }
  }

  assertExpectedVersion(serverDoc, expectedVersion)

  const currentVersion = Number(serverDoc?.version ?? 1)
  const nextKeys = idempotencyKey
    ? [...existingKeys, idempotencyKey].slice(-20)
    : existingKeys

  return {
    applied: true,
    idempotentReplay: false,
    document: {
      ...serverDoc,
      ...mutation,
      version: currentVersion + 1,
      appliedIdempotencyKeys: nextKeys,
    },
  }
}
