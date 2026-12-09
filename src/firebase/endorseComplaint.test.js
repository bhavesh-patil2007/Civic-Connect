import { beforeEach, expect, it, vi } from 'vitest'
import { createTransactionStore } from './testSupport/transactionStore'
import {
  endorseComplaint,
  toggleUpvote,
  selectShardId,
  sumShardCounts,
  getEndorsementCount,
  hasUserEndorsed,
  getEndorsementState,
  getUpvoteState,
} from './endorseComplaint'

const runtime = vi.hoisted(() => ({ store: null, auth: { currentUser: null } }))
vi.mock('./services', () => ({ db: {}, auth: runtime.auth }))
vi.mock('firebase/firestore', () => ({
  doc: (_db, ...parts) => parts.join('/'),
  collection: (_db, ...parts) => parts.join('/'),
  getDoc: async (ref) => {
    const data = runtime.store.read(ref)
    return { exists: () => data !== undefined, data: () => data }
  },
  getDocs: async (colPath) => {
    const prefix = `${colPath}/`
    const docs = []
    for (const [key, val] of runtime.store.entries ? runtime.store.entries() : []) {
      if (key.startsWith(prefix)) docs.push({ id: key.slice(prefix.length), data: () => val })
    }
    return { empty: docs.length === 0, docs }
  },
  runTransaction: (...args) => runtime.store.runTransaction(...args),
  serverTimestamp: () => 'server-time',
}))

const issuePath = 'issues/report-1'
const fixture = { endorsedBy: [], endorsementCount: 0, status: 'Pending', title: 'Lamp', updatedAt: 'old' }

beforeEach(() => {
  runtime.store = createTransactionStore({ [issuePath]: fixture })
  runtime.auth.currentUser = { uid: 'citizen-1' }
})

it('selects shard IDs uniformly within configured bounds', () => {
  expect(selectShardId(10, () => 0)).toBe('0')
  expect(selectShardId(10, () => 0.99)).toBe('9')
  expect(selectShardId(5, () => 0.4)).toBe('2')
})

it('sums distributed shard counts accurately', () => {
  expect(sumShardCounts([{ data: () => ({ count: 3 }) }, { data: () => ({ count: 7 }) }])).toBe(10)
  expect(sumShardCounts([{ count: 2 }, { count: -1 }, { count: 4 }])).toBe(6)
})

it('creates isolated receipt and shard document without mutating root endorsedBy array', async () => {
  const result = await endorseComplaint('report-1', 'citizen-1', {
    shardId: '3',
    skipAggregateRead: true,
  })
  expect(result).toEqual({ added: true, endorsed: true, endorsementCount: 1 })
  expect(runtime.store.read('issues/report-1/endorsements/citizen-1')).toEqual({
    uid: 'citizen-1',
    createdAt: 'server-time',
  })
  expect(runtime.store.read('issues/report-1/endorsementShards/3')).toEqual({
    count: 1,
    updatedAt: 'server-time',
  })
  // Root complaint document must not have citizen-1 pushed into endorsedBy
  expect(runtime.store.read(issuePath).endorsedBy).toEqual([])
})

it('counts two simultaneous endorsements by the same user once via receipt idempotency', async () => {
  const results = await Promise.all([
    endorseComplaint('report-1', 'citizen-1', { shardId: '0', skipAggregateRead: true }),
    endorseComplaint('report-1', 'citizen-1', { shardId: '0', skipAggregateRead: true }),
  ])
  expect(results.map((r) => r.added).sort()).toEqual([false, true])
  expect(runtime.store.read('issues/report-1/endorsementShards/0').count).toBe(1)
})

it('handles concurrent endorsements from different users on the same shard after retry', async () => {
  runtime.store.beforeCommit = () =>
    runtime.store.write('issues/report-1/endorsementShards/4', { count: 1, updatedAt: 't0' })
  const result = await endorseComplaint('report-1', 'citizen-1', {
    shardId: '4',
    skipAggregateRead: true,
  })
  expect(runtime.store.conflicts).toBe(1)
  expect(result).toEqual({ added: true, endorsed: true, endorsementCount: 1 })
  expect(runtime.store.read('issues/report-1/endorsementShards/4').count).toBe(2)
})

it('does not write when receipt already exists', async () => {
  runtime.store = createTransactionStore({
    [issuePath]: { ...fixture, endorsementCount: 5 },
    'issues/report-1/endorsements/citizen-1': { uid: 'citizen-1', createdAt: 'old' },
  })
  const result = await endorseComplaint('report-1', 'citizen-1', {
    shardId: '2',
    skipAggregateRead: true,
  })
  expect(result).toEqual({ added: false, endorsed: true, endorsementCount: 5 })
  expect(runtime.store.history).toEqual([])
})

it('does not recreate a deleted complaint', async () => {
  runtime.store.remove(issuePath)
  await expect(endorseComplaint('report-1', 'citizen-1')).rejects.toThrow('no longer exists')
})

it('does not write when the session changes during a retry', async () => {
  runtime.store.beforeCommit = () => {
    runtime.store.write(issuePath, { ...fixture, title: 'New title' })
    runtime.auth.currentUser = { uid: 'citizen-1' }
  }
  await expect(endorseComplaint('report-1', 'citizen-1')).rejects.toThrow('session changed')
})

it('does not apply staged writes if the commit fails', async () => {
  runtime.store.failCommit = Object.assign(new Error('denied'), { code: 'permission-denied' })
  await expect(endorseComplaint('report-1', 'citizen-1')).rejects.toThrow('denied')
  expect(runtime.store.history).toEqual([])
  expect(runtime.store.read('issues/report-1/endorsements/citizen-1')).toBeUndefined()
})

it('toggles upvote receipt and shard count up and down atomically', async () => {
  const up = await toggleUpvote('report-1', 'citizen-1', { shardId: '1' })
  expect(up).toMatchObject({ upvoted: true, delta: 1, upvotesCount: 1, upvoterUids: ['citizen-1'] })
  expect(runtime.store.read('issues/report-1/upvotes/citizen-1')).toEqual({
    uid: 'citizen-1',
    createdAt: 'server-time',
  })
  expect(runtime.store.read('issues/report-1/upvoteShards/1').count).toBe(1)

  const down = await toggleUpvote('report-1', 'citizen-1', { shardId: '1' })
  expect(down).toMatchObject({ upvoted: false, delta: -1, upvotesCount: 0, upvoterUids: [] })
  expect(runtime.store.read('issues/report-1/upvotes/citizen-1')).toBeUndefined()
  expect(runtime.store.read('issues/report-1/upvoteShards/1').count).toBe(0)
})

it('checks user receipt existence and aggregates fallback counts cleanly', async () => {
  runtime.store = createTransactionStore({
    [issuePath]: fixture,
    'issues/report-1/endorsements/citizen-1': { uid: 'citizen-1' },
  })
  expect(await hasUserEndorsed('report-1', 'citizen-1')).toBe(true)
  expect(await hasUserEndorsed('report-1', 'citizen-2')).toBe(false)
  expect(await getEndorsementCount('report-1', { fallbackCount: 4 })).toBe(4)
  expect(await getEndorsementState('report-1', 'citizen-1', { fallbackCount: 4 })).toEqual({
    endorsementCount: 4,
    endorsed: true,
  })
  expect(await getUpvoteState('report-1', 'citizen-1', { fallbackCount: 2 })).toEqual({
    upvotesCount: 2,
    upvoted: false,
  })
})
