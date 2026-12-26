import { PUBLIC_WINDOW_SIZE, analyticsCoverage, coverageText, snapshotWindow } from '@/utils/municipalAnalytics'
import { useState, useEffect, useMemo } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { collection, getDocs, limit, orderBy, query, Timestamp, where } from 'firebase/firestore'
import {
  createNormalizedQueryKey,
  executeSwrDeltaQuery,
  subscribeQueryCacheInvalidation,
} from '@/utils/reportQueryCache'
import {
  BarChart3,
  CheckCircle2,
  Clock,
  Code2,
  Copy,
  Download,
  Flag,
  Globe,
  Scale,
  ShieldCheck,
  Star,
  Trophy,
  Loader2,
} from 'lucide-react'
import toast from 'react-hot-toast'
import { db } from '@/firebase/services'
import {
  buildEmbedWidgetSnippet,
  buildPublicComplaintsGeoJson,
  computeTransparencyMetrics,
} from '@/utils/openDataScrubber'
import { calculateWardHealthScorecards } from '@/utils/wardHealthScorecard'
import { getNormalizedWards } from '@/utils/wardBoundaries'
import { toCsv, downloadCsv, formatDateStamp } from '@/utils/csv'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'

function downloadBlobFile(content, filename, mimeType) {
  const blob = new Blob([content], { type: mimeType })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
  URL.revokeObjectURL(url)
}

