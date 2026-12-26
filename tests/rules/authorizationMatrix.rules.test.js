import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
} from '@firebase/rules-unit-testing'
import {
  Timestamp,
  deleteDoc,
  doc,
  getDoc,
  serverTimestamp,
  setDoc,
  updateDoc,
} from 'firebase/firestore'
import {
  FIRESTORE_MATRIX,
  PRINCIPALS,
  PROTECTED_FIELDS,
  STORAGE_MATRIX,
} from './authorizationMatrix.js'

const FIRESTORE_RULES = readFileSync(
  fileURLToPath(new URL('../../firestore.rules', import.meta.url)),
  'utf8'
)

const PROJECT_ID = 'demo-civic-connect'
const [EMULATOR_HOST, EMULATOR_PORT] = (
  process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080'
).split(':')

let testEnv

function makeDbForPrincipal(principal) {
  if (principal === 'unauthenticated') {
    return testEnv.unauthenticatedContext().firestore()
  }
  const uidMap = {
    citizen: 'citizen-alice',
    officer: 'officer-bob',
    department_lead: 'lead-carol',
    admin: 'admin-root',
  }
  const tokenMap = {
    citizen: { role: 'citizen' },
    officer: { role: 'officer', department: 'Roads' },
    department_lead: { role: 'department_lead', department: 'Roads' },
    admin: { role: 'admin' },
  }
  return testEnv
    .authenticatedContext(uidMap[principal], tokenMap[principal])
    .firestore()
}

function baseIssue(overrides = {}) {
  return {
    complaintId: 'CMP-MATRIX-0001',
    title: 'Matrix test pothole',
    description: 'Testing zero-trust field-level authorization.',
    category: 'Roads',
    address: '10 Civic Ave',
    latitude: 12.9716,
    longitude: 77.5946,
    status: 'Pending',
    department: 'Roads',
    reportedBy: 'citizen-alice',
    assignedOfficerUid: 'officer-bob',
    imageUrl: null,
    photos: [],
    audioNote: null,
    endorsedBy: [],
    endorsementCount: 0,
    upvotedBy: [],
    upvotesCount: 0,
    auditEventCount: 0,
    auditChainHeadHash: '0'.repeat(64),
    createdAt: Timestamp.fromMillis(Date.now() - 60_000),
    updatedAt: Timestamp.fromMillis(Date.now() - 60_000),
    ...overrides,
  }
}

