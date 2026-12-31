import { haversineDistance, parseCoordinates } from './geo'
import { normalizeDepartmentName, resolveDepartmentForCategory } from './departmentTaxonomy'

export { normalizeDepartmentName, resolveDepartmentForCategory }

// Firestore rules may read 20 documents per transaction, and dispatching uses 2 per ticket plus the admin's profile.
export const MAX_WORK_ORDER_TICKETS = 9

const HIGH_PRIORITY_SET = new Set(['urgent', 'high', 'critical'])
const PENDING_STATUS_SET = new Set(['pending', 'reopened'])

const CATEGORY_TO_DEPARTMENT = {
  'Potholes & Road Damage': 'Roads & Infrastructure',
  'Streetlight Issues': 'Street Lighting & Electrical',
  'Water Leakage': 'Water Supply & Drainage',
  'Garbage & Sanitation': 'Sanitation & Waste Management',
  'Noise Pollution': 'Municipal Enforcement',
  'Illegal Construction': 'Urban Planning & Building',
  'Traffic Issues': 'Traffic & Mobility',
  Other: 'General Municipal Operations',
}

export function inferDepartmentFromIssue(issue) {
  if (issue?.department && String(issue.department).trim()) {
    return String(issue.department).trim()
  }
  return CATEGORY_TO_DEPARTMENT[issue?.category] || 'General Municipal Operations'
}

/**
 * Optimizes stop visiting order using Nearest-Neighbor greedy routing.
 *
 * @param {Array<Object>} tickets
 * @param {Object|null} startCoord
 * @returns {Array<Object>}
 */
export function optimizeRouteOrder(tickets = [], startCoord = null) {
  if (!Array.isArray(tickets) || tickets.length === 0) return []

  const withCoords = []
  const withoutCoords = []

  for (const t of tickets) {
    const coords = parseCoordinates(t)
    if (coords) {
      withCoords.push({ ...t, _coords: coords })
    } else {
      withoutCoords.push(t)
    }
  }

  if (withCoords.length <= 1) {
    return [...withCoords, ...withoutCoords].map((item, idx) => ({
      ...item,
      order: idx + 1,
    }))
  }

  const remaining = [...withCoords]
  const ordered = []

  let current = parseCoordinates(startCoord)
  if (!current) {
    // Start at the highest-priority or northernmost ticket
    remaining.sort((a, b) => {
      const aHigh = HIGH_PRIORITY_SET.has(String(a.priority || a.severity || '').toLowerCase()) ? 0 : 1
      const bHigh = HIGH_PRIORITY_SET.has(String(b.priority || b.severity || '').toLowerCase()) ? 0 : 1
      if (aHigh !== bHigh) return aHigh - bHigh
      return b._coords.lat - a._coords.lat
    })
    const first = remaining.shift()
    ordered.push(first)
    current = first._coords
  }

  while (remaining.length > 0) {
    let bestIdx = 0
    let bestDist = Infinity
    for (let i = 0; i < remaining.length; i++) {
      const d = haversineDistance(current, remaining[i]._coords) ?? Infinity
      if (d < bestDist) {
        bestDist = d
        bestIdx = i
      }
    }
    const [nextStop] = remaining.splice(bestIdx, 1)
    ordered.push(nextStop)
    current = nextStop._coords
  }

  return [...ordered, ...withoutCoords].map((item, idx) => {
    const clean = { ...item }
    delete clean._coords
    return {
      ...clean,
      order: idx + 1,
    }
  })
}

/**
 * Spatial DBSCAN clustering of pending high-priority issues within `radiusMeters` (default 2000m = 2 km).
 *
 * @param {Array<Object>} issues
 * @param {Object} [options]
 * @param {number} [options.radiusMeters=2000]
 * @param {boolean} [options.highPriorityOnly=true]
 * @param {string} [options.scheduledDate]
 * @returns {Array<Object>} Draft work orders with route-optimized stops
 */
