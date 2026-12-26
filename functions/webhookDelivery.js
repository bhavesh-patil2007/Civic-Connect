import crypto from 'node:crypto'

export const WEBHOOK_EVENTS = Object.freeze([
  'complaint.created',
  'complaint.assigned',
  'complaint.escalated',
  'complaint.resolved',
  'complaint.reopened',
])

export const DEFAULT_MAX_ATTEMPTS = 5
export const DEFAULT_BASE_DELAY_MS = 1000
export const DEFAULT_MAX_DELAY_MS = 60_000
export const DEFAULT_REPLAY_WINDOW_SEC = 300
export const DEFAULT_TIMEOUT_MS = 5000

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'metadata.google.internal',
  'metadata',
  '0.0.0.0',
  '::1',
  '[::1]',
])

function isPrivateOrBlockedIpv4(hostname) {
  const match = hostname.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (!match) return false
  const octets = match.slice(1).map((part) => Number(part))
  if (octets.some((o) => Number.isNaN(o) || o < 0 || o > 255)) return true

  const [a, b] = octets
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 169 && b === 254) return true // link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 100 && b >= 64 && b <= 127) return true // CGNAT
  if (a >= 224) return true // multicast / reserved
  return false
}

function isBlockedIpv6(hostname) {
  const cleaned = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (!cleaned.includes(':')) return false
  if (cleaned === '::1' || cleaned === '::') return true
  if (cleaned.startsWith('fe80:')) return true // link-local
  if (cleaned.startsWith('fc') || cleaned.startsWith('fd')) return true // unique local
  if (cleaned.startsWith('::ffff:')) {
    return isPrivateOrBlockedIpv4(cleaned.slice(7))
  }
  return false
}

/**
 * Validates that a webhook destination URL uses HTTPS and cannot target
 * loopback, private RFC1918, link-local, or cloud metadata endpoints (SSRF).
 */
export function validateWebhookUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { valid: false, reason: 'Webhook URL is required.' }
  }

  let parsed
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    return { valid: false, reason: 'Webhook URL is malformed.' }
  }

  if (parsed.protocol !== 'https:') {
    return { valid: false, reason: 'Webhook URL must use HTTPS.' }
  }

  if (parsed.username || parsed.password) {
    return { valid: false, reason: 'Webhook URL must not embed credentials.' }
  }

  const host = parsed.hostname.toLowerCase()
  if (
    BLOCKED_HOSTNAMES.has(host) ||
    host.endsWith('.localhost') ||
    host.endsWith('.internal') ||
    isPrivateOrBlockedIpv4(host) ||
    isBlockedIpv6(host)
  ) {
    return { valid: false, reason: 'Webhook target host is blocked by SSRF policy.' }
  }

  return { valid: true, normalizedUrl: parsed.toString() }
}

export function createDeliveryId({ subscriptionId, eventType, eventId }) {
  const raw = `${subscriptionId || ''}:${eventType || ''}:${eventId || ''}`
  const digest = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 24)
  return `dlv_${digest}`
}

export function matchesSubscription(subscription, eventType) {
  if (!subscription || subscription.active === false) return false
  if (!WEBHOOK_EVENTS.includes(eventType)) return false
  const events = Array.isArray(subscription.events) ? subscription.events : []
  return events.includes('*') || events.includes(eventType)
}

export function signWebhookPayload({ body, secret, timestampSec = Math.floor(Date.now() / 1000) }) {
  if (!secret || typeof secret !== 'string') {
    throw new Error('Signing secret is required.')
  }
  const serialized = typeof body === 'string' ? body : JSON.stringify(body)
  const signedContent = `${timestampSec}.${serialized}`
  const signature = crypto
    .createHmac('sha256', secret)
    .update(signedContent)
    .digest('hex')

  return {
    header: `t=${timestampSec},v1=${signature}`,
    timestampSec,
    signature,
  }
}

export function verifyWebhookSignature({
  body,
  secret,
  signatureHeader,
  nowSec = Math.floor(Date.now() / 1000),
  replayWindowSec = DEFAULT_REPLAY_WINDOW_SEC,
}) {
  if (!secret || typeof signatureHeader !== 'string') {
    return { valid: false, reason: 'Missing signature header or secret.' }
  }

  const parts = Object.fromEntries(
    signatureHeader.split(',').map((segment) => {
      const idx = segment.indexOf('=')
      if (idx === -1) return ['', '']
      return [segment.slice(0, idx).trim(), segment.slice(idx + 1).trim()]
    })
  )

  const timestampSec = Number(parts.t)
  const providedSig = parts.v1
  if (!Number.isFinite(timestampSec) || !providedSig || !/^[0-9a-f]{64}$/.test(providedSig)) {
    return { valid: false, reason: 'Malformed signature header.' }
  }

  if (Math.abs(nowSec - timestampSec) > replayWindowSec) {
    return { valid: false, reason: 'Signature timestamp outside replay window.' }
  }

  const { signature: expectedSig } = signWebhookPayload({ body, secret, timestampSec })
  const valid = crypto.timingSafeEqual(
    Buffer.from(providedSig, 'hex'),
    Buffer.from(expectedSig, 'hex')
  )

  return valid
    ? { valid: true, timestampSec }
    : { valid: false, reason: 'Signature mismatch.' }
}

