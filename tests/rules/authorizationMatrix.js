/**
 * Declarative Zero-Trust Authorization Matrix for Civic-Connect (#514).
 *
 * Documents the expected allow/deny posture for all 5 principal types across
 * core Firestore collections, issue subcollections, sensitive protected fields,
 * and Storage bucket paths.
 */

export const PRINCIPALS = Object.freeze([
  'unauthenticated',
  'citizen',
  'officer',
  'department_lead',
  'admin',
])

export const PROTECTED_FIELDS = Object.freeze([
  'role',
  'auditChainHeadHash',
  'auditEventCount',
  'slaDeadline',
])

export const FIRESTORE_MATRIX = Object.freeze([
  {
    id: 'users-self-role-escalation',
    path: 'users/citizen-alice',
    description: 'Prevents clients from forging or escalating the role field',
    operations: {
      unauthenticated: { read: false, updateRole: false },
      citizen: { read: true, updateRole: false },
      officer: { read: true, updateRole: false },
      department_lead: { read: true, updateRole: false },
      admin: { read: true, updateRole: false },
    },
  },
  {
    id: 'issues-events-subcollection',
    path: 'issues/issue-1/events',
    description: 'Immutable append-only audit trail events under issues',
    operations: {
      unauthenticated: { read: false, delete: false },
      citizen: { read: true, delete: false },
      officer: { read: true, delete: false },
      department_lead: { read: true, delete: false },
      admin: { read: true, delete: false },
    },
  },
  {
    id: 'issues-upvotes-subcollection',
    path: 'issues/issue-1/upvotes/citizen-alice',
    description: 'Per-user upvote marker scoped strictly to authenticated owner',
    operations: {
      unauthenticated: { read: false, create: false },
      citizen: { read: true, create: true },
      officer: { read: true, create: false },
      department_lead: { read: true, create: false },
      admin: { read: true, create: false },
    },
  },
  {
    id: 'issues-endorsementShards-subcollection',
    path: 'issues/issue-1/endorsementShards/shard-0',
    description: 'Distributed endorsement counters forbid unauthenticated writes and deletes',
    operations: {
      unauthenticated: { read: false, delete: false },
      citizen: { read: true, delete: false },
      officer: { read: true, delete: false },
      department_lead: { read: true, delete: false },
      admin: { read: true, delete: false },
    },
  },
  {
    id: 'issues-comments-subcollection',
    path: 'issues/issue-1/comments',
    description: 'Authenticated read; immutable audit-safe delete posture',
    operations: {
      unauthenticated: { read: false, delete: false },
      citizen: { read: true, delete: false },
      officer: { read: true, delete: false },
      department_lead: { read: true, delete: false },
      admin: { read: true, delete: true },
    },
  },
  {
    id: 'issues-messages-chat-subcollection',
    path: 'issues/issue-1/messages',
    description: 'Citizen-admin chat messages are restricted to reporter and privileged staff',
    operations: {
      unauthenticated: { read: false, create: false },
      citizen: { read: true, create: true },
      officer: { read: true, create: false },
      department_lead: { read: false, create: false },
      admin: { read: true, create: true },
    },
  },
  {
    id: 'issues-adminAudit-subcollection',
    path: 'issues/issue-1/adminAudit',
    description: 'Admin audit log is strictly unreadable/unwritable by non-admins',
    operations: {
      unauthenticated: { read: false, create: false },
      citizen: { read: false, create: false },
      officer: { read: false, create: false },
      department_lead: { read: false, create: false },
      admin: { read: true, create: true },
    },
  },
  {
    id: 'rootCauseInvestigations-append-only',
    path: 'rootCauseInvestigations/inv-1',
    description: 'Investigations readable/creatable by officers and admins only; never mutable/deletable',
    operations: {
      unauthenticated: { read: false, delete: false },
      citizen: { read: false, delete: false },
      officer: { read: true, delete: false },
      department_lead: { read: false, delete: false },
      admin: { read: true, delete: false },
    },
  },
])

export const STORAGE_MATRIX = Object.freeze([
  {
    id: 'complaint-photos',
    path: 'complaint-photos/issue-1/evidence.jpg',
    contentType: 'image/jpeg',
    maxBytes: 5 * 1024 * 1024,
    operations: {
      unauthenticated: { read: false, create: false },
      citizen: { read: true, create: true },
      officer: { read: true, create: false },
      department_lead: { read: true, create: false },
      admin: { read: true, create: false },
    },
  },
  {
    id: 'complaint-resolution-proof',
    path: 'complaint-resolution-proof/issue-1/proof.jpg',
    contentType: 'image/jpeg',
    maxBytes: 5 * 1024 * 1024,
    operations: {
      unauthenticated: { read: false, create: false },
      citizen: { read: true, create: false },
      officer: { read: true, create: true },
      department_lead: { read: true, create: false },
      admin: { read: true, create: true },
    },
  },
  {
    id: 'complaint-disputes',
    path: 'complaint-disputes/issue-1/dispute.png',
    contentType: 'image/png',
    maxBytes: 5 * 1024 * 1024,
    operations: {
      unauthenticated: { read: false, create: false },
      citizen: { read: true, create: true },
      officer: { read: true, create: false },
      department_lead: { read: true, create: false },
      admin: { read: true, create: false },
    },
  },
])
