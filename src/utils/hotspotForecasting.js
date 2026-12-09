import { haversineDistance, parseCoordinates } from './geo'
import { DEFAULT_DEPARTMENT_TARGETS, DEFAULT_SLA_POLICY, calculateBusinessDurationMs } from './businessCalendarSla'

function toMillis(ts) {
  if (!ts) return null
  if (typeof ts.toMillis === 'function') return ts.toMillis()
  if (typeof ts.toDate === 'function') return ts.toDate().getTime()
  if (ts instanceof Date) return ts.getTime()
  if (typeof ts === 'number') return Number.isFinite(ts) ? ts : null
  const parsed = new Date(ts).getTime()
  return Number.isFinite(parsed) ? parsed : null
}

/**
 * Deterministic Haversine-based DBSCAN geospatial hotspot detector.
 */
export function detectGeospatialHotspots(
  complaints = [],
  { epsilonMeters = 250, minPoints = 3 } = {}
) {
  if (!Array.isArray(complaints) || complaints.length === 0) {
    return { clusters: [], noiseCount: 0 }
  }

  const requestedRadius = Number(epsilonMeters)
  const maxRadiusMeters = Number.isFinite(requestedRadius) && requestedRadius > 0
    ? Math.max(1, requestedRadius)
    : 250
  const requestedMinPoints = Number(minPoints)
  const densityThreshold = Number.isInteger(requestedMinPoints) && requestedMinPoints >= 1
    ? requestedMinPoints
    : 3

  const points = []
  for (const c of complaints) {
    if (
      c?.latitude == null ||
      c?.longitude == null ||
      !Number.isFinite(Number(c.latitude)) ||
      !Number.isFinite(Number(c.longitude))
    ) {
      continue
    }
    const coords = parseCoordinates(c)
    if (coords) {
      const latitude = (coords.lat * Math.PI) / 180
      const longitude = (coords.lng * Math.PI) / 180
      const earthRadius = 6_371_000
      points.push({
        complaint: c,
        coords,
        cartesian: {
          x: earthRadius * Math.cos(latitude) * Math.cos(longitude),
          y: earthRadius * Math.cos(latitude) * Math.sin(longitude),
          z: earthRadius * Math.sin(latitude),
        },
      })
    }
  }

  if (points.length === 0) {
    return { clusters: [], noiseCount: 0 }
  }

  // Index points in Earth-centred Cartesian grid cells. Any two points within
  // epsilon are guaranteed to be in the same or an adjacent cell on each axis,
  // reducing typical neighborhood queries from O(n) to O(local density).
  const spatialGrid = new Map()
  const cellKey = (x, y, z) =>
    `${Math.floor(x / maxRadiusMeters)}:${Math.floor(y / maxRadiusMeters)}:${Math.floor(z / maxRadiusMeters)}`

  points.forEach((point, index) => {
    const key = cellKey(point.cartesian.x, point.cartesian.y, point.cartesian.z)
    const bucket = spatialGrid.get(key) || []
    bucket.push(index)
    spatialGrid.set(key, bucket)
  })

  const visited = new Uint8Array(points.length)
  const assigned = new Int32Array(points.length).fill(-1)

  const regionQuery = (idx) => {
    const origin = points[idx]
    const { x, y, z } = origin.cartesian
    const cx = Math.floor(x / maxRadiusMeters)
    const cy = Math.floor(y / maxRadiusMeters)
    const cz = Math.floor(z / maxRadiusMeters)
    const neighbors = []

    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dz = -1; dz <= 1; dz += 1) {
          const bucket = spatialGrid.get(`${cx + dx}:${cy + dy}:${cz + dz}`) || []
          for (const candidateIndex of bucket) {
            const distance = haversineDistance(origin.coords, points[candidateIndex].coords)
            if (distance !== null && distance <= maxRadiusMeters) {
              neighbors.push(candidateIndex)
            }
          }
        }
      }
    }

    return neighbors
  }

  const rawClusters = []

  for (let i = 0; i < points.length; i += 1) {
    if (visited[i]) continue
    visited[i] = 1

    const neighbors = regionQuery(i)
    if (neighbors.length < densityThreshold) {
      continue
    }

    const clusterId = rawClusters.length
    const members = []
    const queue = [...neighbors]
    const queued = new Set(neighbors)

    for (let queueIndex = 0; queueIndex < queue.length; queueIndex += 1) {
      const curr = queue[queueIndex]
      if (!visited[curr]) {
        visited[curr] = 1
        const currNeighbors = regionQuery(curr)
        if (currNeighbors.length >= densityThreshold) {
          for (const n of currNeighbors) {
            if (!queued.has(n)) {
              queued.add(n)
              queue.push(n)
            }
          }
        }
      }
      if (assigned[curr] === -1) {
        assigned[curr] = clusterId
        members.push(points[curr])
      }
    }

    if (members.length > 0) {
      rawClusters.push(members)
    }
  }

  const clusters = rawClusters
    .map((members, idx) => {
      const latSum = members.reduce((s, m) => s + m.coords.lat, 0)
      const lngSum = members.reduce((s, m) => s + m.coords.lng, 0)
      const centroid = {
        lat: Number((latSum / members.length).toFixed(6)),
        lng: Number((lngSum / members.length).toFixed(6)),
      }

      let maxDistMeters = 0
      const categoryCounts = new Map()
      for (const m of members) {
        const d = haversineDistance(centroid, m.coords)
        if (d !== null && d > maxDistMeters) maxDistMeters = d
        const cat = m.complaint?.category || 'Other'
        categoryCounts.set(cat, (categoryCounts.get(cat) || 0) + 1)
      }

      let dominantCategory = 'Other'
      let topCount = -1
      for (const [cat, count] of categoryCounts.entries()) {
        if (count > topCount) {
          topCount = count
          dominantCategory = cat
        }
      }

      return {
        id: `hotspot-${idx + 1}`,
        centroid,
        count: members.length,
        radiusMeters: Math.round(maxDistMeters),
        dominantCategory,
        complaintIds: members.map((m) => m.complaint?.id || m.complaint?.complaintId).filter(Boolean),
      }
    })
    .sort((a, b) => b.count - a.count)

  const clusteredCount = clusters.reduce((s, c) => s + c.count, 0)
  return {
    clusters,
    noiseCount: points.length - clusteredCount,
  }
}