export function computeRetryDelayMs(
  attempt,
  { baseDelayMs = DEFAULT_BASE_DELAY_MS, maxDelayMs = DEFAULT_MAX_DELAY_MS } = {}
) {
  const safeAttempt = Math.max(1, Number(attempt) || 1)
  return Math.min(maxDelayMs, baseDelayMs * 2 ** (safeAttempt - 1))
}

function isRetryableStatus(status) {
  return status === 429 || (status >= 500 && status <= 599)
}

/**
 * Delivers a signed webhook payload with bounded exponential backoff retries.
 * Exhausted deliveries are returned with `status: 'dead_letter'` and a DLQ record.
 */
export async function deliverWebhookWithRetry({
  subscription,
  eventType,
  eventId,
  payload,
  fetchImpl = globalThis.fetch,
  sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  nowMs = () => Date.now(),
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  baseDelayMs = DEFAULT_BASE_DELAY_MS,
  maxDelayMs = DEFAULT_MAX_DELAY_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  const urlCheck = validateWebhookUrl(subscription?.url)
  if (!urlCheck.valid) {
    return {
      status: 'rejected',
      reason: urlCheck.reason,
      attempts: [],
      dlqEntry: null,
    }
  }

  const body = JSON.stringify({
    eventId,
    eventType,
    occurredAt: new Date(nowMs()).toISOString(),
    data: payload,
  })
  const deliveryId = createDeliveryId({
    subscriptionId: subscription.id,
    eventType,
    eventId,
  })
  const attempts = []

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const timestampSec = Math.floor(nowMs() / 1000)
    const { header: signature } = signWebhookPayload({
      body,
      secret: subscription.secret,
      timestampSec,
    })

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    let httpStatus = null
    let errorMessage = null

    try {
      const response = await fetchImpl(urlCheck.normalizedUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CivicConnect-Event': eventType,
          'X-CivicConnect-Delivery-ID': deliveryId,
          'X-CivicConnect-Signature': signature,
          'X-CivicConnect-Attempt': String(attempt),
        },
        body,
        signal: controller.signal,
      })
      httpStatus = response?.status ?? 0
      if (httpStatus >= 200 && httpStatus < 300) {
        attempts.push({ attempt, httpStatus, ok: true, timestamp: nowMs() })
        return {
          status: 'delivered',
          deliveryId,
          attempts,
          dlqEntry: null,
        }
      }

      attempts.push({ attempt, httpStatus, ok: false, timestamp: nowMs() })
      if (!isRetryableStatus(httpStatus)) {
        break
      }
    } catch (err) {
      errorMessage = err?.name === 'AbortError' ? 'Request timed out' : err?.message || 'Network error'
      attempts.push({ attempt, httpStatus: null, ok: false, error: errorMessage, timestamp: nowMs() })
    } finally {
      clearTimeout(timer)
    }

    if (attempt < maxAttempts) {
      const delayMs = computeRetryDelayMs(attempt, { baseDelayMs, maxDelayMs })
      await sleepImpl(delayMs)
    }
  }

  return {
    status: 'dead_letter',
    deliveryId,
    attempts,
    dlqEntry: {
      deliveryId,
      subscriptionId: subscription.id,
      url: urlCheck.normalizedUrl,
      eventType,
      eventId,
      payload,
      attempts,
      failedAt: nowMs(),
      replayCount: 0,
    },
  }
}

export async function replayDeadLetterEntry({
  dlqEntry,
  subscription,
  ...options
}) {
  if (!dlqEntry || !subscription) {
    throw new Error('Both dlqEntry and subscription are required to replay.')
  }
  const result = await deliverWebhookWithRetry({
    subscription,
    eventType: dlqEntry.eventType,
    eventId: dlqEntry.eventId,
    payload: dlqEntry.payload,
    ...options,
  })
  return {
    ...result,
    replayCount: (dlqEntry.replayCount || 0) + 1,
  }
}
