import { beforeEach, describe, expect, it, vi } from 'vitest'

const rt = vi.hoisted(() => ({
  batch: null,
  onNext: null,
  onError: null,
  unsubscribe: null,
}))

vi.mock('firebase/firestore', () => ({
  collection: vi.fn((_db, name) => ({ type: 'collection', name })),
  doc: vi.fn((first, second, third) => {
    if (first?.type === 'collection') {
      return {
        type: 'doc',
        id: 'new-broadcast-id',
        collection: first.name,
      }
    }

    return {
      type: 'doc',
      id: third,
      collection: second,
    }
  }),
  where: vi.fn((field, operator, value) => ({ field, operator, value })),
  query: vi.fn((col, ...constraints) => ({ col, constraints })),
  onSnapshot: vi.fn((broadcastsQuery, onNext, onError) => {
    rt.onNext = onNext
    rt.onError = onError
    rt.unsubscribe = vi.fn()
    return rt.unsubscribe
  }),
  getDocs: vi.fn(),
  serverTimestamp: vi.fn(() => 'SERVER_TIMESTAMP'),
  writeBatch: vi.fn(() => rt.batch),
  updateDoc: vi.fn(),
}))

vi.mock('./services', () => ({
  db: { name: 'db' },
}))

import {
  BROADCAST_MESSAGE_MAX_LENGTH,
  BROADCAST_TITLE_MAX_LENGTH,
  deactivateEmergencyBroadcast,
  getBroadcastCreatedAtMillis,
  isBroadcastSeverity,
  isEmergencyBroadcastActive,
  listenToActiveEmergencyBroadcast,
  normalizeBroadcastSeverity,
  normalizeEmergencyBroadcast,
  publishEmergencyBroadcast,
  isPointInBroadcastGeofence,
} from './emergencyBroadcasts'
import {
  collection,
  getDocs,
  onSnapshot,
  serverTimestamp,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore'

function snapshotDoc(id, data) {
  return { id, data: () => data }
}

describe('emergency broadcasts', () => {
  beforeEach(() => {
    rt.onNext = null
    rt.onError = null
    rt.unsubscribe = null
    rt.batch = {
      update: vi.fn(),
      set: vi.fn(),
      commit: vi.fn().mockResolvedValue(undefined),
    }
    getDocs.mockResolvedValue({ docs: [] })
  })

  describe('severity helpers', () => {
    it('accepts only the supported severities', () => {
      const checkSeverity = (value) => isBroadcastSeverity(value)
      expect(checkSeverity('info')).toBe(true)
      expect(checkSeverity('warning')).toBe(true)
      expect(checkSeverity('emergency')).toBe(true)
      expect(checkSeverity('critical')).toBe(true)
      expect(checkSeverity('urgent')).toBe(false)
      expect(checkSeverity(undefined)).toBe(false)
    })

    it('falls back to the advisory severity for unknown values', () => {
      expect(normalizeBroadcastSeverity('emergency')).toBe('emergency')
      expect(normalizeBroadcastSeverity('critical')).toBe('critical')
      expect(normalizeBroadcastSeverity('bogus')).toBe('warning')
      expect(normalizeBroadcastSeverity(null)).toBe('warning')
    })
  })

  describe('normalizeEmergencyBroadcast', () => {
    it('trims input and applies safe defaults including geohash index', () => {
      expect(
        normalizeEmergencyBroadcast({
          title: '  Water shutdown  ',
          message: '  Supply stops at 10am.  ',
        })
      ).toMatchObject({
        title: 'Water shutdown',
        message: 'Supply stops at 10am.',
        severity: 'warning',
        active: true,
        targetType: 'citywide',
        geohash: expect.any(String),
        geohashes: expect.any(Array),
      })
    })

    it('normalizes a missing severity and preserves an explicit active flag', () => {
      expect(
        normalizeEmergencyBroadcast({
          title: 'Storm advisory',
          message: 'Stay indoors.',
          severity: 'not-real',
          active: false,
        })
      ).toMatchObject({ severity: 'warning', active: false })
    })

    it('rejects missing or whitespace-only titles and messages', () => {
      expect(normalizeEmergencyBroadcast(null)).toBeNull()
      expect(
        normalizeEmergencyBroadcast({ title: '   ', message: 'Body' })
      ).toBeNull()
      expect(
        normalizeEmergencyBroadcast({ title: 'Title', message: '   ' })
      ).toBeNull()
    })

    it('caps the title and message to their maximum lengths', () => {
      const broadcast = normalizeEmergencyBroadcast({
        title: 'x'.repeat(BROADCAST_TITLE_MAX_LENGTH + 25),
        message: 'y'.repeat(BROADCAST_MESSAGE_MAX_LENGTH + 25),
      })

      expect(broadcast.title).toHaveLength(BROADCAST_TITLE_MAX_LENGTH)
      expect(broadcast.message).toHaveLength(BROADCAST_MESSAGE_MAX_LENGTH)
    })

    it('normalizes geofenced target boundaries and computes geohash index', () => {
      const wardAlert = normalizeEmergencyBroadcast({
        title: 'Ward Alert',
        message: 'Ward 1 notice',
        severity: 'emergency',
        targetType: 'ward',
        targetWard: { wardId: 'WARD-01', wardName: 'Central Ward' },
        targetCenter: { lat: 28.6139, lng: 77.209 },
      })

      expect(wardAlert.targetType).toBe('ward')
      expect(wardAlert.severity).toBe('emergency')
      expect(wardAlert.targetWard.wardId).toBe('WARD-01')
      expect(wardAlert.geohash).toBe('ttnfucj')
      expect(wardAlert.geohashes).toContain('ttnf')
      expect(wardAlert.geohashes).toContain('ttnfucj')

      const radiusAlert = normalizeEmergencyBroadcast({
        title: 'Radius Alert',
        message: 'Radius notice',
        severity: 'warning',
        targetType: 'radius',
        targetRadius: 1500,
        targetCenter: { lat: 28.6139, lng: 77.209 },
      })

      expect(radiusAlert.targetType).toBe('radius')
      expect(radiusAlert.targetRadius).toBe(1500)
      expect(radiusAlert.targetCenter).toEqual({ lat: 28.6139, lng: 77.209 })
    })

    it('stores polygon points as objects, because Firestore rejects nested arrays', () => {
      const alert = (targetPolygon) =>
        normalizeEmergencyBroadcast({ title: 'T', message: 'M', targetType: 'polygon', targetPolygon })
      const stored = alert([[28.61, 77.2], [28.62, 77.2], [28.62, 77.22]])

      expect(stored.targetPolygon).toEqual([
        { lat: 28.61, lng: 77.2 },
        { lat: 28.62, lng: 77.2 },
        { lat: 28.62, lng: 77.22 },
      ])
      expect(alert(stored.targetPolygon).targetPolygon).toEqual(stored.targetPolygon)
      expect(alert([[28.61, 77.2], [28.62, 77.2], ['bad', 77.22]])).toBeNull()
    })

    it('determines whether a citizen is inside a broadcast geofence', () => {
      const connaughtPlace = { lat: 28.6139, lng: 77.209 }
      const farAway = { lat: 28.7041, lng: 77.1025 }

      const citywideBroadcast = {
        title: 'Citywide Alert',
        message: 'All citizens affected',
        targetType: 'citywide',
      }
      expect(isPointInBroadcastGeofence(connaughtPlace, citywideBroadcast)).toBe(true)
      expect(isPointInBroadcastGeofence(farAway, citywideBroadcast)).toBe(true)

      const radiusBroadcast = {
        title: 'Local Alert',
        message: '500m radius only',
        targetType: 'radius',
        targetCenter: connaughtPlace,
        targetRadius: 500,
      }
      expect(isPointInBroadcastGeofence(connaughtPlace, radiusBroadcast)).toBe(true)
      expect(isPointInBroadcastGeofence(farAway, radiusBroadcast)).toBe(false)
    })
  })

  it('normalizes road closure advisory details', () => {
    const result = normalizeEmergencyBroadcast({
      title: 'Road Closed',
      message: 'Main road is temporarily closed.',
      roadClosure: {
        roadName: 'MI Road',
        closureReason: 'Road repair work',
        alternativeRoute: 'Use Ajmer Road',
        expectedReopenAt: '2026-12-30T10:00:00Z',
        closureStatus: 'active',
      },
    })

    expect(result.roadClosure).toEqual({
      roadName: 'MI Road',
      closureReason: 'Road repair work',
      alternativeRoute: 'Use Ajmer Road',
      expectedReopenAt: '2026-12-30T10:00:00Z',
      closureStatus: 'active',
    })
  })
  describe('timestamps and activity', () => {
    it('reads Firestore timestamps, dates, numbers, and ISO strings', () => {
      expect(
        getBroadcastCreatedAtMillis({ createdAt: { toMillis: () => 1234 } })
      ).toBe(1234)
      expect(
        getBroadcastCreatedAtMillis({
          createdAt: new Date('2026-11-14T10:00:00Z'),
        })
      ).toBe(Date.parse('2026-11-14T10:00:00Z'))
      expect(getBroadcastCreatedAtMillis({ createdAt: 5000 })).toBe(5000)
      expect(
        getBroadcastCreatedAtMillis({ createdAt: '2026-11-14T10:00:00Z' })
      ).toBe(Date.parse('2026-11-14T10:00:00Z'))
      expect(getBroadcastCreatedAtMillis({ createdAt: 'not-a-date' })).toBe(0)
      expect(getBroadcastCreatedAtMillis(null)).toBe(0)
    })

    it('treats only populated broadcasts as active', () => {
      expect(
        isEmergencyBroadcastActive({
          title: 'Alert',
          message: 'Details',
          active: true,
        })
      ).toBe(true)
      expect(
        isEmergencyBroadcastActive({
          title: 'Alert',
          message: 'Details',
          active: false,
        })
      ).toBe(false)
      expect(
        isEmergencyBroadcastActive({ title: '', message: 'Details' })
      ).toBe(false)
      expect(isEmergencyBroadcastActive(null)).toBe(false)
    })
  })

  describe('listenToActiveEmergencyBroadcast', () => {
    it('queries only active broadcasts and returns the newest valid alert', () => {
      const onChange = vi.fn()

      const unsubscribe = listenToActiveEmergencyBroadcast(onChange)

      expect(unsubscribe).toBe(rt.unsubscribe)
      expect(where).toHaveBeenCalledWith('active', '==', true)
      expect(onSnapshot).toHaveBeenCalled()

      rt.onNext({
        docs: [
          snapshotDoc('older', {
            title: 'Older alert',
            message: 'Older message',
            severity: 'info',
            active: true,
            createdAt: new Date('2026-11-13T09:00:00Z'),
          }),
          snapshotDoc('newer', {
            title: 'Newer alert',
            message: 'Newer message',
            severity: 'critical',
            active: true,
            createdAt: { toMillis: () => Date.parse('2026-11-14T09:00:00Z') },
          }),
          snapshotDoc('invalid', {
            title: '',
            message: 'Missing title',
            active: true,
          }),
        ],
      })

      expect(onChange).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'newer',
          title: 'Newer alert',
          severity: 'critical',
        })
      )
    })

    it('reports null when no active broadcast exists', () => {
      const onChange = vi.fn()
      listenToActiveEmergencyBroadcast(onChange)

      rt.onNext({ docs: [] })

      expect(onChange).toHaveBeenCalledWith(null)
    })

    it('forwards listener errors and returns a no-op without a callback', () => {
      const onError = vi.fn()
      listenToActiveEmergencyBroadcast(vi.fn(), { onError })

      const error = new Error('permission denied')
      rt.onError(error)

      expect(onError).toHaveBeenCalledWith(error)
      expect(listenToActiveEmergencyBroadcast(null)).toEqual(expect.any(Function))
    })
  })

  describe('publishEmergencyBroadcast', () => {
    it('deactivates the previous alert and creates the new one atomically', async () => {
      getDocs.mockResolvedValue({
        docs: [{ ref: { id: 'previous-ref' } }],
      })

      const id = await publishEmergencyBroadcast(
        {
          title: '  Water shutdown  ',
          message: '  Supply stops at 10am.  ',
          severity: 'critical',
        },
        { actorUid: 'admin-1' }
      )

      expect(id).toBe('new-broadcast-id')
      expect(collection).toHaveBeenCalledWith(
        { name: 'db' },
        'broadcasts'
      )
      expect(writeBatch).toHaveBeenCalledWith({ name: 'db' })
      expect(rt.batch.update).toHaveBeenCalledWith(
        { id: 'previous-ref' },
        {
          active: false,
          deactivatedAt: 'SERVER_TIMESTAMP',
          deactivatedBy: 'admin-1',
        }
      )
      expect(rt.batch.set).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'new-broadcast-id' }),
        expect.objectContaining({
          title: 'Water shutdown',
          message: 'Supply stops at 10am.',
          severity: 'critical',
          active: true,
          createdAt: 'SERVER_TIMESTAMP',
          createdBy: 'admin-1',
          targetType: 'citywide',
          geohash: expect.any(String),
          geohashes: expect.any(Array),
        })
      )
      expect(rt.batch.commit).toHaveBeenCalledTimes(1)
      expect(serverTimestamp).toHaveBeenCalled()
    })

    it('omits the audit actor when publishing without a signed-in user', async () => {
      await publishEmergencyBroadcast({
        title: 'Storm advisory',
        message: 'Stay indoors.',
        severity: 'warning',
      })

      expect(rt.batch.update).not.toHaveBeenCalled()
      expect(rt.batch.set.mock.calls[0][1]).not.toHaveProperty('createdBy')
    })

    it('rejects invalid composer input before writing', async () => {
      await expect(
        publishEmergencyBroadcast({ title: ' ', message: 'Body' })
      ).rejects.toThrow('A broadcast title and message are required')

      expect(writeBatch).not.toHaveBeenCalled()
    })
  })

  describe('deactivateEmergencyBroadcast', () => {
    it('marks the broadcast inactive with an audit trail', async () => {
      await deactivateEmergencyBroadcast('live-alert', {
        actorUid: 'admin-2',
      })

      expect(updateDoc).toHaveBeenCalledWith(
        { type: 'doc', id: 'live-alert', collection: 'broadcasts' },
        {
          active: false,
          deactivatedAt: 'SERVER_TIMESTAMP',
          deactivatedBy: 'admin-2',
        }
      )
    })

    it('does nothing without a broadcast id', async () => {
      await deactivateEmergencyBroadcast('')
      expect(updateDoc).not.toHaveBeenCalled()
    })
  })

  describe('expiry, strict geofence validation & citizen filtering (#636)', () => {
    it('rejects invalid radius targetCenter and incomplete polygon definitions', () => {
      expect(
        normalizeEmergencyBroadcast({
          title: 'Gas leak',
          message: 'Evacuate perimeter',
          targetType: 'radius',
          targetCenter: { lat: 'bad', lng: 'coords' },
        })
      ).toBeNull()

      expect(
        normalizeEmergencyBroadcast({
          title: 'Road closure',
          message: 'Two points only',
          targetType: 'polygon',
          targetPolygon: [[28.6, 77.2], [28.61, 77.21]],
        })
      ).toBeNull()
    })

    it('treats expired broadcasts as inactive even when active flag is true', () => {
      const nowMs = Date.UTC(2026, 11, 26, 12, 0, 0)
      expect(
        isEmergencyBroadcastActive(
          { title: 'Expired', message: 'Old alert', active: true, expiresAt: nowMs - 1000 },
          nowMs
        )
      ).toBe(false)
      expect(
        isEmergencyBroadcastActive(
          { title: 'Live', message: 'Fresh alert', active: true, expiresAt: nowMs + 60_000 },
          nowMs
        )
      ).toBe(true)
    })

    it('filters ward-targeted broadcasts against citizen wardId in listenToActiveEmergencyBroadcast', () => {
      const onChange = vi.fn()
      listenToActiveEmergencyBroadcast(onChange, { wardId: 'WARD-02' })
      rt.onNext({
        docs: [
          snapshotDoc('b1', {
            title: 'Ward 01 Alert',
            message: 'Only Ward 01',
            targetType: 'ward',
            targetWard: { wardId: 'WARD-01', wardName: 'Ward 1' },
            createdAt: 2000,
          }),
          snapshotDoc('b2', {
            title: 'Ward 02 Alert',
            message: 'Relevant to Ward 02',
            targetType: 'ward',
            targetWard: { wardId: 'WARD-02', wardName: 'Ward 2' },
            createdAt: 1000,
          }),
        ],
      })
      expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ id: 'b2' }))
    })
  })
})

