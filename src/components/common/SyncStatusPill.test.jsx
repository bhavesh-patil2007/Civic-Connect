import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import SyncStatusPill from './SyncStatusPill'

const sync = vi.hoisted(() => vi.fn())
const state = vi.hoisted(() => ({
  pendingCount: 2,
  isOnline: false,
  isSyncing: false,
  hasFailed: false,
}))

vi.mock('@/hooks/useOfflineSync', () => ({
  useOfflineSync: () => ({ ...state, syncComplaints: sync }),
}))

beforeEach(() => {
  sync.mockClear()
  Object.assign(state, {
    pendingCount: 2,
    isOnline: false,
    isSyncing: false,
    hasFailed: false,
  })
})

it('shows the queued complaint count when the device is offline', () => {
  const { container } = render(<SyncStatusPill />)
  expect(container.querySelector('[role="status"]')?.textContent).toContain('2 complaints waiting for connection')
  expect(screen.queryByRole('button', { name: /retry now/i })).toBeNull()
})

it('shows an active syncing message and pulsing indicator', () => {
  Object.assign(state, { isOnline: true, isSyncing: true })
  const { container } = render(<SyncStatusPill />)
  expect(container.querySelector('[role="status"]')?.textContent).toContain('Syncing 2 complaints to municipal server')
  expect(container.querySelector('.animate-pulse')).not.toBeNull()
  expect(screen.getByRole('button', { name: /retrying/i }).disabled).toBe(true)
})

it('shows a warning and invokes the sync worker when Retry Now is clicked', () => {
  Object.assign(state, { isOnline: true, hasFailed: true })
  render(<SyncStatusPill />)
  expect(screen.getByRole('alert').textContent).toContain('2 complaints not synced')
  fireEvent.click(screen.getByRole('button', { name: /retry now/i }))
  expect(sync).toHaveBeenCalledOnce()
})

it('does not render when there are no queued complaints', () => {
  state.pendingCount = 0
  const { container } = render(<SyncStatusPill />)
  expect(container.childElementCount).toBe(0)
})