export function TransparencyPortalPage({ embedMode = false }) {
  const [searchParams] = useSearchParams()
  const isEmbed = embedMode || searchParams.get('embed') === '1'
  const wards = useMemo(() => getNormalizedWards(), [])
  const requestedWardId = searchParams.get('wardId')
  const validWardIds = useMemo(() => new Set(wards.map((w) => w.wardId)), [wards])
  const isInvalidWardParam = Boolean(requestedWardId && !validWardIds.has(requestedWardId))
  const [selectedWardId, setSelectedWardId] = useState(() =>
    requestedWardId && validWardIds.has(requestedWardId)
      ? requestedWardId
      : wards[0]?.wardId || 'WARD-01'
  )

  const [rawComplaints, setRawComplaints] = useState([])
  const [source, setSource] = useState({})
  const [failed, setFailed] = useState(false)
  const [loading, setLoading] = useState(true)
  const [copiedEmbed, setCopiedEmbed] = useState(false)

  useEffect(() => {
    if (typeof document !== 'undefined' && !isEmbed) {
      document.title = 'Public Civic Transparency Portal & Open Data | CivicConnect'
      let metaDesc = document.querySelector('meta[name="description"]')
      if (!metaDesc) {
        metaDesc = document.createElement('meta')
        metaDesc.name = 'description'
        document.head.appendChild(metaDesc)
      }
      metaDesc.content =
        'Municipal accountability leaderboard, ward equity index, resolution metrics, and privacy-scrubbed GeoJSON open data feeds.'
    }
  }, [isEmbed])

  useEffect(() => {
    let active = true
    const cacheKey = createNormalizedQueryKey('public-transparency', {
      windowSize: PUBLIC_WINDOW_SIZE,
    })

    const runLoad = (forceRevalidate = false) => {
      executeSwrDeltaQuery({
        cacheKey,
        namespace: 'public-transparency',
        forceRevalidate,
        mergeOptions: { sortField: 'createdAt', direction: 'desc', maxItems: PUBLIC_WINDOW_SIZE },
        fetchFull: async () => {
          const snap = await getDocs(
            query(collection(db, 'issues'), orderBy('createdAt', 'desc'), limit(PUBLIC_WINDOW_SIZE + 1))
          )
          const { records, source: nextSource } = snapshotWindow(snap, PUBLIC_WINDOW_SIZE)
          return { data: records, meta: { source: nextSource } }
        },
        fetchDelta: async (watermarkMs) => {
          const cursorTs = Timestamp?.fromMillis ? Timestamp.fromMillis(watermarkMs) : new Date(watermarkMs)
          const snap = await getDocs(
            query(
              collection(db, 'issues'),
              where('updatedAt', '>', cursorTs),
              orderBy('updatedAt', 'desc'),
              limit(PUBLIC_WINDOW_SIZE)
            )
          )
          const docs = snap.docs.map((d) => ({ id: d.id, ...d.data() }))
          return { data: docs }
        },
        onData: (records, info) => {
          if (!active) return
          if (info?.meta?.source) setSource(info.meta.source)
          setRawComplaints(records)
          setFailed(false)
          setLoading(false)
        },
      }).catch(() => {
        if (!active) return
        setFailed(true)
        setLoading(false)
      })
    }

    runLoad(false)
    const unsubscribe = subscribeQueryCacheInvalidation(
      () => {
        if (active) runLoad(true)
      },
      { namespace: 'public-transparency' }
    )

    return () => {
      active = false
      unsubscribe()
    }
  }, [])

  const metrics = useMemo(
    () => computeTransparencyMetrics(rawComplaints, source.updatedAt),
    [rawComplaints, source]
  )

  const { wardScorecards, policyVersion } = useMemo(
    () => calculateWardHealthScorecards(rawComplaints, wards, {}, source.updatedAt),
    [rawComplaints, wards, source]
  )

  const coverage = analyticsCoverage(source, rawComplaints.length, {}, policyVersion)
  const selectedWardCard = useMemo(() => {
    const matched = wardScorecards.find((w) => w.wardId === selectedWardId)
    if (matched) return matched
    return {
      wardId: selectedWardId,
      wardName: 'Unknown Ward',
      healthGrade: 'N/A',
      totalIssues: 0,
      invalid: true,
    }
  }, [wardScorecards, selectedWardId])

  const embedSnippet = useMemo(
    () =>
      buildEmbedWidgetSnippet({
        origin: typeof window !== 'undefined' ? window.location.origin : 'https://civicconnect.gov',
        wardId: selectedWardId,
      }),
    [selectedWardId]
  )

  const handleExportGeoJson = () => {
    const geoJson = buildPublicComplaintsGeoJson(rawComplaints, source.updatedAt)
    geoJson.coverage = { ...coverage, exported: geoJson.features.length, filters: { coordinates: 'required' } }
    downloadBlobFile(
      JSON.stringify(geoJson, null, 2),
      `civic-connect-open-data-${formatDateStamp(new Date())}.geojson`,
      'application/geo+json;charset=utf-8;'
    )
    toast.success('Anonymized GeoJSON exported.')
  }

  const handleExportJson = () => {
    downloadBlobFile(
      JSON.stringify(
        {
          coverage,
          generatedAt: new Date().toISOString(),
          privacyPolicy: 'PII stripped; GPS coordinates fuzzed to 3 decimal places (~100m grid).',
          count: metrics.scrubbedComplaints.length,
          data: metrics.scrubbedComplaints,
        },
        null,
        2
      ),
      `civic-connect-open-data-${formatDateStamp(new Date())}.json`,
      'application/json;charset=utf-8;'
    )
    toast.success('Anonymized JSON exported.')
  }

  const handleExportCsv = () => {
    const headers = [
      'ID',
      'Category',
      'Department',
      'Status',
      'Priority',
      'Ward',
      'Latitude (Fuzzed)',
      'Longitude (Fuzzed)',
      'Upvotes',
      'Created At',
      'Resolved At', 'Coverage',
    ]
    const rows = metrics.scrubbedComplaints.map((c) => [
      c.id,
      c.category,
      c.department,
      c.status,
      c.priority,
      c.wardId,
      c.latitude ?? '',
      c.longitude ?? '',
      c.upvotesCount,
      c.createdAt ?? '',
      c.resolvedAt ?? '', coverageText(coverage),
    ])
    downloadCsv(
      `civic-connect-open-data-${formatDateStamp(new Date())}.csv`,
      toCsv(headers, rows)
    )
    toast.success('Anonymized CSV exported.')
  }

  const handleCopySnippet = async () => {
    try {
      await navigator.clipboard.writeText(embedSnippet)
      setCopiedEmbed(true)
      toast.success('Embeddable iframe snippet copied!')
      setTimeout(() => setCopiedEmbed(false), 2000)
    } catch {
      toast.error('Failed to copy snippet.')
    }
  }

  // Lightweight Embeddable Civic Health Widget view (/transparency/widget)
  if (failed) return <p className="p-6" role="alert">Public reports could not be loaded. Please try again later.</p>
  if (isEmbed && loading) return <p role="status">Loading ward data…</p>
  if (isEmbed) {
    return (
      <div
        data-testid="civic-health-embed-widget"
        className="min-h-screen bg-white dark:bg-gray-950 p-4 flex items-center justify-center"
      >
        <div className="w-full max-w-sm rounded-xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 p-4 shadow-sm space-y-3">
          <p className="text-xs break-words text-gray-600 dark:text-gray-300">{coverageText(coverage)}</p>
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <div className="flex h-7 w-7 items-center justify-center rounded-md bg-primary-600 text-white">
                <Flag className="h-3.5 w-3.5" />
              </div>
              <div>
                <p className="text-xs font-bold text-gray-900 dark:text-white">
                  {selectedWardCard.wardName}
                </p>
                <p className="text-[10px] text-gray-500">{selectedWardCard.wardId} · {selectedWardCard.totalIssues} reports</p>
              </div>
            </div>
            <Badge variant="default" className="text-xs font-bold">
              Grade {selectedWardCard.healthGrade}
            </Badge>
          </div>

          <div className="grid grid-cols-3 gap-2 text-center rounded-lg bg-gray-50 dark:bg-gray-800/60 p-2.5">
            <div>
              <p className="text-[10px] text-gray-500">Health</p>
              <p className="text-sm font-bold text-primary-600">{selectedWardCard.healthScore == null ? 'N/A' : selectedWardCard.healthScore + '/100'}</p>
            </div>
            <div>
              <p className="text-[10px] text-gray-500">SLA</p>
              <p className="text-sm font-bold text-emerald-600">
                {selectedWardCard.slaComplianceRate == null ? 'N/A' : selectedWardCard.slaComplianceRate + '%'}
              </p>
            </div>
            <div>
              <p className="text-[10px] text-gray-500">Rating</p>
              <p className="text-sm font-bold text-amber-600">
                {selectedWardCard.fallbackStars ? 'Unrated (score uses ' + selectedWardCard.fallbackStars + ')' : selectedWardCard.citizenSatisfactionStars ?? 'N/A'}
              </p>
            </div>
          </div>

          <div className="flex items-center justify-between text-[10px] text-gray-400">
            <span>CivicConnect Open Transparency</span>
            <Link to="/transparency" target="_blank" className="text-primary-600 hover:underline">
              Full Portal →
            </Link>
          </div>
        </div>
      </div>
    )
  }

  const maxDeptHours = Math.max(
    1,
    ...metrics.departmentLeaderboard.map((d) => d.avgResolutionHours || 0)
  )

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-gray-950" data-testid="transparency-portal-page">
      <header className="sticky top-0 z-40 border-b border-gray-200 dark:border-gray-800 bg-white/95 dark:bg-gray-950/95 backdrop-blur">
        <div className="mx-auto flex h-16 max-w-7xl items-center justify-between px-4 sm:px-6 lg:px-8">
          <Link to="/" className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-primary-600">
              <Flag className="h-4 w-4 text-white" />
            </div>
            <span className="text-base font-bold text-gray-900 dark:text-white">
              CivicConnect <span className="font-normal text-gray-500">| Transparency Portal</span>
            </span>
          </Link>

          <div className="flex items-center gap-3">
            <Badge variant="outline" className="hidden sm:inline-flex gap-1 text-xs">
              <ShieldCheck className="h-3.5 w-3.5 text-emerald-600" />
              PII-Scrubbed (~100m Grid)
            </Badge>
            <Link to="/auth">
              <Button size="sm" variant="outline">
                Citizen / Officer Sign In
              </Button>
            </Link>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-7xl px-4 py-8 sm:px-6 lg:px-8 space-y-8">
        {/* Hero & Open Data Feed Actions */}
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <div className="inline-flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-primary-600 dark:text-primary-400">
              <Globe className="h-3.5 w-3.5" /> Public Open Data &amp; Accountability
            </div>
            <h1 className="text-2xl sm:text-3xl font-bold text-gray-900 dark:text-white mt-1">
              Municipal Civic Transparency Dashboard
            </h1>
            <p className="text-sm text-gray-600 dark:text-gray-400 mt-1 max-w-2xl">
              Municipal resolution metrics, department SLA rankings, and privacy-anonymized GeoJSON feeds for civic researchers and journalists.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="outline" disabled={loading} onClick={handleExportGeoJson} className="gap-1.5 text-xs">
              <Download className="h-3.5 w-3.5" /> GeoJSON
            </Button>
            <Button size="sm" variant="outline" disabled={loading} onClick={handleExportCsv} className="gap-1.5 text-xs">
              <Download className="h-3.5 w-3.5" /> CSV
            </Button>
            <Button size="sm" variant="outline" disabled={loading} onClick={handleExportJson} className="gap-1.5 text-xs">
              <Download className="h-3.5 w-3.5" /> JSON
            </Button>
          </div>
        </div>

        {loading ? (
          <div className="flex items-center justify-center py-16 text-sm text-gray-500">
            <Loader2 className="h-5 w-5 animate-spin mr-2" /> Loading open civic telemetry...
          </div>
        ) : (
          <>
            <p className="text-xs break-words text-gray-600 dark:text-gray-300">Latest by creation date · {coverageText(coverage)}</p>
            {/* Municipal KPI Cards */}
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
              <Card>
                <CardContent className="p-5 flex items-center justify-between">
                  <div>
                    <p className="text-xs font-medium text-gray-500">Total Resolved Issues</p>
                    <p className="text-2xl font-bold text-emerald-600 mt-1">
                      {metrics.totalResolved}
                    </p>
                    <p className="text-[11px] text-gray-400 mt-0.5">
                      of {metrics.totalIssues} public reports ({metrics.resolutionRate == null ? 'N/A' : metrics.resolutionRate + '%'})
                    </p>
                  </div>
                  <CheckCircle2 className="h-8 w-8 text-emerald-500/80" />
                </CardContent>
              </Card>

              <Card>
                <CardContent className="p-5 flex items-center justify-between">
                  <div>
                    <p className="text-xs font-medium text-gray-500">Avg Resolution Time</p>
                    <p className="text-2xl font-bold text-blue-600 mt-1">
                      {metrics.avgCitywideResolutionHours == null ? 'N/A' : metrics.avgCitywideResolutionHours + 'h'}
                    </p>
                    <p className="text-[11px] text-gray-400 mt-0.5">Average across timed resolutions</p>
                  </div>
                  <Clock className="h-8 w-8 text-blue-500/80" />
                </CardContent>
              </Card>

              <Card>
                <CardContent className="p-5 flex items-center justify-between">
                  <div>
                    <p className="text-xs font-medium text-gray-500">Ward Equity Index</p>
                    <p className="text-2xl font-bold text-indigo-600 mt-1">
                      {metrics.wardEquityIndex == null ? 'N/A' : metrics.wardEquityIndex + '/100'}
                    </p>
                    <p className="text-[11px] text-gray-400 mt-0.5">
                      Cross-ward service parity score
                    </p>
                  </div>
                  <Scale className="h-8 w-8 text-indigo-500/80" />
                </CardContent>
              </Card>

              <Card>
                <CardContent className="p-5 flex items-center justify-between">
                  <div>
                    <p className="text-xs font-medium text-gray-500">Open GIS Endpoint</p>
                    <p className="text-xs font-mono font-semibold text-gray-800 dark:text-gray-200 mt-1.5">
                      /api/v1/public/complaints.geojson
                    </p>
                    <p className="text-[11px] text-gray-400 mt-0.5">Cache-Control: max-age=300</p>
                  </div>
                  <BarChart3 className="h-8 w-8 text-primary-500/80" />
                </CardContent>
              </Card>
            </div>

            {/* Resolution Time by Department Chart + Department Accountability Leaderboard */}
            <div className="grid gap-6 lg:grid-cols-2">
              <Card>
                <CardHeader className="pb-3">
                  <CardTitle className="text-base flex items-center gap-2">
                    <BarChart3 className="h-4 w-4 text-primary-600" />
                    Average Resolution Time by Department
                  </CardTitle>
                </CardHeader>
                <CardContent className="space-y-3">
                  {metrics.departmentLeaderboard.length === 0 ? (
                    <p className="text-sm text-gray-500">No department data available yet.</p>
                  ) : (
                    metrics.departmentLeaderboard.map((dept) => {
                      const pct = Math.min(
                        100,
                        Math.round(((dept.avgResolutionHours || 0) / maxDeptHours) * 100)
                      )
                      return (
                        <div key={dept.department} className="space-y-1">
                          <div className="flex items-center justify-between text-xs">
                            <span className="font-medium text-gray-800 dark:text-gray-200 truncate">
                              {dept.department}
                            </span>
                            <span className="font-mono text-gray-500">
                              {dept.avgResolutionHours == null ? 'N/A' : dept.avgResolutionHours + 'h'} ({dept.resolvedIssues}/{dept.totalIssues})
                            </span>
                          </div>
                          <div className="h-2.5 w-full rounded-full bg-gray-100 dark:bg-gray-800 overflow-hidden">
                            <div
                              className="h-full rounded-full bg-primary-600 transition-all"
                              style={{ width: `${pct}%` }}
                            />
                          </div>
                        </div>
                      )
                    })
                  )}
                </CardContent>
              </Card>

              <Card>
                <CardHeader className="pb-3">
                  <CardTitle className="text-base flex items-center gap-2">
                    <Trophy className="h-4 w-4 text-amber-500" />
                    Department Accountability Leaderboard
                  </CardTitle>
                </CardHeader>
                <CardContent>
                  {metrics.departmentLeaderboard.length === 0 ? (
                    <p className="text-sm text-gray-500">No department rankings available yet.</p>
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="w-full text-xs text-left">
                        <thead className="border-b border-gray-200 dark:border-gray-800 text-gray-500">
                          <tr>
                            <th className="py-2 pr-2">#</th>
                            <th className="py-2 pr-2">Department</th>
                            <th className="py-2 pr-2">On-Time SLA</th>
                            <th className="py-2 text-right">Satisfaction</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
                          {metrics.departmentLeaderboard.map((dept, idx) => (
                            <tr key={dept.department}>
                              <td className="py-2.5 pr-2 font-mono font-bold text-gray-500">
                                {idx + 1}
                              </td>
                              <td className="py-2.5 pr-2 font-medium text-gray-900 dark:text-gray-100">
                                {dept.department}
                              </td>
                              <td className="py-2.5 pr-2">
                                <Badge
                                  variant={dept.slaComplianceRate >= 80 ? 'success' : 'secondary'}
                                  className="text-[10px]"
                                >
                                  {dept.slaComplianceRate == null ? 'N/A' : dept.slaComplianceRate + '%'}
                                </Badge>
                              </td>
                              <td className="py-2.5 text-right font-semibold text-amber-600">
                                <span className="inline-flex items-center gap-1">
                                  <Star className="h-3.5 w-3.5 fill-current" />
                                  {dept.avgSatisfactionStars > 0 ? dept.avgSatisfactionStars : 'N/A'}
                                </span>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </CardContent>
              </Card>
            </div>

            {/* Embeddable Civic Health Widget Generator */}
            <Card>
              <CardHeader className="pb-3">
                <CardTitle className="text-base flex items-center gap-2">
                  <Code2 className="h-4 w-4 text-primary-600" />
                  Embeddable Civic Health Widget (For News &amp; Neighborhood Sites)
                </CardTitle>
              </CardHeader>
              <CardContent className="grid gap-6 md:grid-cols-2 items-center">
                <div className="space-y-3">
                  <label className="block text-xs font-medium text-gray-700 dark:text-gray-300">
                    Select Municipal Ward:
                    <select
                      value={selectedWardId}
                      onChange={(e) => setSelectedWardId(e.target.value)}
                      className="mt-1 block w-full rounded-md border border-gray-300 bg-white px-3 py-1.5 text-xs dark:border-gray-700 dark:bg-gray-900"
                    >
                      {wards.map((w) => (
                        <option key={w.wardId} value={w.wardId}>
                          {w.wardId} — {w.wardName}
                        </option>
                      ))}
                    </select>
                  </label>

                  <div className="rounded-lg bg-gray-900 p-3 text-[11px] font-mono text-gray-100 overflow-x-auto">
                    {embedSnippet}
                  </div>

                  <Button type="button" size="sm" onClick={handleCopySnippet} className="gap-1.5 text-xs">
                    <Copy className="h-3.5 w-3.5" />
                    {copiedEmbed ? 'Copied Snippet!' : 'Copy HTML Embed Code'}
                  </Button>
                </div>

                <div className="rounded-xl border border-dashed border-gray-300 dark:border-gray-700 p-4 bg-gray-50/70 dark:bg-gray-900/40">
                  <p className="text-[11px] font-semibold uppercase tracking-wider text-gray-400 mb-2">
                    Live Widget Preview
                  </p>
                  <div className="rounded-xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 p-4 shadow-xs space-y-2.5">
                    <div className="flex items-center justify-between">
                      <div>
                        <p className="text-xs font-bold text-gray-900 dark:text-white">
                          {selectedWardCard.wardName}
                        </p>
                        <p className="text-[10px] text-gray-500">{selectedWardCard.wardId}</p>
                      </div>
                      <Badge variant="default" className="text-xs">
                        Grade {selectedWardCard.healthGrade}
                      </Badge>
                    </div>
                    <div className="grid grid-cols-3 gap-2 text-center rounded-lg bg-gray-50 dark:bg-gray-800/60 p-2">
                      <div>
                        <p className="text-[10px] text-gray-500">Health</p>
                        <p className="text-sm font-bold text-primary-600">
                          {selectedWardCard.healthScore == null ? 'N/A' : selectedWardCard.healthScore + '/100'}
                        </p>
                      </div>
                      <div>
                        <p className="text-[10px] text-gray-500">SLA</p>
                        <p className="text-sm font-bold text-emerald-600">
                          {selectedWardCard.slaComplianceRate == null ? 'N/A' : selectedWardCard.slaComplianceRate + '%'}
                        </p>
                      </div>
                      <div>
                        <p className="text-[10px] text-gray-500">Rating</p>
                        <p className="text-sm font-bold text-amber-600">
                          {selectedWardCard.fallbackStars ? 'Unrated (score uses ' + selectedWardCard.fallbackStars + ')' : selectedWardCard.citizenSatisfactionStars ?? 'N/A'}
                        </p>
                      </div>
                    </div>
                  </div>
                </div>
              </CardContent>
            </Card>
          </>
        )}
      </main>
    </div>
  )
}
