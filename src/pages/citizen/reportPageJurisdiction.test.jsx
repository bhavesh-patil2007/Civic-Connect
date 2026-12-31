// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { LanguageProvider } from '@/contexts/LanguageContext'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const mocks = vi.hoisted(() => {
  const toast = vi.fn()
  toast.success = vi.fn()
  toast.error = vi.fn()

  return {
    navigate: vi.fn(),
    enqueueOfflineSubmission: vi.fn(async () => ({ localReceiptId: 'mock-offline-id' })),
    runTransaction: vi.fn(),
    allocateComplaintId: vi.fn(async () => 'CMP-2026-1234'),
    addComplaintEventToBatch: vi.fn(),
    addNotificationToBatch: vi.fn(),
    toast,
  }
})

vi.mock('react-router-dom', () => ({
  useNavigate: () => mocks.navigate,
  useSearchParams: () => [new URLSearchParams()],
  Link: ({ children, to }) => <a href={to}>{children}</a>,
}))

vi.mock('@/hooks/useAuth', () => ({
  useAuth: () => ({ user: { uid: 'citizen-user-1' } }),
}))

vi.mock('react-hot-toast', () => ({ default: mocks.toast }))

vi.mock('@/utils/offlineSyncQueue', () => ({
  enqueueOfflineSubmission: mocks.enqueueOfflineSubmission,
}))

vi.mock('@/utils/idbOfflineDrafts', () => ({
  saveComplaintDraft: vi.fn(async (payload) => ({ localId: payload.localId || 'test-draft-id' })),
  getSavedComplaintDrafts: vi.fn(async () => []),
  removeOfflineDraftWithIdb: vi.fn(async () => {}),
}))

vi.mock('@/firebase/translation', () => ({
  translateComplaint: vi.fn(async () => ({
    status: 'unavailable',
    translatedTitle: null,
    translatedDescription: null,
    detectedLanguage: null,
    translatedLanguage: 'en',
    provider: null,
  })),
}))

vi.mock('@/components/common/ComplaintLocationMap', () => ({
  ComplaintLocationMap: ({ onLocationSelect, latitude, longitude }) => (
    <div data-testid="mock-map">
      <button
        type="button"
        data-testid="select-connaught-place"
        onClick={() =>
          onLocationSelect({
            latitude: '28.6160',
            longitude: '77.2090',
            address: 'Connaught Place, New Delhi',
          })
        }
      >
        Select Connaught Place (Ward 1)
      </button>
      <button
        type="button"
        data-testid="select-out-of-bounds"
        onClick={() =>
          onLocationSelect({
            latitude: '12.9716',
            longitude: '77.5946',
            address: 'Bangalore City',
          })
        }
      >
        Select Bangalore
      </button>
      <button
        type="button"
        data-testid="select-invalid-fallback"
        onClick={() =>
          onLocationSelect({
            latitude: '999',
            longitude: '77.2090',
            address: 'Invalid Fallback',
          })
        }
      >
        Select Invalid Fallback
      </button>
      <span data-testid="map-coords">{`${latitude},${longitude}`}</span>
    </div>
  ),
}))

vi.mock('@/firebase/services', () => ({
  db: {},
  auth: { currentUser: { uid: 'citizen-user-1' } },
  ensureAppCheckToken: vi.fn(async () => null),
}))

vi.mock('firebase/firestore', () => ({
  collection: vi.fn((_db, name) => ({ _col: name })),
  doc: vi.fn((_col, id) => ({ id: id || 'doc-id-123' })),
  runTransaction: mocks.runTransaction,
  serverTimestamp: () => ({ _type: 'serverTimestamp' }),
  Timestamp: { fromDate: vi.fn((d) => ({ toDate: () => d })) },
  increment: vi.fn((n) => n),
  query: vi.fn(),
  where: vi.fn(),
  onSnapshot: vi.fn(() => () => {}),
  getDocs: vi.fn(async () => ({ docs: [], forEach: vi.fn() })),
  getDocFromServer: vi.fn(async () => ({ exists: () => false, data: () => ({}) })),
}))

vi.mock('@/firebase/complaintId', () => ({
  allocateComplaintId: mocks.allocateComplaintId,
  getDisplayId: (c) => c?.complaintId || c?.id || 'CMP-2026-0000',
}))

