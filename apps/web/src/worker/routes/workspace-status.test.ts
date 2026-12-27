import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import { NeonDbError } from '@neondatabase/serverless'
import { Webhook } from 'svix'
import { handleError } from '../lib/errors'
import { forgetTenant } from '../lib/tenant-db'
import type { Env } from '../types'
import * as lifecycle from '../lib/tenant-lifecycle'
import webhooks from './webhooks/clerk'
import workspaceStatus from './workspace-status'

const clerk = vi.hoisted(() => ({
  claims: { sub: 'user_1', org_id: 'org_1', org_role: 'org:admin' } as Record<string, string>,
  getOrganization: vi.fn(),
}))
// The token rules have their own tests (index.test.ts).
vi.mock('../middleware/clerk-auth', () => ({
  clerkAuth: () => async (c: { set: (key: string, value: string) => void }, next: () => Promise<void>) => {
    c.set('userId', clerk.claims.sub)
    c.set('orgId', clerk.claims.org_id)
    c.set('orgRole', clerk.claims.org_role)
    await next()
  },
}))
vi.mock('@clerk/backend', () => ({
  createClerkClient: () => ({ organizations: { getOrganization: clerk.getOrganization } }),
}))
vi.mock('@clerk/backend/errors', () => ({ isClerkAPIResponseError: (err: unknown) => !!(err as { clerk?: boolean }).clerk }))
const presence = vi.hoisted(() => ({ close: vi.fn(async () => undefined) }))
vi.mock('../durable-objects/tenant-presence', () => ({ closePresence: presence.close }))
vi.mock('../lib/tenant-db', () => ({ forgetTenant: vi.fn() }))
vi.mock('../lib/operator-alerts', () => ({ alertOnce: vi.fn(async () => undefined) }))
vi.mock('../lib/tenant-lifecycle', async (original) => ({
  isReadyToSetUp: (await original<typeof lifecycle>()).isReadyToSetUp,
  admitOrganization: vi.fn(),
  getRetryAvailableAt: vi.fn(async () => null),
  getTenantStatus: vi.fn(async () => null),
  retryFailedSetup: vi.fn(async () => false),
  lockTenant: vi.fn(),
  logEvent: vi.fn(async () => undefined),
  renameOrganization: vi.fn(async () => true),
}))

const mocked = vi.mocked(lifecycle)
const SECRET = `whsec_${Buffer.from('a test signing secret').toString('base64')}`
const queueSend = vi.fn()
const env = {
  CATALOG_DATABASE_URL: 'postgres://u:p@catalog.test/db',
  CLERK_WEBHOOK_SECRET: SECRET,
  DEFAULT_TENANT_REGION: 'aws-eu-central-1',
  API_RATE_LIMITER: { limit: async () => ({ success: true }) },
  TENANT_PROVISION_QUEUE: { send: queueSend },
} as unknown as Env
const ctx = { waitUntil: () => undefined, passThroughOnException: () => undefined, props: {} } as never

const pendingRow = { status: 'pending', nextAttemptAt: new Date(0), leaseExpiresAt: null } as lifecycle.TenantRow
const call = async (method: string, path: string) => {
  const app = new Hono<{ Bindings: Env }>().route('/', workspaceStatus)
  app.onError(handleError)
  const res = await app.request(path, { method, headers: { Authorization: 'Bearer t' } }, env, ctx)
  return { status: res.status, body: await res.json() }
}

beforeEach(() => {
  clerk.claims = { sub: 'user_1', org_id: 'org_1', org_role: 'org:admin' }
  clerk.getOrganization.mockReset()
  for (const fn of [queueSend, presence.close]) fn.mockReset()
  mocked.getTenantStatus.mockReset().mockResolvedValue(null)
  mocked.getRetryAvailableAt.mockReset().mockResolvedValue(null)
  mocked.retryFailedSetup.mockReset().mockResolvedValue(false)
  mocked.admitOrganization.mockReset().mockResolvedValue(pendingRow)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})

describe('GET /api/workspace-status', () => {
  it('answers 503 when the catalog cannot be reached, after a second try', async () => {
    mocked.getTenantStatus.mockRejectedValue(Object.assign(new NeonDbError('down'), { sourceError: new Error('down') }))
    expect(await call('GET', '/')).toMatchObject({ status: 503, body: { code: 'tenant_unavailable' } })
    expect(mocked.getTenantStatus).toHaveBeenCalledTimes(2)
  })

  it('reports a failed write the same way, without repeating it', async () => {
    mocked.retryFailedSetup.mockRejectedValue(Object.assign(new NeonDbError('down'), { sourceError: new Error('down') }))
    expect(await call('POST', '/retry')).toMatchObject({ status: 503, body: { code: 'tenant_unavailable' } })
    expect(mocked.retryFailedSetup).toHaveBeenCalledTimes(1)
  })

  it('offers a retry to admins only', async () => {
    mocked.getTenantStatus.mockResolvedValue('failed')
    expect((await call('GET', '/')).body).toMatchObject({ state: 'failed', canRetry: true })
    clerk.claims.org_role = 'org:member'
    expect((await call('GET', '/')).body).toMatchObject({ state: 'failed', canRetry: false })
  })
})

