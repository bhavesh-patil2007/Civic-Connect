import type { NextFunction, Request, Response } from 'express'

export interface SlidingWindowOptions {
  windowMs?: number
  maxRequests?: number
  keyGenerator?: (req: Request) => string
  now?: () => number
}

interface WindowEntry {
  timestamps: number[]
}

/**
 * Creates an in-memory sliding-window rate limiter Express middleware.
 * Returns HTTP 429 with `Retry-After` and `retryAfterSeconds` when the quota is exceeded.
 */
export function createSlidingWindowRateLimiter(options: SlidingWindowOptions = {}) {
  const windowMs = Math.max(1000, options.windowMs ?? 60_000)
  const maxRequests = Math.max(1, options.maxRequests ?? 60)
  const nowFn = options.now ?? (() => Date.now())
  const keyGenerator =
    options.keyGenerator ??
    ((req: Request) => {
      const uid = (req as Request & { user?: { uid?: string } }).user?.uid
      if (uid) return `uid:${uid}`
      return `ip:${req.ip || req.socket?.remoteAddress || 'unknown'}`
    })

  const store = new Map<string, WindowEntry>()

  return function slidingWindowRateLimit(req: Request, res: Response, next: NextFunction) {
    const now = nowFn()
    const windowStart = now - windowMs
    const key = keyGenerator(req)

    const existing = store.get(key) ?? { timestamps: [] }
    const active = existing.timestamps.filter((ts) => ts > windowStart)

    if (active.length >= maxRequests) {
      const oldestActive = active[0]
      const retryAfterMs = Math.max(1000, oldestActive + windowMs - now)
      const retryAfterSeconds = Math.ceil(retryAfterMs / 1000)

      store.set(key, { timestamps: active })
      res.setHeader('X-RateLimit-Limit', String(maxRequests))
      res.setHeader('X-RateLimit-Remaining', '0')
      res.setHeader('Retry-After', String(retryAfterSeconds))

      res.status(429).json({
        success: false,
        error: {
          code: 'rate_limit_exceeded',
          message: `Too many requests. Please retry in ${retryAfterSeconds} second${retryAfterSeconds === 1 ? '' : 's'}.`,
          retryAfterSeconds,
        },
      })
      return
    }

    active.push(now)
    store.set(key, { timestamps: active })

    const remaining = Math.max(0, maxRequests - active.length)
    res.setHeader('X-RateLimit-Limit', String(maxRequests))
    res.setHeader('X-RateLimit-Remaining', String(remaining))
    next()
  }
}
