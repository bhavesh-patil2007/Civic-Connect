/**
 * Municipal Ward Boundaries & Administrative Zone Metadata (GeoJSON)
 *
 * Provides simplified polygonal ward boundaries with tactile civic cartography
 * styling, ward councilor offices, zone supervisors, and citizen helplines.
 */

export const WARD_BOUNDARIES_GEOJSON = {
  type: 'FeatureCollection',
  features: [
    {
      type: 'Feature',
      id: 'WARD-01',
      properties: {
        wardId: 'WARD-01',
        wardName: 'Central Civic Core & Connaught Ward',
        zoneName: 'New Delhi Central Zone (Zone A)',
        councilorOffice: 'Ward 01 Civic Kendra, Sansad Marg, Block B',
        zoneSupervisor: 'Rajeshwar Kulkarni (Zonal Dy. Commissioner)',
        helpline: '1800-11-2201',
        accentColor: '#1d4ed8',
        fillTint: '#dbeafe',
      },
      geometry: {
        type: 'Polygon',
        coordinates: [
          [
            [77.202, 28.610],
            [77.216, 28.610],
            [77.216, 28.622],
            [77.202, 28.622],
            [77.202, 28.610],
          ],
        ],
      },
    },
    {
      type: 'Feature',
      id: 'WARD-02',
      properties: {
        wardId: 'WARD-02',
        wardName: 'India Gate & Pragati Heritage Ward',
        zoneName: 'East Civic Heritage Zone (Zone B)',
        councilorOffice: 'Ward 02 Municipal Sub-Office, Tilak Marg',
        zoneSupervisor: 'Meenakshi Deshmukh (Zonal Dy. Commissioner)',
        helpline: '1800-11-2202',
        accentColor: '#047857',
        fillTint: '#d1fae5',
      },
      geometry: {
        type: 'Polygon',
        coordinates: [
          [
            [77.216, 28.610],
            [77.232, 28.610],
            [77.232, 28.622],
            [77.216, 28.622],
            [77.216, 28.610],
          ],
        ],
      },
    },
    {
      type: 'Feature',
      id: 'WARD-03',
      properties: {
        wardId: 'WARD-03',
        wardName: 'Chanakyapuri & Diplomatic Enclave Ward',
        zoneName: 'South-West Civic Zone (Zone C)',
        councilorOffice: 'Ward 03 Nagar Nigam Bhawan, Vinay Marg',
        zoneSupervisor: 'Vikramaditya Nair (Zonal Dy. Commissioner)',
        helpline: '1800-11-2203',
        accentColor: '#b45309',
        fillTint: '#fef3c7',
      },
      geometry: {
        type: 'Polygon',
        coordinates: [
          [
            [77.188, 28.596],
            [77.209, 28.596],
            [77.209, 28.610],
            [77.188, 28.610],
            [77.188, 28.596],
          ],
        ],
      },
    },
    {
      type: 'Feature',
      id: 'WARD-04',
      properties: {
        wardId: 'WARD-04',
        wardName: 'Lodhi Gardens & Khan Market Ward',
        zoneName: 'South-East Civic Zone (Zone D)',
        councilorOffice: 'Ward 04 Citizen Facilitation Center, Lodhi Road',
        zoneSupervisor: 'Ananya Chatterjee (Zonal Dy. Commissioner)',
        helpline: '1800-11-2204',
        accentColor: '#6d28d9',
        fillTint: '#ede9fe',
      },
      geometry: {
        type: 'Polygon',
        coordinates: [
          [
            [77.209, 28.596],
            [77.232, 28.596],
            [77.232, 28.610],
            [77.209, 28.610],
            [77.209, 28.596],
          ],
        ],
      },
    },
  ],
}

/**
 * Converts GeoJSON [lng, lat] polygon rings into Leaflet [lat, lng] positions
 * and returns normalized ward metadata for rendering.
 */
export function getNormalizedWards(featureCollection = WARD_BOUNDARIES_GEOJSON) {
  const features = featureCollection?.features
  if (!Array.isArray(features)) return []

  return features
    .filter((f) => f?.geometry?.type === 'Polygon' && Array.isArray(f.geometry.coordinates?.[0]))
    .map((feature, index) => {
      const props = feature.properties || {}
      const ring = feature.geometry.coordinates[0]
      const positions = ring.map(([lng, lat]) => [lat, lng])

      const latSum = positions.reduce((sum, pt) => sum + pt[0], 0)
      const lngSum = positions.reduce((sum, pt) => sum + pt[1], 0)
      const center =
        positions.length > 0
          ? [latSum / positions.length, lngSum / positions.length]
          : [28.6139, 77.209]

      return {
        wardId: props.wardId || feature.id || `WARD-${index + 1}`,
        wardName: props.wardName || `Municipal Ward ${index + 1}`,
        zoneName: props.zoneName || 'Municipal Zone',
        councilorOffice: props.councilorOffice || 'Ward Civic Office',
        zoneSupervisor: props.zoneSupervisor || 'Zone Supervisor',
        helpline: props.helpline || '112',
        accentColor: props.accentColor || '#1d4ed8',
        fillTint: props.fillTint || '#dbeafe',
        positions,
        center,
      }
    })
}