describe('POST /api/workspace-status/start', () => {
  it('admits an unknown organization with its creator from Clerk (AC-6)', async () => {
    clerk.getOrganization.mockResolvedValue({ name: 'Acme', createdBy: 'user_9' })
    expect((await call('POST', '/start')).status).toBe(200)
    expect(mocked.admitOrganization.mock.calls[0][1]).toEqual({
      orgId: 'org_1', name: 'Acme', createdByUserId: 'user_9', region: 'aws-eu-central-1',
    })
    expect(queueSend).toHaveBeenCalledWith({ clerkOrgId: 'org_1' })
  })

  it('does nothing when the organization is already known', async () => {
    mocked.getTenantStatus.mockResolvedValue('held')
    expect((await call('POST', '/start')).body).toMatchObject({ state: 'held' })
    expect(mocked.admitOrganization).not.toHaveBeenCalled()
  })

  it('tells a missing organization apart from an unreachable Clerk', async () => {
    clerk.getOrganization.mockRejectedValueOnce({ clerk: true, status: 404 })
    expect((await call('POST', '/start')).status).toBe(404)
    clerk.getOrganization.mockRejectedValueOnce(new Error('down'))
    expect((await call('POST', '/start')).status).toBe(502)
  })
})

describe('POST /api/workspace-status/retry', () => {
  it('refuses members, whatever the status (AC-9)', async () => {
    clerk.claims.org_role = 'org:member'
    expect((await call('POST', '/retry')).status).toBe(403)
    expect(mocked.retryFailedSetup).not.toHaveBeenCalled()
  })

  it('says when a blocked retry opens again (AC-9)', async () => {
    mocked.getTenantStatus.mockResolvedValue('failed')
    mocked.getRetryAvailableAt.mockResolvedValue(new Date('2030-01-01T00:00:00Z'))
    expect(await call('POST', '/retry')).toMatchObject({ status: 429, body: { retryAvailableAt: '2030-01-01T00:00:00.000Z' } })
  })

  it('answers 409 when there is nothing to retry, and queues when there is', async () => {
    mocked.getTenantStatus.mockResolvedValue('active')
    expect((await call('POST', '/retry')).status).toBe(409)
    mocked.retryFailedSetup.mockResolvedValue(true)
    expect((await call('POST', '/retry')).status).toBe(200)
    expect(queueSend).toHaveBeenCalledTimes(1)
  })
})

describe('Clerk webhook', () => {
  const post = (type: string, data: unknown, secret = SECRET) => {
    const payload = JSON.stringify({ type, data })
    const at = new Date()
    return webhooks.request('/clerk', {
      method: 'POST',
      body: payload,
      headers: {
        'svix-id': 'msg_1',
        'svix-timestamp': String(Math.floor(at.getTime() / 1000)),
        'svix-signature': new Webhook(secret).sign('msg_1', at, payload),
      },
    }, env, ctx)
  }

  it('rejects a bad signature before any database work', async () => {
    const wrong = `whsec_${Buffer.from('some other secret').toString('base64')}`
    expect((await post('organization.deleted', { id: 'org_1' }, wrong)).status).toBe(400)
    expect(mocked.lockTenant).not.toHaveBeenCalled()
  })

  it('admits, then answers 500 when the queue is down so Clerk sends again', async () => {
    expect((await post('organization.created', { id: 'org_1', name: 'Acme', created_by: 'user_1' })).status).toBe(200)
    queueSend.mockRejectedValue(new Error('down'))
    expect((await post('organization.created', { id: 'org_1', name: 'Acme', created_by: 'user_1' })).status).toBe(500)
  })

  it('locks, forgets the connection and closes presence (AC-16)', async () => {
    mocked.lockTenant.mockResolvedValue({ row: { status: 'pending_deletion' } as lifecycle.TenantRow, changed: true })
    expect((await post('organization.deleted', { id: 'org_1', deleted: true })).status).toBe(200)
    expect(forgetTenant).toHaveBeenCalledWith('org_1')
    expect(presence.close).toHaveBeenCalledWith(env, 'org_1')
  })

  it('renames, and ignores events about anything else (AC-22)', async () => {
    await post('organization.updated', { id: 'org_1', name: 'New' })
    expect(mocked.renameOrganization.mock.calls[0].slice(1)).toEqual(['org_1', 'New'])
    expect((await post('user.created', { id: 'user_1' })).status).toBe(200)
  })
})
