import { describe, expect, it } from 'vitest'
import {
  CHAT_ENVELOPE_V3,
  encryptChatMessageV3,
  decryptChatMessageV3,
  base64ToBytes,
  bytesToBase64,
} from './chatEncryption'

describe('chatEncryption v3 HKDF & AAD rotation (#750)', () => {
  it('round-trips encryption and keeps epoch N decryptable after rotating to epoch N+1', async () => {
    const keyRing = {
      1: 'secret-epoch-one-material',
      2: 'secret-epoch-two-material',
    }
    const msg1 = await encryptChatMessageV3('Water pipe leaking on 4th Ave', {
      complaintId: 'CMP-100',
      senderUid: 'citizen-1',
      epoch: 1,
      keyVersion: 1,
      masterSecret: keyRing[1],
    })
    const msg2 = await encryptChatMessageV3('Dispatch team en route', {
      complaintId: 'CMP-100',
      senderUid: 'officer-9',
      epoch: 2,
      keyVersion: 2,
      masterSecret: keyRing[2],
    })

    expect(msg1.version).toBe(CHAT_ENVELOPE_V3)
    expect(await decryptChatMessageV3(msg1, { complaintId: 'CMP-100', senderUid: 'citizen-1', keyRing })).toBe(
      'Water pipe leaking on 4th Ave'
    )
    expect(await decryptChatMessageV3(msg2, { complaintId: 'CMP-100', senderUid: 'officer-9', keyRing })).toBe(
      'Dispatch team en route'
    )
  })

  it('rejects ciphertext replay across different complaintId, senderUid, or epoch', async () => {
    const secret = 'shared-master-secret'
    const env = await encryptChatMessageV3('Sensitive note', {
      complaintId: 'CMP-100',
      senderUid: 'citizen-1',
      epoch: 1,
      keyVersion: 1,
      masterSecret: secret,
    })

    await expect(
      decryptChatMessageV3(env, { complaintId: 'CMP-999', senderUid: 'citizen-1', masterSecret: secret })
    ).rejects.toThrow()

    await expect(
      decryptChatMessageV3(env, { complaintId: 'CMP-100', senderUid: 'attacker', masterSecret: secret })
    ).rejects.toThrow()

    await expect(
      decryptChatMessageV3({ ...env, epoch: 2 }, { complaintId: 'CMP-100', senderUid: 'citizen-1', masterSecret: secret })
    ).rejects.toThrow()
  })

  it('rejects 1-bit ciphertext tampering', async () => {
    const secret = 'tamper-test-secret'
    const env = await encryptChatMessageV3('Authentic message', {
      complaintId: 'CMP-55',
      senderUid: 'citizen-1',
      epoch: 1,
      keyVersion: 1,
      masterSecret: secret,
    })

    const raw = base64ToBytes(env.ciphertext)
    raw[0] ^= 0x01
    const tampered = { ...env, ciphertext: bytesToBase64(raw) }

    await expect(
      decryptChatMessageV3(tampered, { complaintId: 'CMP-55', senderUid: 'citizen-1', masterSecret: secret })
    ).rejects.toThrow()
  })
})
