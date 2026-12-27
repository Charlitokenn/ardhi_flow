import { createMiddleware } from 'hono/factory'
import { requestIdOf } from '../lib/errors'
import type { Env, Variables } from '../types'

const NEXTSMS_WEBHOOK = '/api/webhooks/nextsms/'

// One line per request. Never the query string (the presence socket's token is
// in it), and never the NextSMS webhook key, which is a secret in the path.
export const requestLog = () =>
  createMiddleware<{ Bindings: Env; Variables: Variables }>(async (c, next) => {
    const requestId = requestIdOf(c)
    const startedAt = Date.now()
    await next()
    // c.req.path is decoded, so an encoded spelling cannot dodge the mask. The
    // raw path is what gets logged, so it cannot hold a line break.
    const path = c.req.path.startsWith(NEXTSMS_WEBHOOK) ? `${NEXTSMS_WEBHOOK}***` : new URL(c.req.url).pathname
    console.log(`${c.req.method} ${path} ${c.res.status} ${Date.now() - startedAt}ms ${requestId}`)
  })
