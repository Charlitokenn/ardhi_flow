// Test only. Runs the real Worker entry: real Clerk tokens signed with a
// throwaway key, and the real Neon driver over a stubbed fetch. A test file
// using it must mock `hono-party` and `durable-objects/tenant-presence`, which
// only load inside the Workers runtime.

import { createSign, generateKeyPairSync } from 'node:crypto'
import { vi } from 'vitest'
import worker from '../index'
import { encryptConnectionString, parseKeyring } from '../lib/crypto'
import { forgetTenant } from '../lib/tenant-db'
import type { Env } from '../types'

export const ORIGIN = 'https://app.test'
export const ORG = 'org_1'
const CATALOG_URL = 'postgres://u:pw@catalog.test/db'

const newKeys = () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  return { privateKey, pem: publicKey.export({ type: 'spki', format: 'pem' }).toString() }
}
const keys = newKeys()
export const strangerKeys = newKeys()

const base64url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')

export function signToken(claims: Record<string, unknown> = {}, privateKey = keys.privateKey): string {
  const now = Math.floor(Date.now() / 1000)
  const body = `${base64url({ alg: 'RS256', typ: 'JWT', kid: 'ins_test' })}.${base64url({
    sub: 'user_1', iss: 'https://clerk.test', azp: ORIGIN, iat: now - 1, nbf: now - 1, exp: now + 3600,
    org_id: ORG, org_role: 'org:admin', ...claims,
  })}`
  return `${body}.${createSign('RSA-SHA256').update(body).sign(privateKey).toString('base64url')}`
}

export interface Statement {
  host: string
  query: string
  params: unknown[]
}
type Reply = { rows?: unknown[][]; error?: Record<string, unknown>; status?: number; text?: string; throws?: Error }

const keyringJson = JSON.stringify({
  current: 'k1',
  keys: { k1: { key: Buffer.alloc(32, 7).toString('base64'), createdAt: new Date().toISOString().slice(0, 10) } },
})

export const tenantUrl = (password = 'pw') => `postgres://u:${password}@tenant.test/db`

export async function createHarness() {
  const store = async (url: string, orgId = ORG) => encryptConnectionString(url, parseKeyring(keyringJson), orgId)
  const statements: Statement[] = []
  const kvPut = vi.fn(async () => undefined)
  const state = {
    status: 'active' as string | null,
    connection: await store(tenantUrl()),
    // Overrides, per database.
    catalog: null as null | (() => Reply),
    tenant: ((): Reply => ({ rows: [] })) as (statement: Statement, connection: string) => Reply,
    limit: async () => ({ success: true }),
  }

  vi.stubGlobal('fetch', async (_url: unknown, init: RequestInit) => {
    const connection = new Headers(init.headers).get('neon-connection-string')
    if (!connection) throw new Error('Unexpected network call')
    const host = new URL(connection).hostname
    const { query, params } = JSON.parse(String(init.body)) as { query: string; params: unknown[] }
    const statement = { host, query, params }
    statements.push(statement)

    const reply = host === 'catalog.test'
      ? state.catalog?.() ?? { rows: state.status === null ? [] : [query.includes('"encrypted_connection_string"') ? [state.status, state.connection] : [state.status]] }
      : state.tenant(statement, connection)
    if (reply.throws) throw reply.throws
    if (reply.error) return Response.json(reply.error, { status: 400 })
    if (reply.status) return new Response(reply.text ?? '', { status: reply.status })
    const rows = reply.rows ?? []
    return Response.json({
      command: 'SELECT', rowCount: rows.length, rows,
      fields: (rows[0] ?? []).map((_, index) => ({ name: `c${index}`, dataTypeID: 25 })),
    })
  })

  const env = {
    CATALOG_DATABASE_URL: CATALOG_URL,
    CLERK_JWT_KEY: keys.pem,
    CLERK_ALLOWED_ORIGINS: `${ORIGIN}, http://localhost:5173`,
    TENANT_CONN_KEYRING: keyringJson,
    TENANT_CACHE: { get: vi.fn(async () => null), put: kvPut, delete: vi.fn(async () => undefined) },
    API_RATE_LIMITER: { limit: vi.fn(() => state.limit()) },
  } as unknown as Env
  const ctx = { waitUntil: () => undefined, passThroughOnException: () => undefined, props: {} } as unknown as ExecutionContext

  forgetTenant(ORG)

  return {
    env, ctx, state, statements, kvPut, store,
    seen: (host: 'catalog.test' | 'tenant.test') => statements.filter((s) => s.host === host),
    call: async (path: string, init: RequestInit & { token?: string | null; json?: unknown } = {}) => {
      const { token = signToken(), json, ...rest } = init
      const headers = new Headers(rest.headers)
      if (token) headers.set('Authorization', `Bearer ${token}`)
      if (json !== undefined) headers.set('content-type', 'application/json')
      const res = await worker.fetch(
        new Request(`${ORIGIN}${path}`, { ...rest, headers, body: json === undefined ? rest.body : JSON.stringify(json) }) as never,
        env,
        ctx,
      )
      const text = await res.text()
      let body: Record<string, unknown> = {}
      try {
        body = JSON.parse(text)
      } catch {
        // Not JSON: an assertion on the body will say so.
      }
      return { status: res.status, headers: res.headers, body, text }
    },
  }
}