function resolveTargetHours(complaint) {
  const dept = String(complaint?.department || '').toLowerCase()
  for (const [key, hours] of Object.entries(DEFAULT_DEPARTMENT_TARGETS)) {
    if (dept.includes(key.toLowerCase())) return hours
  }
  return 24
}

/**
 * Forecasts SLA breach risk for an active complaint using elapsed age,
 * department SLA target, and historical ward resolution velocity.
 */
export function forecastSlaBreachRisk(
  complaint,
  { avgWardResolutionHours = 24, nowMs = Date.now() } = {}
) {
  const targetHours = resolveTargetHours(complaint)
  const createdMs = toMillis(complaint?.createdAt) ?? nowMs
  const department = String(complaint?.department || '')
  // SLA targets are business hours, not wall-clock hours. Exclude weekends,
  // public holidays and department-specific schedule closures.
  const elapsedBusinessMs = calculateBusinessDurationMs(
    createdMs,
    nowMs,
    DEFAULT_SLA_POLICY,
    department
  )
  const elapsedHours = Math.max(0, elapsedBusinessMs / 3_600_000)
  const remainingHours = targetHours - elapsedHours

  const velocityFactor = Math.max(0.5, Number(avgWardResolutionHours || targetHours) / targetHours)
  const rawScore = (elapsedHours / targetHours) * velocityFactor
  const riskScore = Number(Math.min(1.5, Math.max(0, rawScore)).toFixed(2))

  let riskLevel = 'low'
  if (remainingHours <= 0 || riskScore >= 1.0) {
    riskLevel = 'critical'
  } else if (riskScore >= 0.75) {
    riskLevel = 'high'
  } else if (riskScore >= 0.45) {
    riskLevel = 'medium'
  }

  return {
    riskScore,
    riskLevel,
    targetHours,
    elapsedHours: Number(elapsedHours.toFixed(2)),
    remainingHours: Number(remainingHours.toFixed(2)),
  }
}

export function summarizeHotspotsAndBreachRisk(complaints = [], options = {}) {
  const { clusters, noiseCount } = detectGeospatialHotspots(complaints, options)
  const active = (Array.isArray(complaints) ? complaints : []).filter(
    (c) => String(c?.status || '').toLowerCase() !== 'resolved'
  )

  let highRiskCount = 0
  let criticalRiskCount = 0

  for (const c of active) {
    const forecast = forecastSlaBreachRisk(c, options)
    if (forecast.riskLevel === 'critical') criticalRiskCount += 1
    else if (forecast.riskLevel === 'high') highRiskCount += 1
  }

  return {
    clusters,
    noiseCount,
    hotspotCount: clusters.length,
    highRiskCount,
    criticalRiskCount,
  }
}
