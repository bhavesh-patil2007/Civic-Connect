import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import {
  DEPARTMENT_WORKLOAD_THRESHOLD,
  getDepartmentWorkload,
} from '@/utils/departmentWorkload'
import { useLanguage } from '@/contexts/LanguageContext'

const departmentTranslationKeys = {
  Roads: 'departmentRoads',
  Sanitation: 'departmentSanitation',
  Electricity: 'departmentElectricity',
  Water: 'departmentWater',
  'Public Safety': 'departmentPublicSafety',
}

export function DepartmentWorkloadMonitor({
  complaints = [],
  workload: providedWorkload,
  loading = false,
  threshold = DEPARTMENT_WORKLOAD_THRESHOLD,
}) {
  const { t } = useLanguage()
  const scoredWorkload = getDepartmentWorkload(complaints, { threshold })
  const workload = (providedWorkload ?? scoredWorkload).map((item) => {
    const score = scoredWorkload.find(
      (entry) => entry.department === item.department
    )
    return {
      ...item,
      workloadScore: score?.workloadScore ?? 0,
      highSeverityCount: score?.highSeverityCount ?? 0,
      agingCount: score?.agingCount ?? 0,
      isHighRisk: score?.isHighRisk ?? false,
    }
  })
  const highRiskDepartments = workload.filter(
    (item) => item.isOverCapacity || item.isHighRisk
  ).length
  const maxCount = Math.max(...workload.map(({ count }) => count), 1)

  const sanitationComplaints = complaints.filter((complaint) =>
    /sanitation|garbage|waste|cleanliness/i.test(
      `${complaint.department || ''} ${complaint.category || ''}`
    )
  )

  const sanitationResolved = sanitationComplaints.filter((complaint) =>
    ['resolved', 'closed'].includes(
      String(complaint.status || '').toLowerCase()
    )
  ).length

  const sanitationPending = sanitationComplaints.length - sanitationResolved
  const sanitationCoverage = sanitationComplaints.length
    ? (sanitationResolved / sanitationComplaints.length) * 100
    : 0

  return (
    <Card className="mb-8">
      <CardHeader>
        <CardTitle>{t('departmentWorkloadDistribution')}</CardTitle>
      </CardHeader>

      <CardContent>
        {loading ? (
          <div className="py-8 text-center text-sm text-gray-500">
            {t('loadingDepartmentWorkload')}
          </div>
        ) : workload.length === 0 ? (
          <div className="py-8 text-center text-sm text-gray-500">
            {t('noAssignedOpenTickets')}
          </div>
        ) : (
          <>
          <div
            data-testid="high-risk-summary"
            className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm font-semibold text-amber-800 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-300"
          >
            High-risk departments: {highRiskDepartments}
          </div>
          <div className="space-y-5">
            {workload.map((item) => {
              const {
                department,
                count,
                isOverCapacity,
                workloadScore,
                highSeverityCount,
                agingCount,
                isHighRisk,
              } = item

              return (
                <div key={department} data-testid={`workload-${department}`}>
                  <div className="mb-2 flex flex-wrap items-center justify-between gap-3">
                    <span className="text-sm font-medium text-gray-800 dark:text-gray-200">
                      {t(departmentTranslationKeys[department] || department)}
                    </span>

                    <span className="flex flex-wrap items-center gap-2 text-sm">
                      <span className="text-gray-700 dark:text-gray-300">
                        {t('openTicketsCount').replace('{count}', String(count))}
                      </span>
                      <Badge variant={isHighRisk ? 'destructive' : 'secondary'}>
                        Score: {workloadScore}
                      </Badge>
                      {highSeverityCount > 0 && (
                        <Badge variant="destructive">
                          {highSeverityCount} high severity
                        </Badge>
                      )}
                      {agingCount > 0 && (
                        <Badge variant="warning">
                          {agingCount} aged 24h+
                        </Badge>
                      )}
                      {isOverCapacity && (
                        <Badge variant="destructive">
                          Over capacity ({threshold})
                        </Badge>
                      )}
                    </span>
                  </div>

                  <div className="h-3 overflow-hidden rounded-full bg-gray-100 dark:bg-gray-800">
                    <div
                      className={
                        isOverCapacity || isHighRisk
                          ? 'h-full rounded-full bg-red-500'
                          : 'h-full rounded-full bg-primary-500'
                      }
                      style={{ width: `${(count / maxCount) * 100}%` }}
                    />
                  </div>
                </div>
              )
            })}
          </div>
          </>
        )}

        <p className="mt-4 text-xs text-gray-500 dark:text-gray-400">
          Capacity threshold: {threshold} open complaints. Workload score weights
          severity and complaint age.
        </p>
      </CardContent>
    </Card>
  )
}


