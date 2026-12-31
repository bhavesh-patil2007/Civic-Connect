// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { LanguageProvider } from '@/contexts/LanguageContext'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const mocks = vi.hoisted(() => ({
  updateDoc: vi.fn(async () => {}),
  logComplaintEvent: vi.fn(async () => {}),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  onSnapshotDoc: null,
  navigate: vi.fn(),
  user: { uid: 'admin-1', role: 'admin' },
}))

vi.mock('react-router-dom', () => ({
  useParams: () => ({ id: 'issue-719' }),
  useNavigate: () => mocks.navigate,
  Link: ({ children, to }) => <a href={to}>{children}</a>,
}))

vi.mock('@/hooks/useAuth', () => ({
  useAuth: () => ({ user: mocks.user }),
}))

vi.mock('react-hot-toast', () => ({
  default: Object.assign(vi.fn(), {
    success: mocks.toastSuccess,
    error: mocks.toastError,
  }),
}))

vi.mock('@/firebase/services', () => ({ db: {}, auth: {} }))

vi.mock('firebase/firestore', () => ({
  doc: vi.fn((_db, col, id) => ({ _type: 'doc', col, id })),
  collection: vi.fn((_db, col) => ({ _type: 'collection', col })),
  query: vi.fn(),
  where: vi.fn(),
  orderBy: vi.fn(),
  limit: vi.fn(),
  getDocs: vi.fn(async () => ({ docs: [], forEach: () => {} })),
  getDoc: vi.fn(async () => ({ exists: () => false })),
  updateDoc: mocks.updateDoc,
  serverTimestamp: () => ({ _type: 'serverTimestamp' }),
  onSnapshot: vi.fn((ref, onNext) => {
    let active = true
    queueMicrotask(() => {
      if (!active) return
      if (ref?._type === 'doc') {
        mocks.onSnapshotDoc = onNext
        onNext({
          exists: () => true,
          id: 'issue-719',
          data: () => ({
            complaintId: 'CMP-2026-0719',
            title: 'Broken Pipe',
            description: 'Water main leak',
            category: 'Water Leakage',
            address: 'Sector 2',
            status: 'In Progress',
            reportedBy: 'citizen-1',
            resolutionNotes: '',
            createdAt: { toDate: () => new Date('2026-01-01T10:00:00Z') },
          }),
        })
      } else {
        onNext({ docs: [] })
      }
    })
    return () => {
      active = false
    }
  }),
}))

vi.mock('@/firebase/complaintEvents', () => ({
  logComplaintEvent: mocks.logComplaintEvent,
  sortEvents: (e) => e,
  formatEventDate: () => '2026-01-01',
}))

vi.mock('@/firebase/notifications', () => ({
  createNotification: vi.fn(),
}))

vi.mock('@/firebase/complaintLifecycle', () => ({
  commitComplaintTransition: vi.fn(),
  resolveComplaintWithProof: vi.fn(),
}))

vi.mock('@/firebase/complaintMerge', () => ({
  mergeDuplicateComplaints: vi.fn(),
}))

vi.mock('@/firebase/storage', () => ({
  uploadResolutionProof: vi.fn(),
  deleteComplaintEvidence: vi.fn(),
}))

vi.mock('@/firebase/retention', () => ({
  applyRetentionHold: vi.fn(),
  releaseRetentionHold: vi.fn(),
}))

vi.mock('@/components/admin/ComplaintAuditTimeline', () => ({
  ComplaintAuditTimeline: () => null,
}))
vi.mock('@/components/admin/ResolutionTemplateSelector', () => ({
  ResolutionTemplateSelector: () => null,
}))
vi.mock('@/components/common/ComplaintLocationMap', () => ({
  ComplaintLocationMap: () => null,
}))
vi.mock('@/components/citizen/ComplaintAudioPlayer', () => ({
  default: () => null,
}))
vi.mock('@/components/citizen/ResolutionProofSlider', () => ({
  default: () => null,
  getResolutionPhoto: () => null,
}))
vi.mock('@/components/common/EvidenceTombstone', () => ({
  default: () => null,
}))
vi.mock('@/components/chat/ResolutionChatDrawer', () => ({
  ResolutionChatDrawer: () => null,
}))
vi.mock('@/components/common/SafeMarkdown', () => ({
  SafeMarkdown: ({ content }) => <div>{content}</div>,
}))
vi.mock('@/components/common/SlaBadge', () => ({
  SlaBadge: () => null,
  SlaCountdown: () => null,
}))
vi.mock('@/components/common/DepartmentCrest', () => ({
  DepartmentCrest: () => null,
  CategoryAvatar: () => null,
}))

import { AdminComplaintDetailsPage } from './AdminComplaintDetailsPage'

describe('AdminComplaintDetailsPage resolution note guardrails (Issue #719)', () => {
  let container
  let root

  beforeEach(() => {
    vi.clearAllMocks()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
  })

  async function renderPage() {
    await act(async () => {
      root.render(
        <LanguageProvider>
          <AdminComplaintDetailsPage />
        </LanguageProvider>
      )
    })
  }

  function setNotes(value) {
    const textarea = container.querySelector('textarea[placeholder*="resolution" i], textarea')
    expect(textarea).not.toBeNull()
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      'value'
    ).set
    setter.call(textarea, value)
    textarea.dispatchEvent(new Event('input', { bubbles: true }))
    textarea.dispatchEvent(new Event('change', { bubbles: true }))
  }

  function clickSaveNotes() {
    const btn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent.toLowerCase().includes('save notes')
    )
    expect(btn).not.toBeUndefined()
    btn.click()
  }

  it.each(['', '   ', '\t\t', '\n\n', ' \t\n '])(
    'rejects empty or whitespace-only note (%j) without writing to Firestore',
    async (badNote) => {
      await renderPage()
      await act(async () => {
        setNotes(badNote)
      })
      await act(async () => {
        clickSaveNotes()
      })

      expect(mocks.updateDoc).not.toHaveBeenCalled()
      expect(mocks.logComplaintEvent).not.toHaveBeenCalled()
      expect(mocks.toastSuccess).not.toHaveBeenCalled()
      expect(mocks.toastError).toHaveBeenCalled()
    }
  )

  it('trims leading/trailing whitespace while preserving internal newlines on valid note save', async () => {
    await renderPage()
    await act(async () => {
      setNotes('  Line one\nLine two  ')
    })
    await act(async () => {
      clickSaveNotes()
    })

    expect(mocks.updateDoc).toHaveBeenCalledWith(
      expect.objectContaining({ col: 'issues', id: 'issue-719' }),
      expect.objectContaining({ resolutionNotes: 'Line one\nLine two' })
    )
    expect(mocks.logComplaintEvent).toHaveBeenCalledWith(
      'issue-719',
      expect.objectContaining({ remarks: 'Line one\nLine two' })
    )
    expect(mocks.toastSuccess).toHaveBeenCalled()
  })
})