export function clusterPendingIssuesIntoWorkOrders(issues = [], options = {}) {
  const {
    radiusMeters = 2000,
    highPriorityOnly = true,
    scheduledDate = new Date().toISOString().slice(0, 10),
  } = options

  if (!Array.isArray(issues) || issues.length === 0) return []

  const eligible = issues.filter((issue) => {
    if (!issue) return false
    const status = String(issue.status || '').trim().toLowerCase()
    if (!PENDING_STATUS_SET.has(status)) return false
    if (!parseCoordinates(issue)) return false
    if (highPriorityOnly) {
      const prio = String(issue.priority || issue.severity || '').trim().toLowerCase()
      return HIGH_PRIORITY_SET.has(prio)
    }
    return true
  })

  if (eligible.length === 0) return []

  // Partition by department and ward, because one officer must be allowed to work on every stop
  const groups = new Map()
  for (const issue of eligible) {
    const department = inferDepartmentFromIssue(issue)
    const issueWardId = issue.wardId ?? null
    const key = JSON.stringify([department, issueWardId])
    if (!groups.has(key)) groups.set(key, { department, issueWardId, groupIssues: [] })
    groups.get(key).groupIssues.push(issue)
  }

  const workOrders = []

  for (const { department, issueWardId, groupIssues } of groups.values()) {
    const visited = new Set()

    const getNeighbors = (origin) =>
      groupIssues.filter((candidate) => {
        const d = haversineDistance(origin, candidate)
        return d !== null && d <= radiusMeters
      })

    for (const seed of groupIssues) {
      if (visited.has(seed.id)) continue
      visited.add(seed.id)

      const cluster = [seed]
      const queue = [...getNeighbors(seed)]

      while (queue.length > 0) {
        const current = queue.shift()
        if (!visited.has(current.id)) {
          visited.add(current.id)
          cluster.push(current)
          const subNeighbors = getNeighbors(current)
          for (const n of subNeighbors) {
            if (!visited.has(n.id)) {
              queue.push(n)
            }
          }
        }
      }

      const route = optimizeRouteOrder(cluster)
      for (let start = 0; start < route.length; start += MAX_WORK_ORDER_TICKETS) {
        const orderStops = route
          .slice(start, start + MAX_WORK_ORDER_TICKETS)
          .map((stop, index) => ({ ...stop, order: index + 1 }))
        const primaryWard = orderStops[0]?.wardId || orderStops[0]?.ward || 'WARD-01'
        const primaryWardName = orderStops[0]?.wardName || primaryWard

        workOrders.push({
          tempId: `draft-${workOrders.length + 1}-${primaryWard}`,
          wardId: primaryWard,
          issueWardId,
          wardName: primaryWardName,
          department,
          assignedCrewId: '',
          assignedCrewName: '',
          ticketIds: orderStops.map((s) => s.id),
          stops: orderStops.map((s) => ({
            issueId: s.id,
            complaintId: s.complaintId || s.id,
            title: s.title || 'Civic Issue',
            category: s.category || 'General',
            priority: s.priority || s.severity || 'High',
            address: s.address || '',
            latitude: Number(s.latitude ?? s.lat),
            longitude: Number(s.longitude ?? s.lng),
            order: s.order,
            status: s.status || 'Pending',
            checked: false,
          })),
          status: 'Draft',
          fieldProgressStatus: 'En Route',
          scheduledDate,
        })
      }
    }
  }

  return workOrders.sort((a, b) => b.ticketIds.length - a.ticketIds.length)
}

/**
 * Builds direct `geo:` intent and Google Maps multi-stop / single-stop navigation URLs.
 */
export function buildStopGeoIntentUrl(lat, lng, label = 'Civic Issue') {
  if (!Number.isFinite(Number(lat)) || !Number.isFinite(Number(lng))) return '#'
  return `geo:${lat},${lng}?q=${lat},${lng}(${encodeURIComponent(label)})`
}

export function buildStopGoogleMapsUrl(lat, lng) {
  if (!Number.isFinite(Number(lat)) || !Number.isFinite(Number(lng))) return '#'
  return `https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}`
}

export function buildWorkOrderNavigationUrls(stops = []) {
  const validStops = (Array.isArray(stops) ? stops : []).filter((s) =>
    Number.isFinite(Number(s?.latitude)) && Number.isFinite(Number(s?.longitude))
  )

  if (validStops.length === 0) {
    return { googleMapsMultiStopUrl: null, firstStopGeoUrl: null }
  }

  const last = validStops[validStops.length - 1]
  const waypoints = validStops
    .slice(0, -1)
    .map((s) => `${s.latitude},${s.longitude}`)
    .join('|')

  const params = new URLSearchParams({
    api: '1',
    destination: `${last.latitude},${last.longitude}`,
  })
  if (waypoints) {
    params.set('waypoints', waypoints)
  }

  return {
    googleMapsMultiStopUrl: `https://www.google.com/maps/dir/?${params.toString()}`,
    firstStopGeoUrl: buildStopGeoIntentUrl(validStops[0].latitude, validStops[0].longitude, validStops[0].title),
  }
}

const DUP_EARTH_RADIUS_M = 6_371_000

function toRad(deg) {
  return (deg * Math.PI) / 180
}

function pairDistanceMeters(a, b) {
  const lat1 = Number(a?.latitude ?? a?.lat)
  const lng1 = Number(a?.longitude ?? a?.lng)
  const lat2 = Number(b?.latitude ?? b?.lat)
  const lng2 = Number(b?.longitude ?? b?.lng)
  if (
    !Number.isFinite(lat1) ||
    !Number.isFinite(lng1) ||
    !Number.isFinite(lat2) ||
    !Number.isFinite(lng2)
  ) {
    return null
  }
  const dLat = toRad(lat2 - lat1)
  const dLng = toRad(lng2 - lng1)
  const sinA = Math.sin(dLat / 2)
  const sinB = Math.sin(dLng / 2)
  const h = sinA * sinA + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * sinB * sinB
  return 2 * DUP_EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)))
}

