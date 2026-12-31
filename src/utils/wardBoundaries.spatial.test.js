import { describe, expect, it } from 'vitest'
import {
  WARD_BOUNDARIES_GEOJSON,
  createWardSpatialIndex,
  resolveWardWithSpatialIndex,
} from './wardBoundaries'

describe('wardBoundaries spatial index (#746)', () => {
  const index = createWardSpatialIndex(WARD_BOUNDARIES_GEOJSON)

  it('prunes non-overlapping wards using AABBs and resolves interior points', () => {
    const res = resolveWardWithSpatialIndex([28.616, 77.208], index)
    expect(res.wardId).toBe('WARD-01')
    expect(res.matchType).toBe('interior')
    expect(res.distanceMeters).toBe(0)
    expect(res.checkedPolygons).toBeLessThan(index.entries.length)
  })

  it('classifies boundary edge and vertex coordinates deterministically', () => {
    const edge = resolveWardWithSpatialIndex([28.616, 77.202], index)
    expect(edge.matchType).toBe('boundary')
    expect(edge.wardId).toBe('WARD-01')

    const vertex = resolveWardWithSpatialIndex([28.610, 77.216], index)
    expect(vertex.matchType).toBe('boundary')
    expect(vertex.wardId).toBe('WARD-01')
  })

  it('handles unclosed polygon rings without crashing', () => {
    const unclosed = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          id: 'WARD-U',
          properties: { wardId: 'WARD-U' },
          geometry: {
            type: 'Polygon',
            coordinates: [[[0, 0], [1, 0], [1, 1], [0, 1]]],
          },
        },
      ],
    }
    const res = resolveWardWithSpatialIndex([0.5, 0.5], unclosed)
    expect(res.wardId).toBe('WARD-U')
    expect(res.matchType).toBe('interior')
  })

  it('supports nearest-ward fallback and rejects invalid coordinates', () => {
    const outside = resolveWardWithSpatialIndex([28.65, 77.21], index)
    expect(outside.matchType).toBe('nearest')
    expect(outside.wardId).toBeTruthy()
    expect(outside.distanceMeters).toBeGreaterThan(0)

    const disabledFallback = resolveWardWithSpatialIndex([28.65, 77.21], index, {
      allowNearestFallback: false,
    })
    expect(disabledFallback.matchType).toBe('none')
    expect(disabledFallback.wardId).toBeNull()

    expect(resolveWardWithSpatialIndex([NaN, 77.2], index).matchType).toBe('none')
    expect(resolveWardWithSpatialIndex([120, 77.2], index).matchType).toBe('none')
  })
})
