import { describe, expect, it, vi } from 'vitest'
import type { Request, Response } from 'express'
import { createSlidingWindowRateLimiter } from './rateLimit.js'

function createMockRes() {
  const headers: Record<string, string> = {}
  const res = {
    statusCode: 200,
    body: null as unknown,
    setHeader(name: string, value: string) {
      headers[name] = value
    },
    status(code: number) {
      this.statusCode = code
      return this
    },
    json(payload: unknown) {
      this.body = payload
      return this
    },
  }
  return { res: res as unknown as Response, raw: res, headers }
}

describe('createSlidingWindowRateLimiter', () => {
  it('allows requests within the window and sets rate-limit headers', () => {
    let clock = 1_700_000_000_000
    const limiter = createSlidingWindowRateLimiter({
      windowMs: 60_000,
      maxRequests: 2,
      now: () => clock,
    })

    const req = { ip: '10.0.0.1' } as Request
    const next = vi.fn()

    const r1 = createMockRes()
    limiter(req, r1.res, next)
    expect(next).toHaveBeenCalledTimes(1)
    expect(r1.headers['X-RateLimit-Limit']).toBe('2')
    expect(r1.headers['X-RateLimit-Remaining']).toBe('1')

    const r2 = createMockRes()
    limiter(req, r2.res, next)
    expect(next).toHaveBeenCalledTimes(2)
    expect(r2.headers['X-RateLimit-Remaining']).toBe('0')
  })

  it('rejects burst requests with 429 and retryAfterSeconds, then recovers after window slides', () => {
    let clock = 1_700_000_000_000
    const limiter = createSlidingWindowRateLimiter({
      windowMs: 10_000,
      maxRequests: 1,
      now: () => clock,
    })

    const req = { ip: '10.0.0.2' } as Request
    const next = vi.fn()

    limiter(req, createMockRes().res, next)
    expect(next).toHaveBeenCalledTimes(1)

    clock += 2_500
    const blocked = createMockRes()
    limiter(req, blocked.res, next)
    expect(next).toHaveBeenCalledTimes(1)
    expect(blocked.raw.statusCode).toBe(429)
    expect(blocked.headers['Retry-After']).toBe('8')
    expect(blocked.raw.body).toMatchObject({
      success: false,
      error: {
        code: 'rate_limit_exceeded',
        retryAfterSeconds: 8,
      },
    })

    // Advance past the 10s sliding window
    clock += 8_000
    const recovered = createMockRes()
    limiter(req, recovered.res, next)
    expect(next).toHaveBeenCalledTimes(2)
  })

  it('isolates rate-limit buckets per key', () => {
    const limiter = createSlidingWindowRateLimiter({
      windowMs: 60_000,
      maxRequests: 1,
    })

    const next = vi.fn()
    limiter({ ip: '10.0.0.10' } as Request, createMockRes().res, next)
    limiter({ ip: '10.0.0.11' } as Request, createMockRes().res, next)
    expect(next).toHaveBeenCalledTimes(2)
  })
})
