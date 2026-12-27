import path from 'node:path'
import { expect, it } from 'vitest'
import { experimental_readRawConfig } from 'wrangler'

// Settings that protect the API but live outside the code. A change here ships
// without any other test noticing.
const { rawConfig: config } = experimental_readRawConfig({ config: path.resolve(import.meta.dirname, '../../wrangler.jsonc') })

it('serves only app.ardhiflow.cc (spec 0007, AC-18)', () => {
  expect(config.routes).toEqual([{ pattern: 'app.ardhiflow.cc', custom_domain: true }])
  expect(config.workers_dev).toBe(false)
  expect(config.preview_urls).toBe(false)
})

it('accepts logins made for the live app only (AC-2)', () => {
  expect(config.vars?.CLERK_ALLOWED_ORIGINS).toBe('https://app.ardhiflow.cc')
})

it('allows 600 requests a minute (AC-13)', () => {
  expect(config.ratelimits).toEqual([expect.objectContaining({ name: 'API_RATE_LIMITER', simple: { limit: 600, period: 60 } })])
})

it('keeps query strings and raw webhook addresses out of the logs (AC-11)', () => {
  expect(config.observability).toMatchObject({ redact_query_string: true, logs: { invocation_logs: false } })
})
