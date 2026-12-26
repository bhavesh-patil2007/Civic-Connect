import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { getDocs } from 'firebase/firestore'
import { TransparencyPortalPage } from './TransparencyPortalPage'
import { clearMemoryQueryCache, clearQueryCacheByNamespace } from '@/utils/reportQueryCache'

vi.mock('@/firebase/services', () => ({ db: {} }))
vi.mock('firebase/firestore', () => ({
  collection: vi.fn(),
  query: vi.fn(),
  orderBy: vi.fn(),
  limit: vi.fn(),
  where: vi.fn(),
  Timestamp: { fromMillis: (ms) => ({ seconds: Math.floor(ms / 1000), nanoseconds: (ms % 1000) * 1e6, toMillis: () => ms }) },
  getDocs: vi.fn(),
}))
vi.mock('react-hot-toast', () => ({ default: { success: vi.fn() } }))

afterEach(async () => {
  cleanup()
  clearMemoryQueryCache()
  await clearQueryCacheByNamespace('public-transparency')
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('exports the displayed sample without private data and distinguishes mapped records', async () => {
  const downloads = []
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL(blob) {
      downloads.push(new Promise(resolve => {
        const reader = new FileReader()
        reader.onload = () => resolve(reader.result)
        reader.readAsText(blob)
      }))
      return 'blob:example'
    }
    static revokeObjectURL() {}
  })
  getDocs.mockResolvedValue({ docs: [
    { id: 'one', data: () => ({ createdAt: 1700000000000, latitude: 28.61, longitude: 77.2, reportedBy: 'private-user' }) },
    { id: 'two', data: () => ({ createdAt: 1690000000000 }) },
  ] })
  render(<MemoryRouter><TransparencyPortalPage /></MemoryRouter>)
  await screen.findByText(/Complete.*2 records evaluated.*Query window 500/)
  for (const name of ['JSON', 'GeoJSON', 'CSV']) fireEvent.click(screen.getByRole('button', { name }))
  const [json, geo, csv] = await Promise.all(downloads)
  expect(JSON.parse(json).coverage).toMatchObject({ status: 'Complete', evaluated: 2, limit: 500 })
  expect(JSON.parse(geo).coverage).toMatchObject({ evaluated: 2, exported: 1 })
  expect(csv).toContain('2 records evaluated')
  expect(json + geo + csv).not.toContain('private-user')
})

it('does not present a failed query as an empty complete dataset', async () => {
  getDocs.mockRejectedValue(new Error('offline'))
  render(<MemoryRouter><TransparencyPortalPage /></MemoryRouter>)
  expect((await screen.findByRole('alert')).textContent).toContain('could not be loaded')
  expect(screen.queryByRole('button', { name: 'CSV' })).toBeNull()
})
