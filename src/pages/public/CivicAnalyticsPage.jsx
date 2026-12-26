import { useState, useEffect, useMemo } from 'react'
import { Link } from 'react-router-dom'
import { collection, getDocs, limit, orderBy, query, Timestamp, where } from 'firebase/firestore'
import {
  createNormalizedQueryKey,
  executeSwrDeltaQuery,
  subscribeQueryCacheInvalidation,
} from '@/utils/reportQueryCache'
import { MapContainer, TileLayer, Polygon, Tooltip, useMap } from 'react-leaflet'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import {
  Activity,
  BarChart3,
  CheckCircle2,
  Flame,
  Flag,
  Layers,
  Loader2,
  PieChart,
  Trophy,
} from 'lucide-react'
import { db } from '@/firebase/services'
import { subscribeGlobalStats } from '@/firebase/globalStats'
import { parseCoordinates, findWardForCoordinates } from '@/utils/geo'
import { getNormalizedWards } from '@/utils/wardBoundaries'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'

if (typeof window !== 'undefined') {
  window.L = L
}

const DEFAULT_CENTER = [19.076, 72.8777]
const CHART_COLORS = [
  '#2563eb',
  '#10b981',
  '#f59e0b',
  '#ef4444',
  '#8b5cf6',
  '#06b6d4',
  '#ec4899',
  '#64748b',
]

function CivicHeatLayer({ points, mode }) {
  const map = useMap()

  useEffect(() => {
    if (!map || !Array.isArray(points) || points.length === 0) return undefined

    let heatLayer = null
    let cancelled = false

    import('leaflet.heat')
      .then(() => {
        if (cancelled || typeof L.heatLayer !== 'function') return

        const gradient =
          mode === 'resolved'
            ? { 0.2: '#a7f3d0', 0.5: '#34d399', 0.8: '#059669', 1.0: '#065f46' }
            : mode === 'active'
              ? { 0.2: '#fde68a', 0.5: '#f59e0b', 0.8: '#ef4444', 1.0: '#991b1b' }
              : { 0.2: '#93c5fd', 0.5: '#f59e0b', 0.8: '#ef4444', 1.0: '#7f1d1d' }

        heatLayer = L.heatLayer(points, {
          radius: 26,
          blur: 18,
          maxZoom: 17,
          gradient,
        })
        heatLayer.addTo(map)
      })
      .catch((err) => {
        console.warn('Leaflet heat plugin failed to load:', err)
      })

    return () => {
      cancelled = true
      if (heatLayer && map.hasLayer(heatLayer)) {
        map.removeLayer(heatLayer)
      }
    }
  }, [map, points, mode])

  return null
}

function CategorySvgDonutChart({ categories = [] }) {
  const total = categories.reduce((sum, c) => sum + c.count, 0)
  const radius = 72
  const circumference = 2 * Math.PI * radius
  let cumulativePct = 0

  if (total === 0) {
    return (
      <div className="flex items-center justify-center py-10 text-sm text-gray-500">
        No category telemetry recorded yet.
      </div>
    )
  }

  return (
    <div className="grid gap-6 sm:grid-cols-[200px_1fr] items-center">
      <div className="relative mx-auto w-44 h-44">
        <svg viewBox="0 0 200 200" className="w-full h-full -rotate-90" aria-label="Category breakdown donut chart">
          <circle
            cx="100"
            cy="100"
            r={radius}
            fill="transparent"
            stroke="currentColor"
            className="text-gray-100 dark:text-gray-800"
            strokeWidth="26"
          />
          {categories.map((cat, idx) => {
            const pct = cat.count / total
            const dashArray = `${pct * circumference} ${circumference}`
            const dashOffset = -cumulativePct * circumference
            cumulativePct += pct
            return (
              <circle
                key={cat.name}
                cx="100"
                cy="100"
                r={radius}
                fill="transparent"
                stroke={CHART_COLORS[idx % CHART_COLORS.length]}
                strokeWidth="26"
                strokeDasharray={dashArray}
                strokeDashoffset={dashOffset}
              />
            )
          })}
        </svg>
        <div className="absolute inset-0 flex flex-col items-center justify-center text-center">
          <span className="text-2xl font-bold text-gray-900 dark:text-white">{total}</span>
          <span className="text-[11px] text-gray-500">Total Reports</span>
        </div>
      </div>

      <div className="space-y-2">
        {categories.map((cat, idx) => {
          const pct = Math.round((cat.count / total) * 100)
          return (
            <div key={cat.name} className="flex items-center justify-between gap-2 text-xs">
              <div className="flex items-center gap-2 min-w-0">
                <span
                  className="h-2.5 w-2.5 rounded-full shrink-0"
                  style={{ backgroundColor: CHART_COLORS[idx % CHART_COLORS.length] }}
                />
                <span className="truncate font-medium text-gray-700 dark:text-gray-300">
                  {cat.name}
                </span>
              </div>
              <span className="font-mono text-gray-500 shrink-0">
                {cat.count} ({pct}%)
              </span>
            </div>
          )
        })}
      </div>
    </div>
  )
}