vi.mock('@/firebase/complaintEvents', () => ({
  addComplaintEventToBatch: mocks.addComplaintEventToBatch,
}))

vi.mock('@/firebase/notifications', () => ({
  addNotificationToBatch: mocks.addNotificationToBatch,
}))

vi.mock('@/firebase/storage', () => ({
  validateComplaintPhoto: () => ({ valid: true }),
  uploadComplaintPhoto: vi.fn(),
  uploadComplaintAudio: vi.fn(),
  deleteComplaintEvidence: vi.fn(),
}))

vi.mock('@/components/citizen/VoiceRecorder', () => ({
  default: () => <div data-testid="mock-voice-recorder" />,
}))

vi.mock('@/components/ui/select', () => ({
  Select: ({ value, onValueChange, children }) => (
    <select
      data-testid="mock-select"
      value={value}
      onChange={(e) => onValueChange(e.target.value)}
    >
      {children}
    </select>
  ),
  SelectTrigger: () => null,
  SelectValue: () => null,
  SelectContent: ({ children }) => <>{children}</>,
  SelectItem: ({ value, children }) => <option value={value}>{children ?? value}</option>,
}))

import { ReportPage } from './ReportPage'

let container
let root

function setInputValue(input, value) {
  const valueSetter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    'value'
  ).set
  valueSetter.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
  input.dispatchEvent(new Event('change', { bubbles: true }))
}

function setTextareaValue(textarea, value) {
  const valueSetter = Object.getOwnPropertyDescriptor(
    window.HTMLTextAreaElement.prototype,
    'value'
  ).set
  valueSetter.call(textarea, value)
  textarea.dispatchEvent(new Event('input', { bubbles: true }))
  textarea.dispatchEvent(new Event('change', { bubbles: true }))
}

async function renderPage() {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => {
    root.render(
      <LanguageProvider>
        <ReportPage />
      </LanguageProvider>
    )
  })
}

