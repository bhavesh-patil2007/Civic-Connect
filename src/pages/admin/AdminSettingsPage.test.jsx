// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { LanguageProvider } from '@/contexts/LanguageContext'
import { AdminSettingsPage } from './AdminSettingsPage'

const mockGetDoc = vi.hoisted(() => vi.fn())
const mockSetDoc = vi.hoisted(() => vi.fn())
const mockLoadNotificationPreferences = vi.hoisted(() => vi.fn())
const mockLoadResolutionTemplates = vi.hoisted(() => vi.fn())
const mockToast = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
}))

vi.mock('firebase/firestore', () => ({
  doc: vi.fn(() => ({})),
  getDoc: mockGetDoc,
  setDoc: mockSetDoc,
  onSnapshot: vi.fn(() => () => {}),
  serverTimestamp: vi.fn(() => 'SERVER_TIMESTAMP'),
}))

vi.mock('@/firebase/services', () => ({ db: {} }))

vi.mock('@/hooks/useAuth', () => ({
  useAuth: () => ({ user: { uid: 'admin-1' } }),
}))

vi.mock('@/firebase/notifications', () => ({
  getPushPermissionStatus: () => 'default',
  requestPushPermission: vi.fn(),
}))

vi.mock('@/firebase/notificationPreferences', () => ({
  loadNotificationPreferences: mockLoadNotificationPreferences,
  saveNotificationPreferences: vi.fn(),
}))

vi.mock('@/firebase/resolutionTemplates', () => ({
  RESOLUTION_TEMPLATE_BODY_MAX_LENGTH: 500,
  RESOLUTION_TEMPLATE_TITLE_MAX_LENGTH: 80,
  createResolutionTemplateId: () => 'tpl-1',
  loadResolutionTemplates: mockLoadResolutionTemplates,
  saveResolutionTemplates: vi.fn(),
}))

vi.mock('@/utils/notificationAudio', () => ({
  initializeNotificationAudio: vi.fn(),
}))

vi.mock('@/components/common/PageHeader', () => ({
  PageHeader: ({ title }) => createElement('h1', null, title),
}))

vi.mock('react-hot-toast', () => ({
  default: mockToast,
}))

globalThis.IS_REACT_ACT_ENVIRONMENT = true

async function mountSettingsPage() {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)

  await act(async () => {
    root.render(createElement(LanguageProvider, null, createElement(AdminSettingsPage)))
    await Promise.resolve()
  })

  return {
    container,
    unmount() {
      act(() => root.unmount())
      container.remove()
    },
  }
}

function setInputValue(input, value) {
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    'value'
  ).set
  setter.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
  input.dispatchEvent(new Event('change', { bubbles: true }))
}

describe('AdminSettingsPage', () => {
  let mounted

  beforeEach(() => {
    localStorage.setItem('civic-connect-language', 'en')
    mockToast.success.mockReset()
    mockToast.error.mockReset()
    mockSetDoc.mockReset().mockResolvedValue()
    mockLoadNotificationPreferences.mockReset().mockResolvedValue({
      sound: true,
      push: false,
      emailDigest: true,
    })
    mockLoadResolutionTemplates.mockReset().mockResolvedValue([])
    mockGetDoc.mockReset().mockResolvedValue({
      exists: () => true,
      data: () => ({
        city: 'Pune',
        adminEmail: 'pune@civicconnect.gov',
        autoAssign: true,
      }),
    })
  })

  afterEach(() => {
    mounted?.unmount()
    mounted = null
  })

  it('updates individual fields via handleFieldChange without overwriting other fields', async () => {
    mounted = await mountSettingsPage()

    const cityInput = mounted.container.querySelector('#city')
    const emailInput = mounted.container.querySelector('#adminEmail')
    const autoAssignSwitch = mounted.container.querySelector('button[role="switch"]')

    expect(cityInput.value).toBe('Pune')
    expect(emailInput.value).toBe('pune@civicconnect.gov')
    expect(autoAssignSwitch.getAttribute('aria-checked')).toBe('true')

    await act(async () => {
      setInputValue(cityInput, 'Mumbai')
    })
    expect(cityInput.value).toBe('Mumbai')
    expect(emailInput.value).toBe('pune@civicconnect.gov')

    await act(async () => {
      setInputValue(emailInput, 'mumbai@civicconnect.gov')
      autoAssignSwitch.click()
    })
    expect(cityInput.value).toBe('Mumbai')
    expect(emailInput.value).toBe('mumbai@civicconnect.gov')
    expect(autoAssignSwitch.getAttribute('aria-checked')).toBe('false')
  })

  it('handles save button loading state, success feedback, and error feedback', async () => {
    mounted = await mountSettingsPage()

    const cityInput = mounted.container.querySelector('#city')
    const form = mounted.container.querySelector('form')
    const saveButton = mounted.container.querySelector('button[type="submit"]')

    expect(saveButton.disabled).toBe(false)

    await act(async () => {
      setInputValue(cityInput, 'Bengaluru')
    })

    let resolveSave
    mockSetDoc.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSave = resolve
        })
    )

    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })

    expect(saveButton.disabled).toBe(true)

    await act(async () => {
      resolveSave()
      await Promise.resolve()
    })

    expect(saveButton.disabled).toBe(false)
    expect(mockSetDoc).toHaveBeenCalledWith(
      expect.anything(),
      {
        city: 'Bengaluru',
        adminEmail: 'pune@civicconnect.gov',
        autoAssign: true,
        updatedAt: 'SERVER_TIMESTAMP',
      },
      { merge: true }
    )
    expect(mockToast.success).toHaveBeenCalled()

    mockSetDoc.mockRejectedValueOnce(new Error('Save failed'))
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      await Promise.resolve()
    })

    expect(saveButton.disabled).toBe(false)
    expect(mockToast.error).toHaveBeenCalled()
  })
})
