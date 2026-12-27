import { createMiddleware } from 'hono/factory'
import { knownError, safeErrorInfo } from '../lib/errors'
import type { Env, Variables } from '../types'

// About 600 requests a minute for one user (wrangler.jsonc, `ratelimits`).
// Counted per Cloudflare location, so it stops a runaway script and is not an
// exact quota. The one check that lets requests through when it fails.
export const rateLimit = () =>
  createMiddleware<{ Bindings: Env; Variables: Variables }>(async (c, next) => {
    let allowed = true
    try {
      allowed = (await c.env.API_RATE_LIMITER.limit({ key: c.get('userId') })).success
    } catch (err) {
      console.error(`[rate-limit] limiter failed: ${safeErrorInfo(err)}`)
    }
    if (!allowed) return knownError(c, 'rate_limited')
    await next()
  })