describe('ReportPage Jurisdiction & Ward Detection Integration (Issue #251)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    vi.useFakeTimers()
  })

  afterEach(async () => {
    vi.useRealTimers()
    if (root) {
      await act(async () => {
        root.unmount()
      })
    }
    if (container && container.parentNode) {
      container.parentNode.removeChild(container)
    }
  })

  it('renders without jurisdiction badge initially when coordinates are blank', async () => {
    await renderPage()
    const badge = container.querySelector('[data-testid="jurisdiction-routing-badge"]')
    expect(badge).toBeNull()
  })

  it('updates jurisdiction badge to Ward 01 when map selects coordinates inside Ward 01', async () => {
    await renderPage()
    const selectBtn = container.querySelector('[data-testid="select-connaught-place"]')
    expect(selectBtn).not.toBeNull()

    await act(async () => {
      selectBtn.click()
    })

    // Advance past debounce timer
    await act(async () => {
      vi.advanceTimersByTime(200)
    })

    const badge = container.querySelector('[data-testid="jurisdiction-routing-badge"]')
    expect(badge).not.toBeNull()
    expect(badge.textContent).toContain('WARD-01')
    expect(badge.textContent).toContain('Central Civic Core & Connaught Ward')
    expect(badge.textContent).toContain('New Delhi Central Zone (Zone A)')
    expect(badge.textContent).toContain('Rajeshwar Kulkarni')
    expect(badge.textContent).toContain('1800-11-2201')
  })

  it('displays out of boundary fallback information when coordinates are outside municipal limits', async () => {
    await renderPage()
    const selectOutOfBounds = container.querySelector('[data-testid="select-out-of-bounds"]')

    await act(async () => {
      selectOutOfBounds.click()
    })

    await act(async () => {
      vi.advanceTimersByTime(200)
    })

    const badge = container.querySelector('[data-testid="jurisdiction-routing-badge"]')
    expect(badge).not.toBeNull()
    expect(badge.textContent).toContain('Location outside mapped ward boundaries')
    expect(badge.textContent).toContain('Central Municipal Headquarters')
  })

  it('displays invalid coordinates warning when non-numeric or range-violating values are entered', async () => {
    await renderPage()
    const latInput = container.querySelector('#latitude')
    const lngInput = container.querySelector('#longitude')

    await act(async () => {
      setInputValue(latInput, '999')
      setInputValue(lngInput, '77.209')
    })

    await act(async () => {
      vi.advanceTimersByTime(200)
    })

    const badge = container.querySelector('[data-testid="jurisdiction-routing-badge"]')
    expect(badge).not.toBeNull()
    expect(badge.textContent).toContain('Invalid coordinates entered')
  })

  it('includes wardId, ward, and zoneName in submission payload when submitting online', async () => {
    let committedPayload = null
    const mockTx = {
      get: vi.fn(async () => ({ exists: () => false, data: () => ({}) })),
      set: vi.fn((_ref, data) => {
        if (data && data.complaintId) {
          committedPayload = data
        }
      }),
    }
    mocks.runTransaction.mockImplementation(async (_db, fn) => fn(mockTx))

    await renderPage()

    // Fill Title
    await act(async () => {
      vi.advanceTimersByTime(70000)
    })

    const titleInput = container.querySelector('#title')
    await act(async () => {
      setInputValue(titleInput, 'Pothole in Ward 1')
    })

    // Fill Description
    const descInput = container.querySelector('#description')
    await act(async () => {
      setTextareaValue(descInput, 'Deep hole on the inner circle road')
    })

    // Select category
    const selectEl = container.querySelector('[data-testid="mock-select"]')
    await act(async () => {
      selectEl.value = 'Potholes & Road Damage'
      selectEl.dispatchEvent(new Event('change', { bubbles: true }))
    })

    // Fill address
    const addressInput = container.querySelector('#address')
    await act(async () => {
      setInputValue(addressInput, 'Connaught Place, Ward 1')
    })

    // Select location
    const selectBtn = container.querySelector('[data-testid="select-connaught-place"]')
    await act(async () => {
      selectBtn.click()
    })

    await act(async () => {
      vi.advanceTimersByTime(200)
    })

    // Submit form
    // Submit form
    const form = container.querySelector('form')
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(committedPayload).not.toBeNull()
    expect(committedPayload.wardId).toBe('WARD-01')
    expect(committedPayload.ward).toBe('WARD-01')
    expect(committedPayload.zoneName).toBe('New Delhi Central Zone (Zone A)')
  })

  it('includes resolved jurisdiction fields when submitting offline', async () => {
    Object.defineProperty(navigator, 'onLine', {
      configurable: true,
      value: false,
    })

    // Advance real time by 70s so Date.now() - inMemoryLastSubmittedAt > 60s
    vi.setSystemTime(Date.now() + 70000)

    await renderPage()

    await act(async () => {
      vi.advanceTimersByTime(70000)
    })

    const titleInput = container.querySelector('#title')
    await act(async () => {
      setInputValue(titleInput, 'Offline Pothole')
    })

    const descInput = container.querySelector('#description')
    await act(async () => {
      setTextareaValue(descInput, 'Deep road hazard reported without internet')
    })

    const selectEl = container.querySelector('[data-testid="mock-select"]')
    await act(async () => {
      selectEl.value = 'Potholes & Road Damage'
      selectEl.dispatchEvent(new Event('change', { bubbles: true }))
    })

    const addressInput = container.querySelector('#address')
    await act(async () => {
      setInputValue(addressInput, 'Connaught Place Offline Address')
    })

    const selectBtn = container.querySelector('[data-testid="select-connaught-place"]')
    await act(async () => {
      selectBtn.click()
    })

    await act(async () => {
      vi.advanceTimersByTime(200)
    })

    // Submit form
    const form = container.querySelector('form')
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(mocks.enqueueOfflineSubmission).toHaveBeenCalled()
    const queuedData = mocks.enqueueOfflineSubmission.mock.calls[0][0]
    expect(queuedData.wardId).toBe('WARD-01')
    expect(queuedData.ward).toBe('WARD-01')
    expect(queuedData.zoneName).toBe('New Delhi Central Zone (Zone A)')
    expect(queuedData.jurisdictionMeta).toBeDefined()
  })
})