/**
 * Computes tactile SVG path options for a ward polygon based on active selection state.
 */
export function getWardPolygonStyle(ward, isSelected = false) {
  const color = ward?.accentColor || '#1d4ed8'
  const fillColor = ward?.fillTint || '#dbeafe'

  if (isSelected) {
    return {
      color,
      weight: 3.5,
      opacity: 1,
      dashArray: '10 5',
      fillColor,
      fillOpacity: 0.34,
    }
  }

  return {
    color,
    weight: 2,
    opacity: 0.85,
    dashArray: '7 6',
    fillColor,
    fillOpacity: 0.14,
  }
}

/**
 * Retrieves normalized ward metadata by ward ID.
 *
 * @param {string} wardId
 * @param {Object} [featureCollection]
 * @returns {Object | null}
 */
export function getWardById(wardId, featureCollection = WARD_BOUNDARIES_GEOJSON) {
  if (!wardId || typeof wardId !== 'string') return null
  const wards = getNormalizedWards(featureCollection)
  const normalizedId = wardId.trim().toUpperCase()
  return wards.find((w) => w.wardId.toUpperCase() === normalizedId) || null
}

/**
 * Retrieves all wards belonging to a given zone name.
 *
 * @param {string} zoneName
 * @param {Object} [featureCollection]
 * @returns {Array<Object>}
 */
export function getWardsByZone(zoneName, featureCollection = WARD_BOUNDARIES_GEOJSON) {
  if (!zoneName || typeof zoneName !== 'string') return []
  const wards = getNormalizedWards(featureCollection)
  const target = zoneName.trim().toLowerCase()
  return wards.filter((w) => w.zoneName.toLowerCase() === target)
}

/**
 * Returns all distinct administrative zone names present in the GeoJSON dataset.
 *
 * @param {Object} [featureCollection]
 * @returns {Array<string>}
 */
export function getAllZones(featureCollection = WARD_BOUNDARIES_GEOJSON) {
  const wards = getNormalizedWards(featureCollection)
  const zones = new Set()
  for (const ward of wards) {
    if (ward.zoneName) zones.add(ward.zoneName)
  }
  return Array.from(zones)
}

const EARTH_RADIUS_METERS = 6_371_000
const DEFAULT_EPSILON = 1e-9

function toRadians(deg) {
  return (deg * Math.PI) / 180
}

function approxDistanceMeters(lat1, lng1, lat2, lng2) {
  const dLat = toRadians(lat2 - lat1)
  const dLng = toRadians(lng2 - lng1)
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRadians(lat1)) * Math.cos(toRadians(lat2)) * Math.sin(dLng / 2) ** 2
  return 2 * EARTH_RADIUS_METERS * Math.asin(Math.min(1, Math.sqrt(a)))
}

function isValidLatLng(lat, lng) {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180
  )
}

function normalizeClosedRing(ring) {
  const valid = []
  for (const pt of Array.isArray(ring) ? ring : []) {
    if (!Array.isArray(pt) || pt.length < 2) continue
    const lng = Number(pt[0])
    const lat = Number(pt[1])
    if (isValidLatLng(lat, lng)) {
      valid.push([lng, lat])
    }
  }
  if (valid.length < 3) return []
  const first = valid[0]
  const last = valid[valid.length - 1]
  if (first[0] !== last[0] || first[1] !== last[1]) {
    valid.push([first[0], first[1]])
  }
  return valid
}

function computeRingAabb(ring) {
  let minLng = Infinity
  let maxLng = -Infinity
  let minLat = Infinity
  let maxLat = -Infinity
  for (const [lng, lat] of ring) {
    if (lng < minLng) minLng = lng
    if (lng > maxLng) maxLng = lng
    if (lat < minLat) minLat = lat
    if (lat > maxLat) maxLat = lat
  }
  return { minLng, maxLng, minLat, maxLat }
}

function pointOnSegment(lng, lat, x1, y1, x2, y2, eps = DEFAULT_EPSILON) {
  const cross = (lat - y1) * (x2 - x1) - (lng - x1) * (y2 - y1)
  if (Math.abs(cross) > eps * Math.max(1, Math.hypot(x2 - x1, y2 - y1))) return false
  const minX = Math.min(x1, x2) - eps
  const maxX = Math.max(x1, x2) + eps
  const minY = Math.min(y1, y2) - eps
  const maxY = Math.max(y1, y2) + eps
  return lng >= minX && lng <= maxX && lat >= minY && lat <= maxY
}