function extractMillis(report) {
  const raw = report?.createdAt ?? report?.timestamp
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (raw instanceof Date) return raw.getTime()
  if (raw && typeof raw.toMillis === 'function') return raw.toMillis()
  if (typeof raw === 'string') {
    const parsed = Date.parse(raw)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function buildTextGrams(report) {
  const raw = `${report?.title || ''} ${report?.description || ''}`
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const grams = new Set()
  if (!raw) return grams
  for (const token of raw.split(' ')) {
    if (token.length >= 2) grams.add(`w:${token}`)
  }
  const compact = raw.replace(/\s+/g, '')
  if (compact.length >= 3) {
    for (let i = 0; i <= compact.length - 3; i += 1) {
      grams.add(`t:${compact.slice(i, i + 3)}`)
    }
  }
  return grams
}

function jaccardSimilarity(setA, setB) {
  if (setA.size === 0 || setB.size === 0) return 0
  let intersection = 0
  for (const item of setA) {
    if (setB.has(item)) intersection += 1
  }
  const union = setA.size + setB.size - intersection
  return union > 0 ? intersection / union : 0
}

/**
 * Computes an explainable multi-signal duplicate similarity score in [0, 1].
 */
export function scoreDuplicatePair(
  a,
  b,
  {
    maxDistanceMeters = 250,
    maxWindowMs = 72 * 60 * 60 * 1000,
    threshold = 0.65,
    weights = { spatial: 0.35, temporal: 0.15, category: 0.2, text: 0.3 },
  } = {}
) {
  const distanceMeters = pairDistanceMeters(a, b)
  const spatial =
    distanceMeters === null
      ? 0
      : Math.max(0, 1 - distanceMeters / Math.max(1, maxDistanceMeters))

  const tsA = extractMillis(a)
  const tsB = extractMillis(b)
  const temporal =
    tsA === null || tsB === null
      ? 0
      : Math.max(0, 1 - Math.abs(tsA - tsB) / Math.max(1, maxWindowMs))

  const catA = String(a?.category || '').trim().toLowerCase()
  const catB = String(b?.category || '').trim().toLowerCase()
  const category = catA && catB && catA === catB ? 1 : 0

  const text = jaccardSimilarity(buildTextGrams(a), buildTextGrams(b))

  const weightSum =
    weights.spatial + weights.temporal + weights.category + weights.text || 1
  const composite = Number(
    (
      (spatial * weights.spatial +
        temporal * weights.temporal +
        category * weights.category +
        text * weights.text) /
      weightSum
    ).toFixed(4)
  )

  return {
    spatial: Number(spatial.toFixed(4)),
    temporal: Number(temporal.toFixed(4)),
    category,
    text: Number(text.toFixed(4)),
    composite,
    distanceMeters: distanceMeters === null ? null : Math.round(distanceMeters),
    isDuplicate: composite >= threshold,
  }
}

/**
 * Deterministically clusters candidate duplicate reports using union-find,
 * producing identical output regardless of input array order.
 */
export function clusterDuplicateReports(reports = [], options = {}) {
  const normalized = (Array.isArray(reports) ? reports : [])
    .filter((r) => r && typeof r === 'object' && r.id)
    .slice()
    .sort((a, b) => String(a.id).localeCompare(String(b.id)))

  const n = normalized.length
  const parent = Array.from({ length: n }, (_, i) => i)

  const find = (x) => {
    let root = x
    while (parent[root] !== root) root = parent[root]
    while (parent[x] !== root) {
      const next = parent[x]
      parent[x] = root
      x = next
    }
    return root
  }

  const union = (x, y) => {
    const rx = find(x)
    const ry = find(y)
    if (rx !== ry) {
      if (rx < ry) parent[ry] = rx
      else parent[rx] = ry
    }
  }

  const pairs = []
  for (let i = 0; i < n; i += 1) {
    for (let j = i + 1; j < n; j += 1) {
      const score = scoreDuplicatePair(normalized[i], normalized[j], options)
      if (score.isDuplicate) {
        union(i, j)
        pairs.push({
          aId: normalized[i].id,
          bId: normalized[j].id,
          score,
        })
      }
    }
  }

  const groups = new Map()
  for (let i = 0; i < n; i += 1) {
    const root = find(i)
    if (!groups.has(root)) groups.set(root, [])
    groups.get(root).push(normalized[i])
  }

  const clusters = Array.from(groups.values())
    .map((members) => {
      const orderedMembers = members.slice().sort((a, b) => {
        const tsA = extractMillis(a) ?? Infinity
        const tsB = extractMillis(b) ?? Infinity
        if (tsA !== tsB) return tsA - tsB
        return String(a.id).localeCompare(String(b.id))
      })
      const primary = orderedMembers[0]
      return {
        clusterId: `DUP-${primary.id}`,
        primaryReportId: primary.id,
        memberIds: orderedMembers.map((m) => m.id).sort((a, b) => String(a).localeCompare(String(b))),
        size: orderedMembers.length,
        isDuplicateCluster: orderedMembers.length > 1,
      }
    })
    .sort((a, b) => String(a.primaryReportId).localeCompare(String(b.primaryReportId)))

  return { clusters, pairs }
}