describe('ReportPage Coordinate-Bounds Validation & Sanitized Fallback (Issue #545)', () => {
  let fakeNow = Date.now() + 200000

  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    vi.useFakeTimers()
    fakeNow += 200000
    vi.setSystemTime(fakeNow)
    Object.defineProperty(navigator, 'onLine', {
      configurable: true,
      value: true,
    })
  })

  afterEach(async () => {
    vi.useRealTimers()
    if (root) {
      await act(async () => {
        root.unmount()
      })
    }
    if (container && container.parentNode) {
      container.parentNode.removeChild(container)
    }
  })

  async function fillRequiredFields() {
    const titleInput = container.querySelector('#title')
    const descInput = container.querySelector('#description')
    const selectEl = container.querySelector('[data-testid="mock-select"]')
    const addressInput = container.querySelector('#address')

    await act(async () => {
      setInputValue(titleInput, 'Broken streetlight')
      setTextareaValue(descInput, 'Streetlight has been out for three days')
      selectEl.value = 'Streetlight Issues'
      selectEl.dispatchEvent(new Event('change', { bubbles: true }))
      setInputValue(addressInput, 'Main Road, Sector 4')
    })
  }

  async function submitForm() {
    const form = container.querySelector('form')
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
  }

  it.each([
    ['28.6139', '77.2090'],
    ['-33.8688', '-151.2093'],
    ['-90', '-180'],
    ['90', '180'],
  ])('accepts valid coordinates (%s, %s) and allows submission', async (lat, lng) => {
    let committedPayload = null
    const mockTx = {
      get: vi.fn(async () => ({ exists: () => false })),
      set: vi.fn((_ref, data) => {
        if (data && data.complaintId) committedPayload = data
      }),
    }
    mocks.runTransaction.mockImplementation(async (_db, fn) => fn(mockTx))

    await renderPage()
    await fillRequiredFields()

    const latInput = container.querySelector('#latitude')
    const lngInput = container.querySelector('#longitude')
    await act(async () => {
      setInputValue(latInput, lat)
      setInputValue(lngInput, lng)
    })

    await submitForm()

    expect(container.querySelector('#coordinate-error')).toBeNull()
    expect(committedPayload).not.toBeNull()
    expect(committedPayload.latitude).toBe(parseFloat(lat))
    expect(committedPayload.longitude).toBe(parseFloat(lng))
  })

  it.each([
    ['90.1', '77.2090'],
    ['-90.1', '77.2090'],
    ['28.6139', '180.1'],
    ['28.6139', '-180.1'],
    ['28.6139', ''],
    ['', '77.2090'],
    ['abc', '77.2090'],
    ['NaN', '77.2090'],
    ['Infinity', '77.2090'],
    ['28.6139', '-Infinity'],
  ])('rejects invalid coordinates (%s, %s) with role="alert" and blocks submission', async (lat, lng) => {
    mocks.runTransaction.mockImplementation(async () => {})

    await renderPage()
    await fillRequiredFields()

    const latInput = container.querySelector('#latitude')
    const lngInput = container.querySelector('#longitude')
    await act(async () => {
      setInputValue(latInput, lat)
      setInputValue(lngInput, lng)
    })

    await submitForm()

    const alertEl = container.querySelector('#coordinate-error')
    expect(alertEl).not.toBeNull()
    expect(alertEl.getAttribute('role')).toBe('alert')
    expect(mocks.runTransaction).not.toHaveBeenCalled()
  })

  it('rejects invalid fallback coordinates from map/geolocation and blocks submission', async () => {
    mocks.runTransaction.mockImplementation(async () => {})

    await renderPage()
    await fillRequiredFields()

    const invalidFallbackBtn = container.querySelector('[data-testid="select-invalid-fallback"]')
    await act(async () => {
      invalidFallbackBtn.click()
    })

    const alertEl = container.querySelector('#coordinate-error')
    expect(alertEl).not.toBeNull()
    expect(alertEl.getAttribute('role')).toBe('alert')

    await submitForm()
    expect(mocks.runTransaction).not.toHaveBeenCalled()
  })

  it('does not invent default coordinates when location is left blank', async () => {
    let committedPayload = null
    const mockTx = {
      get: vi.fn(async () => ({ exists: () => false })),
      set: vi.fn((_ref, data) => {
        if (data && data.complaintId) committedPayload = data
      }),
    }
    mocks.runTransaction.mockImplementation(async (_db, fn) => fn(mockTx))

    await renderPage()
    await fillRequiredFields()
    await submitForm()

    expect(container.querySelector('#coordinate-error')).toBeNull()
    expect(committedPayload).not.toBeNull()
    expect(committedPayload.latitude).toBeNull()
    expect(committedPayload.longitude).toBeNull()
  })
})