function classifyPointInRing(lng, lat, ring, eps = DEFAULT_EPSILON) {
  let inside = false
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i]
    const [xj, yj] = ring[j]
    if (pointOnSegment(lng, lat, xi, yi, xj, yj, eps)) {
      return 'boundary'
    }
    const intersects =
      yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi
    if (intersects) inside = !inside
  }
  return inside ? 'interior' : 'outside'
}

/**
 * Builds an AABB-accelerated spatial index for fast, deterministic ward lookup.
 */
export function createWardSpatialIndex(featureCollection = WARD_BOUNDARIES_GEOJSON) {
  const features = Array.isArray(featureCollection?.features) ? featureCollection.features : []
  const entries = []

  for (let i = 0; i < features.length; i += 1) {
    const feature = features[i]
    if (feature?.geometry?.type !== 'Polygon') continue
    const ring = normalizeClosedRing(feature.geometry.coordinates?.[0])
    if (ring.length < 4) continue

    const props = feature.properties || {}
    const wardId = props.wardId || feature.id || `WARD-${i + 1}`
    const bbox = computeRingAabb(ring)
    const uniqueVerts = ring.slice(0, -1)
    const centerLat = uniqueVerts.reduce((s, p) => s + p[1], 0) / uniqueVerts.length
    const centerLng = uniqueVerts.reduce((s, p) => s + p[0], 0) / uniqueVerts.length

    entries.push({
      wardId,
      wardName: props.wardName || `Municipal Ward ${i + 1}`,
      zoneName: props.zoneName || 'Municipal Zone',
      bbox,
      ring,
      center: [centerLat, centerLng],
    })
  }

  entries.sort((a, b) => String(a.wardId).localeCompare(String(b.wardId)))
  return { entries }
}

/**
 * Resolves a coordinate against a precomputed ward spatial index (or GeoJSON)
 * with AABB pruning, boundary/vertex classification, and nearest fallback.
 */
export function resolveWardWithSpatialIndex(
  coords,
  indexOrCollection = WARD_BOUNDARIES_GEOJSON,
  { allowNearestFallback = true, maxFallbackMeters = Infinity, epsilon = DEFAULT_EPSILON } = {}
) {
  const lat = Array.isArray(coords) ? Number(coords[0]) : Number(coords?.lat ?? coords?.latitude)
  const lng = Array.isArray(coords) ? Number(coords[1]) : Number(coords?.lng ?? coords?.longitude)

  if (!isValidLatLng(lat, lng)) {
    return {
      wardId: null,
      ward: null,
      matchType: 'none',
      distanceMeters: null,
      candidateCount: 0,
      checkedPolygons: 0,
    }
  }

  const index = Array.isArray(indexOrCollection?.entries)
    ? indexOrCollection
    : createWardSpatialIndex(indexOrCollection)

  let candidateCount = 0
  let checkedPolygons = 0
  let boundaryHit = null

  for (const entry of index.entries) {
    const { minLng, maxLng, minLat, maxLat } = entry.bbox
    if (
      lng < minLng - epsilon ||
      lng > maxLng + epsilon ||
      lat < minLat - epsilon ||
      lat > maxLat + epsilon
    ) {
      continue
    }

    candidateCount += 1
    checkedPolygons += 1
    const hit = classifyPointInRing(lng, lat, entry.ring, epsilon)
    if (hit === 'interior') {
      return {
        wardId: entry.wardId,
        ward: entry,
        matchType: 'interior',
        distanceMeters: 0,
        candidateCount,
        checkedPolygons,
      }
    }
    if (hit === 'boundary' && !boundaryHit) {
      boundaryHit = entry
    }
  }

  if (boundaryHit) {
    return {
      wardId: boundaryHit.wardId,
      ward: boundaryHit,
      matchType: 'boundary',
      distanceMeters: 0,
      candidateCount,
      checkedPolygons,
    }
  }

  if (!allowNearestFallback || index.entries.length === 0) {
    return {
      wardId: null,
      ward: null,
      matchType: 'none',
      distanceMeters: null,
      candidateCount,
      checkedPolygons,
    }
  }

  let nearest = null
  let nearestDist = Infinity
  for (const entry of index.entries) {
    const dist = approxDistanceMeters(lat, lng, entry.center[0], entry.center[1])
    if (dist < nearestDist) {
      nearestDist = dist
      nearest = entry
    }
  }

  if (!nearest || nearestDist > maxFallbackMeters) {
    return {
      wardId: null,
      ward: null,
      matchType: 'none',
      distanceMeters: null,
      candidateCount,
      checkedPolygons,
    }
  }

  return {
    wardId: nearest.wardId,
    ward: nearest,
    matchType: 'nearest',
    distanceMeters: Math.round(nearestDist),
    candidateCount,
    checkedPolygons,
  }
}
