import { describe, expect, it, vi } from 'vitest'
import {
  WEBHOOK_EVENTS,
  validateWebhookUrl,
  createDeliveryId,
  matchesSubscription,
  signWebhookPayload,
  verifyWebhookSignature,
  computeRetryDelayMs,
  deliverWebhookWithRetry,
  replayDeadLetterEntry,
} from './webhookDelivery.js'

const SUBSCRIPTION = {
  id: 'sub-311',
  url: 'https://hooks.municipality.example/civic-events',
  secret: 'whsec_test_secret_1234567890',
  events: ['complaint.created', 'complaint.resolved'],
  active: true,
}

describe('webhookDelivery (#515)', () => {
  describe('SSRF protection', () => {
    it('accepts valid HTTPS public webhook URLs', () => {
      expect(validateWebhookUrl('https://hooks.municipality.example/events').valid).toBe(true)
    })

    it.each([
      'http://hooks.municipality.example/events',
      'https://localhost/hook',
      'https://127.0.0.1/hook',
      'https://10.0.0.5/hook',
      'https://172.16.0.1/hook',
      'https://192.168.1.25/hook',
      'https://169.254.169.254/latest/meta-data',
      'https://metadata.google.internal/computeMetadata/v1/',
      'https://[::1]/hook',
      'https://user:pass@hooks.example.com/hook',
      'not-a-url',
    ])('blocks unsafe webhook target: %s', (url) => {
      expect(validateWebhookUrl(url).valid).toBe(false)
    })
  })

  describe('Subscription matching & deterministic delivery IDs', () => {
    it('supports all lifecycle events and rejects unknown or inactive subscriptions', () => {
      expect(WEBHOOK_EVENTS).toContain('complaint.escalated')
      expect(matchesSubscription(SUBSCRIPTION, 'complaint.created')).toBe(true)
      expect(matchesSubscription(SUBSCRIPTION, 'complaint.reopened')).toBe(false)
      expect(matchesSubscription({ ...SUBSCRIPTION, active: false }, 'complaint.created')).toBe(false)
      expect(matchesSubscription({ ...SUBSCRIPTION, events: ['*'] }, 'complaint.reopened')).toBe(true)
    })

    it('produces deterministic delivery IDs for identical events', () => {
      const a = createDeliveryId({ subscriptionId: 'sub-1', eventType: 'complaint.created', eventId: 'ev-42' })
      const b = createDeliveryId({ subscriptionId: 'sub-1', eventType: 'complaint.created', eventId: 'ev-42' })
      const c = createDeliveryId({ subscriptionId: 'sub-1', eventType: 'complaint.created', eventId: 'ev-43' })
      expect(a).toBe(b)
      expect(a).not.toBe(c)
    })
  })

  describe('HMAC-SHA256 signing and replay window', () => {
    it('signs and verifies payload inside replay window', () => {
      const body = JSON.stringify({ eventId: 'ev-1', status: 'Resolved' })
      const { header } = signWebhookPayload({ body, secret: SUBSCRIPTION.secret, timestampSec: 1_700_000_000 })

      expect(
        verifyWebhookSignature({
          body,
          secret: SUBSCRIPTION.secret,
          signatureHeader: header,
          nowSec: 1_700_000_120,
        }).valid
      ).toBe(true)
    })

    it('rejects tampered payloads and stale replay timestamps', () => {
      const body = JSON.stringify({ eventId: 'ev-1', status: 'Resolved' })
      const { header } = signWebhookPayload({ body, secret: SUBSCRIPTION.secret, timestampSec: 1_700_000_000 })

      expect(
        verifyWebhookSignature({
          body: JSON.stringify({ eventId: 'ev-1', status: 'Tampered' }),
          secret: SUBSCRIPTION.secret,
          signatureHeader: header,
          nowSec: 1_700_000_010,
        }).valid
      ).toBe(false)

      expect(
        verifyWebhookSignature({
          body,
          secret: SUBSCRIPTION.secret,
          signatureHeader: header,
          nowSec: 1_700_000_999,
          replayWindowSec: 300,
        }).valid
      ).toBe(false)
    })
  })

  describe('Bounded retry and DLQ replay', () => {
    it('caps exponential backoff delays at maxDelayMs', () => {
      expect(computeRetryDelayMs(1, { baseDelayMs: 1000, maxDelayMs: 5000 })).toBe(1000)
      expect(computeRetryDelayMs(2, { baseDelayMs: 1000, maxDelayMs: 5000 })).toBe(2000)
      expect(computeRetryDelayMs(5, { baseDelayMs: 1000, maxDelayMs: 5000 })).toBe(5000)
    })

    it('retries transient 5xx responses and succeeds when endpoint recovers', async () => {
      const fetchImpl = vi
        .fn()
        .mockResolvedValueOnce({ status: 503 })
        .mockResolvedValueOnce({ status: 502 })
        .mockResolvedValueOnce({ status: 200 })
      const sleepImpl = vi.fn().mockResolvedValue(undefined)

      const result = await deliverWebhookWithRetry({
        subscription: SUBSCRIPTION,
        eventType: 'complaint.created',
        eventId: 'ev-retry-1',
        payload: { id: 'CMP-1' },
        fetchImpl,
        sleepImpl,
        maxAttempts: 4,
      })

      expect(result.status).toBe('delivered')
      expect(result.attempts).toHaveLength(3)
      expect(sleepImpl).toHaveBeenCalledTimes(2)
    })

    it('moves exhausted deliveries to dead_letter and replays cleanly', async () => {
      const failingFetch = vi.fn().mockResolvedValue({ status: 500 })
      const sleepImpl = vi.fn().mockResolvedValue(undefined)

      const failed = await deliverWebhookWithRetry({
        subscription: SUBSCRIPTION,
        eventType: 'complaint.resolved',
        eventId: 'ev-dlq-1',
        payload: { id: 'CMP-99' },
        fetchImpl: failingFetch,
        sleepImpl,
        maxAttempts: 3,
      })

      expect(failed.status).toBe('dead_letter')
      expect(failed.dlqEntry).toBeTruthy()
      expect(failed.dlqEntry.attempts).toHaveLength(3)

      const recoveredFetch = vi.fn().mockResolvedValue({ status: 202 })
      const replayed = await replayDeadLetterEntry({
        dlqEntry: failed.dlqEntry,
        subscription: SUBSCRIPTION,
        fetchImpl: recoveredFetch,
        sleepImpl,
      })

      expect(replayed.status).toBe('delivered')
      expect(replayed.replayCount).toBe(1)
    })

    it('does not retry non-retryable 4xx responses', async () => {
      const fetchImpl = vi.fn().mockResolvedValue({ status: 400 })
      const sleepImpl = vi.fn().mockResolvedValue(undefined)

      const result = await deliverWebhookWithRetry({
        subscription: SUBSCRIPTION,
        eventType: 'complaint.created',
        eventId: 'ev-400',
        payload: { id: 'CMP-400' },
        fetchImpl,
        sleepImpl,
        maxAttempts: 5,
      })

      expect(result.status).toBe('dead_letter')
      expect(fetchImpl).toHaveBeenCalledTimes(1)
      expect(sleepImpl).not.toHaveBeenCalled()
    })
  })
})
