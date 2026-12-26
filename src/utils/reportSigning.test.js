import { describe, expect, it } from 'vitest'
import {
  canonicalizeReportPayload,
  computeReportDigest,
  generateSigningKeyPair,
  createSignedReportEnvelope,
  verifySignedReportEnvelope,
} from './reportSigning'

describe('reportSigning (#519)', () => {
  it('produces identical canonical serialization and SHA-256 digests regardless of key order', async () => {
    const a = { ward: 'WARD-01', resolved: 42, meta: { b: 2, a: 1 } }
    const b = { meta: { a: 1, b: 2 }, resolved: 42, ward: 'WARD-01' }

    expect(canonicalizeReportPayload(a)).toBe(canonicalizeReportPayload(b))
    expect(await computeReportDigest(a)).toBe(await computeReportDigest(b))
  })

  it('signs and verifies an accountability report envelope offline using JWK keyring', async () => {
    const kp = await generateSigningKeyPair('civic-2026-q4')
    const payload = {
      reportType: 'ward-scorecard',
      wardId: 'WARD-01',
      totalComplaints: 120,
      resolvedCount: 108,
    }

    const envelope = await createSignedReportEnvelope({
      payload,
      privateKey: kp.privateKey,
      kid: kp.kid,
      issuedAt: '2026-12-27T00:00:00.000Z',
    })

    const keyRing = { [kp.kid]: kp.publicJwk }
    const verification = await verifySignedReportEnvelope(envelope, keyRing)
    expect(verification.valid).toBe(true)
    expect(verification.kid).toBe('civic-2026-q4')
    expect(verification.digest).toBe(envelope.digest)
  })

  it('rejects a 1-byte tampered payload cleanly', async () => {
    const kp = await generateSigningKeyPair('civic-2026-q4')
    const envelope = await createSignedReportEnvelope({
      payload: { wardId: 'WARD-01', resolvedCount: 108 },
      privateKey: kp.privateKey,
      kid: kp.kid,
    })

    const tampered = {
      ...envelope,
      payload: { wardId: 'WARD-01', resolvedCount: 109 },
    }
    const result = await verifySignedReportEnvelope(tampered, { [kp.kid]: kp.publicJwk })
    expect(result.valid).toBe(false)
    expect(result.reason).toContain('digest mismatch')
  })

  it('supports key rotation so historical envelopes remain verifiable', async () => {
    const oldKey = await generateSigningKeyPair('civic-key-v1')
    const newKey = await generateSigningKeyPair('civic-key-v2')

    const oldEnvelope = await createSignedReportEnvelope({
      payload: { quarter: '2026-Q3', slaRate: 88 },
      privateKey: oldKey.privateKey,
      kid: oldKey.kid,
    })
    const newEnvelope = await createSignedReportEnvelope({
      payload: { quarter: '2026-Q4', slaRate: 93 },
      privateKey: newKey.privateKey,
      kid: newKey.kid,
    })

    const keyRing = {
      [oldKey.kid]: oldKey.publicJwk,
      [newKey.kid]: newKey.publicJwk,
    }

    expect((await verifySignedReportEnvelope(oldEnvelope, keyRing)).valid).toBe(true)
    expect((await verifySignedReportEnvelope(newEnvelope, keyRing)).valid).toBe(true)
    expect((await verifySignedReportEnvelope(oldEnvelope, { [newKey.kid]: newKey.publicJwk })).valid).toBe(false)
  })
})
