// Every failure answer and every logged error of the API goes through here
// (spec 0007, "Errors" and "Logs"). The web app acts only on `code`.

import type { Context } from 'hono'
import { HTTPException } from 'hono/http-exception'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { NeonDbError } from '@neondatabase/serverless'
import { ConnectionStringDecryptError, KeyringError, SecretDecryptError } from './crypto'

// Status and wording per code. `database_unavailable` has a second wording for
// writes, see handleError().
const API_ERRORS = {
  missing_token: [401, 'Please sign in'],
  invalid_token: [401, 'Your session is not valid'],
  no_organization: [403, 'Choose an organization first'],
  admin_only: [403, 'Only an admin can do this'],
  not_author: [403, 'Only the author or an admin can change this comment'],
  not_found: [404, 'Not found'],
  tenant_missing: [404, 'This workspace does not exist yet'],
  tenant_inactive: [409, 'This workspace is not available'],
  rate_limited: [429, 'Too many requests. Wait a minute and try again'],
  server_config: [500, 'Something is wrong on our side'],
  internal: [500, 'Something went wrong'],
  tenant_unavailable: [503, 'We could not open your workspace. Try again shortly'],
  database_unavailable: [503, 'We could not reach your data. Try again shortly'],
} as const satisfies Record<string, readonly [ContentfulStatusCode, string]>

export type ApiErrorCode = keyof typeof API_ERRORS | 'bad_request'

const RETRY_AFTER_SECONDS: Partial<Record<ApiErrorCode, string>> = {
  rate_limited: '60',
  tenant_unavailable: '5',
  database_unavailable: '5',
}

const WRITE_NOT_CONFIRMED = 'We could not confirm this was saved. Check before trying again'
// POST routes that only read.
const READ_ONLY_POSTS: ReadonlySet<string> = new Set([
  '/api/campaigns/audience-preview',
  '/api/message-templates/preview',
])

export function newRequestId(headers: Headers): string {
  return headers.get('cf-ray') ?? crypto.randomUUID()
}

// Set by requestLog(). The fallback is for sub apps run on their own in tests.
export function requestIdOf(c: Context): string {
  const existing: unknown = c.get('requestId')
  if (typeof existing === 'string') return existing
  const created = newRequestId(c.req.raw.headers)
  c.set('requestId', created)
  return created
}

export function apiError<S extends ContentfulStatusCode>(c: Context, status: S, code: ApiErrorCode, message: string) {
  const retryAfter = RETRY_AFTER_SECONDS[code]
  if (retryAfter) c.header('Retry-After', retryAfter)
  return c.json({ error: message, code, requestId: requestIdOf(c) }, status)
}

// The usual case: the status and wording that belong to the code.
export function knownError<C extends keyof typeof API_ERRORS>(c: Context, code: C) {
  const [status, message] = API_ERRORS[code]
  return apiError(c, status as (typeof API_ERRORS)[C][0], code, message)
}

// The same body where there is no Hono context (the presence socket's guard).
export function errorResponse(headers: Headers, code: keyof typeof API_ERRORS, status: number = API_ERRORS[code][0]) {
  const retryAfter = RETRY_AFTER_SECONDS[code]
  return Response.json(
    { error: API_ERRORS[code][1], code, requestId: newRequestId(headers) },
    { status, headers: retryAfter ? { 'Retry-After': retryAfter } : undefined },
  )
}

// The catalog could not be read, or a write to it could not be confirmed.
export class CatalogUnavailableError extends Error {
  constructor(cause: unknown) {
    super('The catalog is unreachable', { cause })
    this.name = 'CatalogUnavailableError'
  }
}

function findNeonError(err: unknown): NeonDbError | null {
  let current: unknown = err
  for (let depth = 0; depth < 8 && current instanceof Error; depth++) {
    if (current instanceof NeonDbError) return current
    current = current.cause
  }
  return null
}

// True when the database never gave an answer of its own: the connection
// failed, timed out, or Neon's endpoint answered 5xx. The driver has no field
// for that status, only its message, so errors.test.ts runs the real driver to
// notice an upgrade that changes the wording.
export function isDatabaseUnreachable(err: unknown): boolean {
  const found = findNeonError(err)
  if (!found || found.code) return false
  return Boolean(found.sourceError) || found.message.startsWith('Server error (HTTP status 5')
}

// What may be logged about an error. Never `message`, `detail` or `params`:
// Drizzle puts the query's values, so customer data, in its message.
export function safeErrorInfo(err: unknown): string {
  if (!(err instanceof Error)) return 'error'
  const database = findNeonError(err)
  const parts = [database ? database.name : err.name]
  if (database?.code) parts.push(`code=${database.code}`)
  if (database?.constraint) parts.push(`constraint=${database.constraint}`)
  if (database?.table) parts.push(`table=${database.table}`)
  return parts.join(' ')
}

// app.onError
export function handleError(err: Error, c: Context): Response {
  if (err instanceof HTTPException) {
    if (err.status < 500) {
      return apiError(c, err.status as ContentfulStatusCode, 'bad_request', err.message || 'Bad request')
    }
    console.error(`[api] ${requestIdOf(c)} ${safeErrorInfo(err)}`)
    return apiError(c, err.status as ContentfulStatusCode, 'internal', API_ERRORS.internal[1])
  }

  console.error(`[api] ${requestIdOf(c)} ${safeErrorInfo(err)}`)

  if (err instanceof CatalogUnavailableError) return knownError(c, 'tenant_unavailable')
  if (err instanceof KeyringError || err instanceof ConnectionStringDecryptError || err instanceof SecretDecryptError) {
    return knownError(c, 'server_config')
  }
  if (isDatabaseUnreachable(err)) {
    const isRead = c.req.method === 'GET' || (c.req.method === 'POST' && READ_ONLY_POSTS.has(c.req.path))
    return isRead
      ? knownError(c, 'database_unavailable')
      : apiError(c, 503, 'database_unavailable', WRITE_NOT_CONFIRMED)
  }
  return knownError(c, 'internal')
}