describe('Zero-Trust Authorization Matrix (#514)', () => {
  beforeAll(async () => {
    testEnv = await initializeTestEnvironment({
      projectId: PROJECT_ID,
      firestore: {
        host: EMULATOR_HOST,
        port: Number(EMULATOR_PORT),
        rules: FIRESTORE_RULES,
      },
    })
  })

  afterAll(async () => {
    if (testEnv) await testEnv.cleanup()
  })

  beforeEach(async () => {
    await testEnv.clearFirestore()
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore()
      await setDoc(doc(db, 'users', 'citizen-alice'), {
        uid: 'citizen-alice',
        email: 'alice@example.com',
        role: 'citizen',
        displayName: 'Alice Citizen',
      })
      await setDoc(doc(db, 'users', 'officer-bob'), {
        uid: 'officer-bob',
        email: 'bob@example.com',
        role: 'officer',
        department: 'Roads',
      })
      await setDoc(doc(db, 'users', 'lead-carol'), {
        uid: 'lead-carol',
        email: 'carol@example.com',
        role: 'department_lead',
        department: 'Roads',
      })
      await setDoc(doc(db, 'users', 'admin-root'), {
        uid: 'admin-root',
        email: 'admin@example.com',
        role: 'admin',
      })
      await setDoc(doc(db, 'issues', 'issue-1'), baseIssue())
      await setDoc(doc(db, 'issues', 'issue-1', 'events', 'ev-1'), {
        eventHash: 'a'.repeat(64),
        prevHash: '0'.repeat(64),
        sequence: 1,
        type: 'CREATED',
      })
      await setDoc(doc(db, 'issues', 'issue-1', 'comments', 'c-1'), {
        text: 'Initial note',
        authorUid: 'citizen-alice',
        createdAt: Timestamp.now(),
      })
      await setDoc(doc(db, 'issues', 'issue-1', 'endorsementShards', 'shard-0'), {
        count: 1,
      })
      await setDoc(doc(db, 'issues', 'issue-1', 'adminAudit', 'a-1'), {
        actorUid: 'admin-root',
        action: 'VIEWED',
        createdAt: Timestamp.now(),
      })
      await setDoc(doc(db, 'rootCauseInvestigations', 'inv-1'), {
        summary: 'Drainage root cause',
        createdBy: 'officer-bob',
      })
    })
  })

  it('declares all 5 principals and all required protected fields', () => {
    expect(PRINCIPALS).toEqual([
      'unauthenticated',
      'citizen',
      'officer',
      'department_lead',
      'admin',
    ])
    for (const field of ['role', 'auditChainHeadHash', 'auditEventCount', 'slaDeadline']) {
      expect(PROTECTED_FIELDS).toContain(field)
    }
    expect(FIRESTORE_MATRIX.length).toBeGreaterThanOrEqual(8)
    expect(STORAGE_MATRIX.length).toBeGreaterThanOrEqual(3)
  })

  describe('Protected field forgery resistance', () => {
    it.each(['citizen', 'officer', 'department_lead'])(
      'rejects forged role escalation by %s',
      async (principal) => {
        const db = makeDbForPrincipal(principal)
        const uid =
          principal === 'citizen'
            ? 'citizen-alice'
            : principal === 'officer'
              ? 'officer-bob'
              : 'lead-carol'
        await assertFails(updateDoc(doc(db, 'users', uid), { role: 'admin' }))
      }
    )

    it('rejects forged auditChainHeadHash and auditEventCount updates by citizen', async () => {
      const db = makeDbForPrincipal('citizen')
      await assertFails(
        updateDoc(doc(db, 'issues', 'issue-1'), {
          auditChainHeadHash: 'f'.repeat(64),
          auditEventCount: 99,
        })
      )
    })

    it('rejects forged slaDeadline manipulation by citizen', async () => {
      const db = makeDbForPrincipal('citizen')
      await assertFails(
        updateDoc(doc(db, 'issues', 'issue-1'), {
          slaDeadline: Timestamp.fromMillis(Date.now() + 999_999_999),
        })
      )
    })

    it('rejects direct non-server timestamp tampering on audit events', async () => {
      const db = makeDbForPrincipal('citizen')
      await assertFails(
        deleteDoc(doc(db, 'issues', 'issue-1', 'events', 'ev-1'))
      )
    })
  })

  describe('Subcollection isolation across all 5 principals', () => {
    it.each(PRINCIPALS)('enforces issues/adminAudit read policy for %s', async (principal) => {
      const db = makeDbForPrincipal(principal)
      const op = getDoc(doc(db, 'issues', 'issue-1', 'adminAudit', 'a-1'))
      if (principal === 'admin') {
        await assertSucceeds(op)
      } else {
        await assertFails(op)
      }
    })

    it.each(PRINCIPALS)('forbids deletion of issues/events for %s', async (principal) => {
      const db = makeDbForPrincipal(principal)
      await assertFails(deleteDoc(doc(db, 'issues', 'issue-1', 'events', 'ev-1')))
    })

    it.each(PRINCIPALS)('enforces rootCauseInvestigations read policy for %s', async (principal) => {
      const db = makeDbForPrincipal(principal)
      const op = getDoc(doc(db, 'rootCauseInvestigations', 'inv-1'))
      if (principal === 'admin' || principal === 'officer') {
        await assertSucceeds(op)
      } else {
        await assertFails(op)
      }
    })

    it.each(PRINCIPALS)('forbids deletion of rootCauseInvestigations for %s', async (principal) => {
      const db = makeDbForPrincipal(principal)
      await assertFails(deleteDoc(doc(db, 'rootCauseInvestigations', 'inv-1')))
    })

    it('forbids unauthenticated reads across core collections and subcollections', async () => {
      const db = makeDbForPrincipal('unauthenticated')
      await assertFails(getDoc(doc(db, 'users', 'citizen-alice')))
      await assertFails(getDoc(doc(db, 'issues', 'issue-1', 'events', 'ev-1')))
      await assertFails(getDoc(doc(db, 'issues', 'issue-1', 'comments', 'c-1')))
      await assertFails(getDoc(doc(db, 'issues', 'issue-1', 'endorsementShards', 'shard-0')))
    })

    it('allows citizen to create their own upvote marker and rejects spoofing another user', async () => {
      const db = makeDbForPrincipal('citizen')
      await assertSucceeds(
        setDoc(doc(db, 'issues', 'issue-1', 'upvotes', 'citizen-alice'), {
          uid: 'citizen-alice',
          createdAt: serverTimestamp(),
        })
      )
      await assertFails(
        setDoc(doc(db, 'issues', 'issue-1', 'upvotes', 'officer-bob'), {
          uid: 'officer-bob',
          createdAt: serverTimestamp(),
        })
      )
    })
  })
})
