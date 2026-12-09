import { useEffect, useCallback, useRef, useState } from 'react'
import { auth } from '@/firebase/services'
import { syncOfflineComplaint } from '@/firebase/offlineComplaintSync'
import { useAuth } from '@/hooks/useAuth'
import { withOfflineSyncLock } from '@/utils/syncLock'
import * as offlineQueue from '@/utils/offlineQueue'
import {
  SYNC_STATES,
  calculateBackoffMs,
  getPendingSubmissionsForSync,
  getQueuedSubmissions,
  registerBackgroundSync,
  removeSyncedSubmission,
  updateSubmissionState,
} from '@/utils/offlineSyncQueue'

export function useOfflineSync() {
  const { user } = useAuth()
  const syncingRef = useRef(null)
  const retryTimerRef = useRef(null)
  const [pendingCount, setPendingCount] = useState(0)
  const [isOnline, setIsOnline] = useState(
    () => typeof navigator === 'undefined' || navigator.onLine
  )
  const [isSyncing, setIsSyncing] = useState(false)
  const [hasFailed, setHasFailed] = useState(false)

  const refreshQueue = useCallback(async () => {
    if (!user?.uid) {
      setPendingCount(0)
      return
    }

    try {
      const count = await offlineQueue.getOfflineComplaintCount(user.uid)
      setPendingCount(count)
    } catch (error) {
      console.error('Unable to read offline complaint queue:', error)
    }
  }, [user?.uid])

  const syncComplaints = useCallback(async ({ forceAll = false } = {}) => {
    const session = auth.currentUser
    if (
      typeof navigator === 'undefined' ||
      !navigator.onLine ||
      !session ||
      session.uid !== user?.uid ||
      syncingRef.current === session
    ) {
      return
    }

    if (retryTimerRef.current) {
      clearTimeout(retryTimerRef.current)
      retryTimerRef.current = null
    }

    syncingRef.current = session
    setIsSyncing(true)
    setHasFailed(false)

    try {
      await withOfflineSyncLock(async () => {
        // 1. Drain primary IndexedDB offlineSyncQueue in FIFO order with exponential backoff
        const pendingItems = forceAll
          ? await getQueuedSubmissions(session.uid)
          : await getPendingSubmissionsForSync(session.uid)

        for (const complaint of pendingItems) {
          if (!navigator.onLine || auth.currentUser !== session) break

          try {
            await updateSubmissionState(complaint.localId, SYNC_STATES.SYNCING)
            await syncOfflineComplaint(complaint, session)
            await removeSyncedSubmission(complaint.localId)
          } catch (error) {
            const nextRetryCount = (Number(complaint.retryCount) || 0) + 1
            const backoffMs = calculateBackoffMs(nextRetryCount - 1)
            await updateSubmissionState(complaint.localId, SYNC_STATES.FAILED, {
              retryCount: nextRetryCount,
              nextRetryAt: Date.now() + backoffMs,
              lastError: error?.message || 'Sync failed',
            })
            registerBackgroundSync()
            console.error('Failed to synchronize offline submission:', complaint.localId, error)
          }
        }

        // 2. Drain any legacy offlineQueue items for backward compatibility
        const legacyPending = await offlineQueue.getPendingComplaints(session.uid)
        for (const complaint of legacyPending) {
          if (!navigator.onLine || auth.currentUser !== session) break

          try {
            await offlineQueue.markComplaintSyncing?.(complaint.localId)
            await syncOfflineComplaint(complaint, session)
            await offlineQueue.removeOfflineComplaint(complaint.localId)
            console.log('Offline complaint synchronized:', complaint.localId)
          } catch (error) {
            setHasFailed(true)
            await offlineQueue.markComplaintPending?.(complaint.localId)
            console.error('Failed to synchronize complaint:', complaint.localId, error)
          }
        }

        // 3. Schedule next exponential backoff retry if any items remain in FAILED state
        const remaining = await getQueuedSubmissions(session.uid)
        const nextRetryTimes = remaining
          .filter((item) => item.syncState === SYNC_STATES.FAILED && item.nextRetryAt > Date.now())
          .map((item) => item.nextRetryAt - Date.now())

        if (nextRetryTimes.length > 0 && navigator.onLine) {
          const soonestDelay = Math.max(1000, Math.min(...nextRetryTimes))
          retryTimerRef.current = setTimeout(() => {
            syncComplaints()
          }, soonestDelay)
        }
      })
    } catch (error) {
      setHasFailed(true)
      console.error('Offline synchronization failed:', error)
    } finally {
      if (syncingRef.current === session) syncingRef.current = null
      setIsSyncing(false)
      await refreshQueue()
    }
  }, [user?.uid, refreshQueue])

  useEffect(() => {
    const handleOnline = () => {
      setIsOnline(true)
      syncComplaints()
    }
    const handleOffline = () => setIsOnline(false)
    const handleQueueChange = () => refreshQueue()

    window.addEventListener('online', handleOnline)
    window.addEventListener('offline', handleOffline)
    window.addEventListener('offline-queue-updated', handleQueueChange)
    refreshQueue()
    syncComplaints()

    return () => {
      window.removeEventListener('online', handleOnline)
      window.removeEventListener('offline', handleOffline)
      window.removeEventListener('offline-queue-updated', handleQueueChange)
      if (retryTimerRef.current) {
        clearTimeout(retryTimerRef.current)
        retryTimerRef.current = null
      }
    }
  }, [refreshQueue, syncComplaints])

  return { syncComplaints, pendingCount, isOnline, isSyncing, hasFailed }
}
