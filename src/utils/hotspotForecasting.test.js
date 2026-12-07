import { describe, expect, it } from 'vitest'
import {
  detectGeospatialHotspots,
  forecastSlaBreachRisk,
  summarizeHotspotsAndBreachRisk,
} from './hotspotForecasting'

describe('hotspotForecasting DBSCAN & SLA breach prediction (Issue #368)', () => {
  it('detects dense geospatial clusters and excludes isolated noise points', () => {
    const complaints = [
      // Cluster 1: 3 water leakage complaints within ~50m
      { id: 'c1', latitude: 28.6139, longitude: 77.209, category: 'Water Leakage' },
      { id: 'c2', latitude: 28.6141, longitude: 77.2092, category: 'Water Leakage' },
      { id: 'c3', latitude: 28.6138, longitude: 77.2088, category: 'Potholes & Road Damage' },
      // Isolated noise point ~5km away
      { id: 'c4', latitude: 28.6600, longitude: 77.2500, category: 'Noise Pollution' },
      // Missing coordinates (safely ignored)
      { id: 'c5', category: 'Other' },
    ]

    const result = detectGeospatialHotspots(complaints, {
      epsilonMeters: 250,
      minPoints: 3,
    })

    expect(result.clusters).toHaveLength(1)
    expect(result.clusters[0].count).toBe(3)
    expect(result.clusters[0].dominantCategory).toBe('Water Leakage')
    expect(result.clusters[0].complaintIds).toEqual(['c1', 'c2', 'c3'])
    expect(result.noiseCount).toBe(1)
  })

  it('forecasts SLA breach risk levels accurately from elapsed age and department target', () => {
    const nowMs = new Date('2026-12-07T12:00:00Z').getTime()

    const fresh = forecastSlaBreachRisk(
      { department: 'Roads', createdAt: new Date(nowMs - 2 * 3_600_000) },
      { avgWardResolutionHours: 40, nowMs }
    )
    expect(fresh.riskLevel).toBe('low')

    const high = forecastSlaBreachRisk(
      { department: 'Water', createdAt: new Date(nowMs - 6.5 * 3_600_000) },
      { avgWardResolutionHours: 8, nowMs }
    )
    expect(high.riskLevel).toBe('high')

    const breached = forecastSlaBreachRisk(
      { department: 'Public Safety', createdAt: new Date(nowMs - 5 * 3_600_000) },
      { avgWardResolutionHours: 4, nowMs }
    )
    expect(breached.riskLevel).toBe('critical')
    expect(breached.remainingHours).toBeLessThan(0)
  })

  it('summarizes hotspot clusters and active breach counts', () => {
    const nowMs = new Date('2026-12-07T12:00:00Z').getTime()
    const summary = summarizeHotspotsAndBreachRisk(
      [
        { id: 'a1', latitude: 28.61, longitude: 77.2, status: 'Pending', department: 'Water', createdAt: new Date(nowMs - 10 * 3_600_000) },
        { id: 'a2', latitude: 28.6102, longitude: 77.2001, status: 'Pending', department: 'Water', createdAt: new Date(nowMs - 6.5 * 3_600_000) },
        { id: 'a3', latitude: 28.6101, longitude: 77.2002, status: 'Resolved', department: 'Water', createdAt: new Date(nowMs - 20 * 3_600_000) },
      ],
      { epsilonMeters: 250, minPoints: 3, avgWardResolutionHours: 8, nowMs }
    )

    expect(summary.hotspotCount).toBe(1)
    expect(summary.criticalRiskCount).toBe(1)
    expect(summary.highRiskCount).toBe(1)
  })
})
