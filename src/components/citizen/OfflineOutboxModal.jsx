import { useState, useEffect, useCallback } from 'react'
import {
  WifiOff,
  RefreshCw,
  Trash2,
  Camera,
  Mic,
  Clock,
  AlertCircle,
  CheckCircle2,
  FileText,
  Loader2,
} from 'lucide-react'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import {
  SYNC_STATES,
  getQueuedSubmissions,
  removeSyncedSubmission,
  subscribeOfflineQueueChanges,
  updateSubmissionState,
} from '@/utils/offlineSyncQueue'
import toast from 'react-hot-toast'

const stateBadgeConfig = {
  [SYNC_STATES.QUEUED]: {
    label: 'Queued',
    variant: 'secondary',
    icon: Clock,
  },
  [SYNC_STATES.SYNCING]: {
    label: 'Syncing...',
    variant: 'default',
    icon: Loader2,
  },
  [SYNC_STATES.FAILED]: {
    label: 'Retry Scheduled',
    variant: 'destructive',
    icon: AlertCircle,
  },
  [SYNC_STATES.CONFLICT]: {
    label: 'Version Conflict',
    variant: 'destructive',
    icon: AlertCircle,
  },
}

export function OfflineOutboxModal({
  open,
  onOpenChange,
  userId = null,
  onSyncNow,
  isOnline = true,
}) {
  const [items, setItems] = useState([])
  const [loading, setLoading] = useState(false)
  const [syncing, setSyncing] = useState(false)

  const loadItems = useCallback(async () => {
    setLoading(true)
    try {
      const list = await getQueuedSubmissions(userId)
      setItems(list)
    } catch (err) {
      console.error('Failed to load offline outbox:', err)
    } finally {
      setLoading(false)
    }
  }, [userId])

  useEffect(() => {
    if (!open) return
    loadItems()
    return subscribeOfflineQueueChanges(loadItems)
  }, [open, loadItems])

  const handleSyncAll = async () => {
    if (!isOnline) {
      toast.error('You are currently offline. Sync will resume automatically when online.')
      return
    }
    setSyncing(true)
    try {
      if (typeof onSyncNow === 'function') {
        await onSyncNow({ forceAll: true })
      }
      await loadItems()
    } finally {
      setSyncing(false)
    }
  }

  const handleRetrySingle = async (item) => {
    await updateSubmissionState(item.localId, SYNC_STATES.QUEUED, {
      nextRetryAt: 0,
      lastError: null,
    })
    if (isOnline && typeof onSyncNow === 'function') {
      await onSyncNow({ forceAll: true })
    }
    await loadItems()
  }

  const handleDiscard = async (localId) => {
    await removeSyncedSubmission(localId)
    toast.success('Offline draft removed from outbox.')
    await loadItems()
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg max-h-[85vh] flex flex-col">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <FileText className="h-5 w-5 text-blue-600" />
            Offline Submission Outbox ({items.length})
          </DialogTitle>
          <DialogDescription>
            Pending reports are stored securely in IndexedDB and synced in FIFO order when connectivity returns.
          </DialogDescription>
        </DialogHeader>

        <div className="flex items-center justify-between gap-2 py-2 border-y border-gray-200 dark:border-gray-800">
          <div className="flex items-center gap-2 text-xs">
            {isOnline ? (
              <span className="inline-flex items-center gap-1.5 text-emerald-700 dark:text-emerald-400 font-medium">
                <CheckCircle2 className="h-3.5 w-3.5" /> Online — ready to sync
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5 text-amber-700 dark:text-amber-400 font-medium">
                <WifiOff className="h-3.5 w-3.5" /> Offline — queued locally
              </span>
            )}
          </div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!isOnline || syncing || items.length === 0}
            onClick={handleSyncAll}
            className="h-8 gap-1.5 text-xs"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${syncing ? 'animate-spin' : ''}`} />
            Sync Now
          </Button>
        </div>

        <div className="flex-1 overflow-y-auto space-y-3 py-2">
          {loading ? (
            <div className="flex items-center justify-center py-8 text-sm text-gray-500">
              <Loader2 className="h-4 w-4 animate-spin mr-2" /> Loading outbox...
            </div>
          ) : items.length === 0 ? (
            <div className="text-center py-8 text-sm text-gray-500 dark:text-gray-400">
              All offline reports have been synchronized.
            </div>
          ) : (
            items.map((item) => {
              const cfg = stateBadgeConfig[item.syncState] || stateBadgeConfig[SYNC_STATES.QUEUED]
              const StateIcon = cfg.icon
              return (
                <div
                  key={item.localId}
                  data-testid={`outbox-item-${item.localId}`}
                  className="rounded-lg border border-gray-200 dark:border-gray-800 bg-gray-50/70 dark:bg-gray-900/60 p-3 space-y-2"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-mono text-xs font-semibold text-blue-700 dark:text-blue-400">
                          {item.localReceiptId || item.localId.slice(0, 8)}
                        </span>
                        <Badge variant={cfg.variant} className="text-[10px] gap-1">
                          <StateIcon className={`h-3 w-3 ${item.syncState === SYNC_STATES.SYNCING ? 'animate-spin' : ''}`} />
                          {cfg.label}
                        </Badge>
                        {item.category && (
                          <Badge variant="outline" className="text-[10px]">
                            {item.category}
                          </Badge>
                        )}
                      </div>
                      <h4 className="text-sm font-semibold text-gray-900 dark:text-gray-100 mt-1 truncate">
                        {item.title || 'Untitled Report'}
                      </h4>
                      {item.address && (
                        <p className="text-xs text-gray-500 dark:text-gray-400 truncate">
                          {item.address}
                        </p>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center gap-3 text-[11px] text-gray-500 dark:text-gray-400">
                    {(item.photoBlob || item.photoFile) && (
                      <span className="inline-flex items-center gap-1">
                        <Camera className="h-3 w-3" /> Photo attached
                      </span>
                    )}
                    {item.audioBlob && (
                      <span className="inline-flex items-center gap-1">
                        <Mic className="h-3 w-3" /> Voice note
                      </span>
                    )}
                    {item.retryCount > 0 && (
                      <span>Retries: {item.retryCount}</span>
                    )}
                  </div>

                  {item.lastError && (
                    <p className="text-[11px] text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-950/30 rounded px-2 py-1">
                      {item.lastError}
                    </p>
                  )}

                  <div className="flex items-center justify-end gap-2 pt-1">
                    {item.syncState === SYNC_STATES.FAILED && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() => handleRetrySingle(item)}
                        className="h-7 text-xs gap-1"
                      >
                        <RefreshCw className="h-3 w-3" /> Retry
                      </Button>
                    )}
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => handleDiscard(item.localId)}
                      className="h-7 text-xs text-red-600 hover:text-red-700 hover:bg-red-50 dark:hover:bg-red-950/40 gap-1"
                    >
                      <Trash2 className="h-3 w-3" /> Discard
                    </Button>
                  </div>
                </div>
              )
            })
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
