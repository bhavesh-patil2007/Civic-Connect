import { describe, expect, it } from 'vitest'
import {
  scoreDuplicatePair,
  clusterDuplicateReports,
} from './workOrderClustering'

const BASE_TIME = 1_700_000_000_000

const REPORT_A = {
  id: 'cmp-1',
  title: 'Water main burst on MG Road',
  description: 'Heavy flooding near MG Road junction metro gate',
  category: 'Water',
  latitude: 28.6139,
  longitude: 77.209,
  createdAt: BASE_TIME,
}

const REPORT_B = {
  id: 'cmp-2',
  title: 'Major water main burst MG Road',
  description: 'Flooding near MG Road metro gate junction',
  category: 'Water',
  latitude: 28.614,
  longitude: 77.2091,
  createdAt: BASE_TIME + 30 * 60 * 1000,
}

const REPORT_FAR = {
  id: 'cmp-3',
  title: 'Broken streetlight in South Park',
  description: 'Dark streetlamp needs urgent replacement',
  category: 'Electricity',
  latitude: 28.7,
  longitude: 77.3,
  createdAt: BASE_TIME + 30 * 60 * 1000,
}

describe('workOrderClustering duplicate scoring pipeline (#751)', () => {
  it('scores nearby same-category near-duplicate reports high and separates distant ones', () => {
    const close = scoreDuplicatePair(REPORT_A, REPORT_B)
    expect(close.isDuplicate).toBe(true)
    expect(close.category).toBe(1)
    expect(close.composite).toBeGreaterThanOrEqual(0.65)
    expect(close.distanceMeters).toBeLessThan(50)

    const distant = scoreDuplicatePair(REPORT_A, REPORT_FAR)
    expect(distant.isDuplicate).toBe(false)
    expect(distant.category).toBe(0)
    expect(distant.spatial).toBe(0)
  })

  it('produces identical deterministic clusters regardless of input order', () => {
    const forward = clusterDuplicateReports([REPORT_A, REPORT_B, REPORT_FAR])
    const reversed = clusterDuplicateReports([REPORT_FAR, REPORT_B, REPORT_A])

    expect(forward.clusters).toEqual(reversed.clusters)
    const dupCluster = forward.clusters.find((c) => c.isDuplicateCluster)
    expect(dupCluster).toMatchObject({
      primaryReportId: 'cmp-1',
      memberIds: ['cmp-1', 'cmp-2'],
      size: 2,
    })
    expect(forward.clusters).toHaveLength(2)
  })

  it('clusters transitively via union-find when A~B and B~C', () => {
    const reportC = {
      ...REPORT_B,
      id: 'cmp-4',
      latitude: 28.6141,
      longitude: 77.2092,
      createdAt: BASE_TIME + 60 * 60 * 1000,
    }
    const { clusters } = clusterDuplicateReports([REPORT_A, REPORT_B, reportC], { threshold: 0.65 })
    expect(clusters).toHaveLength(1)
    expect(clusters[0].memberIds).toEqual(['cmp-1', 'cmp-2', 'cmp-4'])
  })
})