function DepartmentSlaSvgChart({ departments = [] }) {
  if (departments.length === 0) {
    return (
      <div className="flex items-center justify-center py-10 text-sm text-gray-500">
        No department SLA metrics available yet.
      </div>
    )
  }

  return (
    <div className="space-y-3">
      {departments.map((dept) => {
        const barColor =
          dept.slaRate >= 85 ? '#10b981' : dept.slaRate >= 65 ? '#f59e0b' : '#ef4444'
        return (
          <div key={dept.name} className="space-y-1">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-gray-800 dark:text-gray-200 truncate">
                {dept.name}
              </span>
              <span className="font-mono text-gray-500">
                {dept.slaRate}% SLA ({dept.resolved}/{dept.total})
              </span>
            </div>
            <svg viewBox="0 0 100 6" preserveAspectRatio="none" className="w-full h-2.5 rounded-full overflow-hidden">
              <rect x="0" y="0" width="100" height="6" className="fill-gray-100 dark:fill-gray-800" />
              <rect x="0" y="0" width={Math.max(4, dept.slaRate)} height="6" rx="3" fill={barColor} />
            </svg>
          </div>
        )
      })}
    </div>
  )
}

export function CivicAnalyticsPage() {
  const wards = useMemo(() => getNormalizedWards(), [])
  const [globalStats, setGlobalStats] = useState(null)
  const [sampleIssues, setSampleIssues] = useState([])
  const [heatFilter, setHeatFilter] = useState('all')
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    // 1. Single-doc real-time listener on `stats/global` (avoids full-collection getDocs reads)
    const unsubStats = subscribeGlobalStats(
      (data) => {
        setGlobalStats(data)
      },
      () => {}
    )

    // 2. Bounded recent window (300 issues max) purely for spatial heatmap coordinate plotting with SWR delta cache
    let active = true
    const cacheKey = createNormalizedQueryKey('civic-analytics-heatmap', { limit: 300 })

    const runHeatmapLoad = (forceRevalidate = false) => {
      executeSwrDeltaQuery({
        cacheKey,
        namespace: 'civic-analytics-heatmap',
        forceRevalidate,
        mergeOptions: { sortField: 'createdAt', direction: 'desc', maxItems: 300 },
        fetchFull: async () => {
          const snap = await getDocs(query(collection(db, 'issues'), orderBy('createdAt', 'desc'), limit(300)))
          return snap.docs.map((d) => ({ id: d.id, ...d.data() }))
        },
        fetchDelta: async (watermarkMs) => {
          const cursorTs = Timestamp?.fromMillis ? Timestamp.fromMillis(watermarkMs) : new Date(watermarkMs)
          const snap = await getDocs(
            query(
              collection(db, 'issues'),
              where('updatedAt', '>', cursorTs),
              orderBy('updatedAt', 'desc'),
              limit(300)
            )
          )
          return snap.docs.map((d) => ({ id: d.id, ...d.data() }))
        },
        onData: (records) => {
          if (!active) return
          setSampleIssues(records)
          setLoading(false)
        },
      }).catch(() => {
        if (!active) return
        setSampleIssues([])
        setLoading(false)
      })
    }

    runHeatmapLoad(false)
    const unsubscribeCache = subscribeQueryCacheInvalidation(
      () => {
        if (active) runHeatmapLoad(true)
      },
      { namespace: 'civic-analytics-heatmap' }
    )

    return () => {
      active = false
      unsubStats()
      unsubscribeCache()
    }
  }, [])

  // Derive KPIs from `stats/global` first, falling back to bounded sample if `stats/global` isn't initialized yet
  const summary = useMemo(() => {
    const total =
      typeof globalStats?.totalCount === 'number'
        ? globalStats.totalCount
        : sampleIssues.length
    const resolved =
      typeof globalStats?.resolvedCount === 'number'
        ? globalStats.resolvedCount
        : sampleIssues.filter((i) => i.status === 'Resolved').length
    const active =
      typeof globalStats?.activeCount === 'number'
        ? globalStats.activeCount
        : sampleIssues.filter((i) => i.status !== 'Resolved' && i.status !== 'Rejected').length
    const pending =
      typeof globalStats?.pendingCount === 'number'
        ? globalStats.pendingCount
        : sampleIssues.filter((i) => i.status === 'Pending' || i.status === 'Reopened').length
    const resolutionRate = total > 0 ? Math.round((resolved / total) * 100) : 0

    return { total, resolved, active, pending, resolutionRate }
  }, [globalStats, sampleIssues])

  const categoryBreakdown = useMemo(() => {
    if (globalStats?.categories && Object.keys(globalStats.categories).length > 0) {
      return Object.entries(globalStats.categories)
        .map(([name, count]) => ({ name, count: Number(count) || 0 }))
        .filter((c) => c.count > 0)
        .sort((a, b) => b.count - a.count)
    }

    const map = new Map()
    for (const issue of sampleIssues) {
      const cat = issue.category || 'Other'
      map.set(cat, (map.get(cat) || 0) + 1)
    }
    return Array.from(map.entries())
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count)
  }, [globalStats, sampleIssues])

  const departmentLeaderboard = useMemo(() => {
    if (globalStats?.departments && Object.keys(globalStats.departments).length > 0) {
      return Object.entries(globalStats.departments)
        .map(([name, stats]) => {
          const total = Number(stats?.total) || 0
          const resolved = Number(stats?.resolved) || 0
          const slaOnTime = Number(stats?.slaOnTime) || resolved
          const slaRate = total > 0 ? Math.round((slaOnTime / Math.max(1, resolved || total)) * 100) : 100
          return { name, total, resolved, slaRate: Math.min(100, slaRate) }
        })
        .sort((a, b) => b.slaRate - a.slaRate || b.resolved - a.resolved)
    }

    const deptMap = new Map()
    for (const issue of sampleIssues) {
      const dept = issue.department || 'General Municipal Operations'
      if (!deptMap.has(dept)) deptMap.set(dept, { total: 0, resolved: 0 })
      const d = deptMap.get(dept)
      d.total += 1
      if (issue.status === 'Resolved') d.resolved += 1
    }
    return Array.from(deptMap.entries())
      .map(([name, d]) => ({
        name,
        total: d.total,
        resolved: d.resolved,
        slaRate: d.total > 0 ? Math.round((d.resolved / d.total) * 100) : 0,
      }))
      .sort((a, b) => b.slaRate - a.slaRate || b.resolved - a.resolved)
  }, [globalStats, sampleIssues])

  const heatPoints = useMemo(() => {
    const pts = []
    for (const issue of sampleIssues) {
      const isResolved = issue.status === 'Resolved'
      if (heatFilter === 'active' && isResolved) continue
      if (heatFilter === 'resolved' && !isResolved) continue
      const coords = parseCoordinates(issue)
      if (!coords) continue
      const intensity = isResolved ? 0.6 : 1.0
      pts.push([coords.lat, coords.lng, intensity])
    }
    return pts
  }, [sampleIssues, heatFilter])

  const wardStats = useMemo(() => {
    const counts = new Map()
    for (const w of wards) {
      counts.set(w.wardId, { ward: w, active: 0, resolved: 0 })
    }
    for (const issue of sampleIssues) {
      let wardId = issue.wardId || issue.ward
      if (!wardId) {
        const coords = parseCoordinates(issue)
        const matched = coords ? findWardForCoordinates(coords) : null
        wardId = matched?.wardId
      }
      if (!wardId || !counts.has(wardId)) continue
      const entry = counts.get(wardId)
      if (issue.status === 'Resolved') entry.resolved += 1
      else entry.active += 1
    }
    return Array.from(counts.values())
  }, [wards, sampleIssues])

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-gray-950" data-testid="civic-analytics-page">
      <header className="sticky top-0 z-40 border-b border-gray-200 dark:border-gray-800 bg-white/95 dark:bg-gray-950/95 backdrop-blur">
        <div className="mx-auto flex h-16 max-w-7xl items-center justify-between px-4 sm:px-6 lg:px-8">
          <Link to="/" className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-primary-600">
              <Flag className="h-4 w-4 text-white" />
            </div>
            <span className="text-base font-bold text-gray-900 dark:text-white">
              CivicConnect <span className="font-normal text-gray-500">| Ward Analytics</span>
            </span>
          </Link>

          <div className="flex items-center gap-3">
            <Link to="/transparency" className="text-xs font-medium text-gray-600 hover:text-gray-900 dark:text-gray-400 dark:hover:text-white">
              Open Data
            </Link>
            <Link to="/auth">
              <Button size="sm" variant="outline">Sign In</Button>
            </Link>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-7xl px-4 py-8 sm:px-6 lg:px-8 space-y-6">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <h1 className="text-2xl sm:text-3xl font-bold text-gray-900 dark:text-white">
              Public Civic Heatmap &amp; Ward Analytics
            </h1>
            <p className="text-sm text-gray-600 dark:text-gray-400 mt-1">
              Live municipal issue density powered by aggregated global counters and Leaflet spatial heatmaps.
            </p>
          </div>

          <div className="flex items-center gap-2 rounded-lg border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 p-1">
            {[
              { id: 'all', label: 'All Issues' },
              { id: 'active', label: 'Active Hotspots' },
              { id: 'resolved', label: 'Resolved' },
            ].map((tab) => (
              <Button
                key={tab.id}
                type="button"
                size="sm"
                variant={heatFilter === tab.id ? 'default' : 'ghost'}
                onClick={() => setHeatFilter(tab.id)}
                className="h-7 text-xs"
              >
                {tab.label}
              </Button>
            ))}
          </div>
        </div>

        {/* Atomic Global Counter KPIs */}
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <Card>
            <CardContent className="p-4 flex items-center justify-between">
              <div>
                <p className="text-xs text-gray-500">Total Reports</p>
                <p className="text-2xl font-bold text-gray-900 dark:text-white">{summary.total}</p>
              </div>
              <BarChart3 className="h-7 w-7 text-blue-600/80" />
            </CardContent>
          </Card>

          <Card>
            <CardContent className="p-4 flex items-center justify-between">
              <div>
                <p className="text-xs text-gray-500">Active Issues</p>
                <p className="text-2xl font-bold text-amber-600">{summary.active}</p>
              </div>
              <Flame className="h-7 w-7 text-amber-500/80" />
            </CardContent>
          </Card>

          <Card>
            <CardContent className="p-4 flex items-center justify-between">
              <div>
                <p className="text-xs text-gray-500">Resolved Issues</p>
                <p className="text-2xl font-bold text-emerald-600">{summary.resolved}</p>
              </div>
              <CheckCircle2 className="h-7 w-7 text-emerald-500/80" />
            </CardContent>
          </Card>

          <Card>
            <CardContent className="p-4 flex items-center justify-between">
              <div>
                <p className="text-xs text-gray-500">Resolution Rate</p>
                <p className="text-2xl font-bold text-indigo-600">{summary.resolutionRate}%</p>
              </div>
              <Activity className="h-7 w-7 text-indigo-500/80" />
            </CardContent>
          </Card>
        </div>

        {/* Leaflet Heatmap */}
        <Card>
          <CardHeader className="pb-2">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <CardTitle className="text-base flex items-center gap-2">
                <Layers className="h-4 w-4 text-primary-600" />
                Civic Issue Density Heatmap ({heatPoints.length} plotted points)
              </CardTitle>
              <Badge variant="outline" className="text-xs">
                Mode: {heatFilter === 'active' ? 'Active Issues' : heatFilter === 'resolved' ? 'Resolved Issues' : 'Combined'}
              </Badge>
            </div>
          </CardHeader>
          <CardContent>
            {loading ? (
              <div className="h-96 flex items-center justify-center text-sm text-gray-500">
                <Loader2 className="h-5 w-5 animate-spin mr-2" /> Loading Leaflet heatmap...
              </div>
            ) : (
              <div
                data-testid="public-analytics-heatmap"
                className="h-[420px] w-full rounded-xl overflow-hidden border border-gray-200 dark:border-gray-800"
              >
                <MapContainer
                  center={DEFAULT_CENTER}
                  zoom={12}
                  style={{ height: '100%', width: '100%' }}
                  scrollWheelZoom={false}
                >
                  <TileLayer
                    attribution="&copy; OpenStreetMap contributors"
                    url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
                  />
                  <CivicHeatLayer points={heatPoints} mode={heatFilter} />
                  {wardStats.map(({ ward, active, resolved }) =>
                    Array.isArray(ward.leafletRing) && ward.leafletRing.length >= 3 ? (
                      <Polygon
                        key={ward.wardId}
                        positions={ward.leafletRing}
                        pathOptions={{
                          color: ward.accentColor || '#2563eb',
                          weight: 1.5,
                          fillOpacity: 0.08,
                        }}
                      >
                        <Tooltip>
                          <div className="text-xs">
                            <p className="font-semibold">{ward.wardName} ({ward.wardId})</p>
                            <p>Active: {active} • Resolved: {resolved}</p>
                          </div>
                        </Tooltip>
                      </Polygon>
                    ) : null
                  )}
                </MapContainer>
              </div>
            )}
          </CardContent>
        </Card>

        {/* SVG Charts: Department SLA Leaderboard & Category Breakdown */}
        <div className="grid gap-6 lg:grid-cols-2">
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-base flex items-center gap-2">
                <Trophy className="h-4 w-4 text-amber-500" />
                Department SLA Leaderboard
              </CardTitle>
            </CardHeader>
            <CardContent>
              <DepartmentSlaSvgChart departments={departmentLeaderboard} />
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-base flex items-center gap-2">
                <PieChart className="h-4 w-4 text-primary-600" />
                Category Breakdown
              </CardTitle>
            </CardHeader>
            <CardContent>
              <CategorySvgDonutChart categories={categoryBreakdown} />
            </CardContent>
          </Card>
        </div>
      </main>
    </div>
  )
}
