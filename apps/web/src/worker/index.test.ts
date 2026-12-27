import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import worker from './index'
import { createHarness, ORG, signToken, strangerKeys, tenantUrl } from './test/worker-harness'

const party = vi.hoisted(() => ({ reached: vi.fn() }))
vi.mock('hono-party', () => ({
  partyserverMiddleware: () => async (c: { req: { path: string }; text: (body: string) => Response }, next: () => Promise<void>) => {
    if (!c.req.path.startsWith('/api/party/')) return next()
    party.reached()
    return c.text('room')
  },
}))
vi.mock('./durable-objects/tenant-presence', () => ({ TenantPresence: class {}, verifyPresenceConnection: vi.fn(), closePresence: vi.fn() }))

let h: Awaited<ReturnType<typeof createHarness>>
let logs: string[]

beforeEach(async () => {
  party.reached.mockReset()
  logs = []
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logs.push(args.map(String).join(' ')))
  }
  h = await createHarness()
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
// Changes what a token says but keeps its old signature.
const swapClaims = (token: string, claims: Record<string, unknown>) => {
  const [header, payload, signature] = token.split('.')
  return `${header}.${encode({ ...JSON.parse(Buffer.from(payload, 'base64url').toString()), ...claims })}.${signature}`
}
const unsigned = (token: string) => `${encode({ alg: 'none', typ: 'JWT', kid: 'ins_test' })}.${token.split('.')[1]}.`

describe('login check', () => {
  it('lets a signed token through to its own tenant database (AC-1)', async () => {
    const { status, body } = await h.call('/api/payments')
    expect(status).toBe(200)
    expect(body).toEqual([])
    expect(h.seen('catalog.test')[0].params).toContain(ORG)
    expect(h.seen('tenant.test')).toHaveLength(1)
  })

  it.each([
    ['no token', null, 401, 'missing_token'],
    ['a forged signature', () => signToken({}, strangerKeys.privateKey), 401, 'invalid_token'],
    ['an expired token', () => signToken({ exp: 1_000 }), 401, 'invalid_token'],
    ['a token that is not valid yet', () => signToken({ nbf: Math.floor(Date.now() / 1000) + 3600 }), 401, 'invalid_token'],
    ['text that is not a token', () => 'nonsense', 401, 'invalid_token'],
    ['an organization swapped in after signing', () => swapClaims(signToken(), { org_id: 'org_2' }), 401, 'invalid_token'],
    ['a token that says it needs no signature', () => unsigned(signToken()), 401, 'invalid_token'],
    ['no user', () => signToken({ sub: undefined }), 401, 'invalid_token'],
    ['another web address', () => signToken({ azp: 'https://evil.test' }), 401, 'invalid_token'],
    ['a pending session', () => signToken({ sts: 'pending' }), 403, 'no_organization'],
    ['no organization', () => signToken({ org_id: undefined }), 403, 'no_organization'],
    ['an unfilled template', () => signToken({ org_id: '{{org.id}}' }), 403, 'no_organization'],
  ])('refuses %s (AC-1, AC-2)', async (_name, token, status, code) => {
    const res = await h.call('/api/payments', { token: token && token() })
    expect(res).toMatchObject({ status, body: { code, error: expect.any(String), requestId: expect.any(String) } })
    expect(h.statements).toHaveLength(0)
  })

  it('accepts a token with no web address, the built in claim, and any scheme casing (AC-2)', async () => {
    expect((await h.call('/api/payments', { token: signToken({ azp: undefined }) })).status).toBe(200)
    const builtIn = signToken({ org_id: undefined, org_role: undefined, o: { id: ORG, rol: 'admin' } })
    expect((await h.call('/api/accounts/x', { method: 'DELETE', token: builtIn })).status).toBe(404)
    expect((await h.call('/api/payments', { token: null, headers: { Authorization: `bearer ${signToken()}` } })).status).toBe(200)
    expect((await h.call('/api/payments', { token: null, headers: { Authorization: `Basic ${signToken()}` } })).body.code).toBe('missing_token')
  })

  it.each([
    ['missing login key', 'CLERK_JWT_KEY', undefined],
    ['unreadable login key', 'CLERK_JWT_KEY', '-----BEGIN PUBLIC KEY-----\nnope\n-----END PUBLIC KEY-----'],
    ['empty address list', 'CLERK_ALLOWED_ORIGINS', ' , '],
  ])('answers 500 for a %s, with no network call (AC-3)', async (_name, key, value) => {
    Object.assign(h.env, { [key]: value })
    const network = vi.fn()
    vi.stubGlobal('fetch', network)
    expect(await h.call('/api/payments')).toMatchObject({ status: 500, body: { code: 'server_config' } })
    expect(network).not.toHaveBeenCalled()
  })
})

describe('tenant access', () => {
  it('never opens one organization with the remembered connection of another (AC-5)', async () => {
    const opened: string[] = []
    h.state.tenant = (_statement, connection) => {
      opened.push(connection)
      return { rows: [] }
    }
    await h.call('/api/payments')

    h.state.connection = await h.store(tenantUrl('second'), 'org_second')
    const second = { token: signToken({ org_id: 'org_second' }) }
    expect((await h.call('/api/payments', second)).status).toBe(200)
    expect(h.seen('catalog.test').at(-1)?.params).toContain('org_second')

    // Both are remembered now, and each still gets its own.
    await h.call('/api/payments')
    await h.call('/api/payments', second)
    expect(opened).toEqual([tenantUrl(), tenantUrl('second'), tenantUrl(), tenantUrl('second')])
  })

  it('refuses a stored connection that was copied from another organization', async () => {
    // h.state.connection was stored for ORG.
    const res = await h.call('/api/payments', { token: signToken({ org_id: 'org_copy' }) })
    expect(res).toMatchObject({ status: 500, body: { code: 'server_config' } })
    expect(h.seen('tenant.test')).toHaveLength(0)
  })

  it('takes the organization from the token, never from the request (AC-1)', async () => {
    await h.call('/api/payments?orgId=org_9&org_id=org_9', { headers: { 'x-org-id': 'org_9' } })
    expect(h.seen('catalog.test')).toHaveLength(1)
    expect(h.seen('catalog.test')[0].params).toContain(ORG)
    expect(h.seen('catalog.test')[0].params).not.toContain('org_9')
  })

  it('counts the 60 seconds from before a slow catalog read (AC-5)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const { connection } = h.state
    h.state.catalog = () => {
      vi.advanceTimersByTime(4_000)
      return { rows: [['active', connection]] }
    }
    expect((await h.call('/api/payments')).status).toBe(200)

    h.state.catalog = null
    h.state.status = 'suspended'
    vi.advanceTimersByTime(57_000)
    expect((await h.call('/api/payments')).status).toBe(409)
  })

  it('answers server_config when the keyring cannot be used, without naming why', async () => {
    Object.assign(h.env, { TENANT_CONN_KEYRING: '{"broken' })
    const res = await h.call('/api/payments')
    expect(res).toMatchObject({ status: 500, body: { code: 'server_config', error: 'Something is wrong on our side' } })
    expect(h.statements).toHaveLength(0)
  })

  it('cuts a locked tenant off within 60 seconds (AC-5), without KV (AC-6)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    expect((await h.call('/api/payments')).status).toBe(200)
    h.state.status = 'suspended'

    vi.advanceTimersByTime(59_000)
    expect((await h.call('/api/payments')).status).toBe(200)
    vi.advanceTimersByTime(2_000)
    const before = h.seen('tenant.test').length
    expect(await h.call('/api/payments')).toMatchObject({ status: 409, body: { code: 'tenant_inactive' } })
    expect(h.seen('tenant.test')).toHaveLength(before)

    // A refusal is not remembered.
    h.state.status = 'active'
    expect((await h.call('/api/payments')).status).toBe(200)
    expect(h.kvPut).not.toHaveBeenCalled()
  })

  it('works through a catalog outage only while the tenant is remembered (AC-7)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    await h.call('/api/payments')
    h.state.catalog = () => ({ status: 503, text: 'down' })
    const before = h.seen('catalog.test').length
    expect((await h.call('/api/payments')).status).toBe(200)

    vi.advanceTimersByTime(61_000)
    const res = await h.call('/api/payments')
    expect(res).toMatchObject({ status: 503, body: { code: 'tenant_unavailable' } })
    expect(res.headers.get('retry-after')).toBe('5')
    expect(h.seen('catalog.test')).toHaveLength(before + 2)
  })

  it('tells an unknown organization and an unreadable connection apart', async () => {
    h.state.status = null
    expect(await h.call('/api/payments')).toMatchObject({ status: 404, body: { code: 'tenant_missing' } })
    h.state.status = 'active'
    h.state.connection = 'k9:unknown'
    expect(await h.call('/api/payments')).toMatchObject({ status: 500, body: { code: 'server_config' } })
  })

  it('recovers by itself when the database password changed (AC-9)', async () => {
    await h.call('/api/payments')
    h.state.connection = await h.store(tenantUrl('new'))
    h.state.tenant = (_statement, connection) =>
      connection === tenantUrl('new') ? { rows: [] } : { error: { message: 'password authentication failed', code: '28P01' } }
    expect((await h.call('/api/payments')).status).toBe(200)

    // The new value is the one remembered.
    const reads = h.seen('catalog.test').length
    expect((await h.call('/api/payments')).status).toBe(200)
    expect(h.seen('catalog.test')).toHaveLength(reads)
  })
})

describe('SMS work that has no signed in user', () => {
  const deliver = async (queue: string) => {
    const message = { body: { orgId: ORG, campaignId: crypto.randomUUID(), batchRef: 'c1-0' }, ack: vi.fn(), retry: vi.fn() }
    await worker.queue({ queue, messages: [message] } as unknown as Parameters<typeof worker.queue>[0], h.env)
    return message
  }
  const report = async () => {
    Object.assign(h.env.TENANT_CACHE, { get: async () => ORG })
    return h.call('/api/webhooks/nextsms/some-key', { method: 'POST', token: null, json: { token: 't', messageId: '1', status: 'DELIVERED' } })
  }

  it.each(['sms-send', 'sms-send-dlq', 'sms-sweep'])('%s never opens the database of a locked tenant (AC-5)', async (queue) => {
    h.state.status = 'suspended'
    const message = await deliver(queue)
    expect(message.ack).toHaveBeenCalledTimes(1)
    expect(message.retry).not.toHaveBeenCalled()
    expect(h.seen('tenant.test')).toHaveLength(0)
  })

  it('a delivery report for a locked tenant is accepted and ignored (AC-5)', async () => {
    h.state.status = 'suspended'
    expect((await report()).status).toBe(200)
    expect(h.seen('tenant.test')).toHaveLength(0)
  })

  it.each([
    ['sms-send', [{ delaySeconds: 120 }]],
    ['sms-send-dlq', [{ delaySeconds: 300 }]],
    ['sms-sweep', []],
  ])('%s tries again later when the catalog is down, and marks nothing failed (AC-7)', async (queue, retryWith) => {
    h.state.catalog = () => ({ status: 503, text: 'down' })
    const message = await deliver(queue)
    expect(message.retry.mock.calls).toEqual([retryWith])
    expect(message.ack).not.toHaveBeenCalled()
    expect(h.seen('tenant.test')).toHaveLength(0)
  })

  it('a delivery report gets 503 when the catalog is down (AC-7)', async () => {
    h.state.catalog = () => ({ status: 503, text: 'down' })
    expect((await report()).status).toBe(503)
  })
})

describe('failures and logs', () => {
  const contact = { fullName: 'Asha Mdoe', mobileNumber: '+255700000001', contactType: 'CLIENT' }

  it('never repeats a failed write, and never logs what was in it (AC-10, AC-11)', async () => {
    h.state.tenant = () => ({ throws: new TypeError('fetch failed') })
    const res = await h.call('/api/contacts?note=secret', { method: 'POST', json: contact })
    expect(res).toMatchObject({ status: 503, body: { code: 'database_unavailable', error: expect.stringContaining('could not confirm') } })
    expect(h.seen('tenant.test')).toHaveLength(1)
    expect(h.seen('tenant.test')[0].params).toContain('Asha Mdoe')

    const text = logs.join('\n')
    expect(text).toContain(String(res.body.requestId))
    for (const secret of ['Asha', '+2557', 'note=', 'postgres://', 'eyJ']) expect(text).not.toContain(secret)
  })

  it('words a failed read differently, including a preview (AC-10)', async () => {
    h.state.tenant = () => ({ status: 502, text: 'bad gateway' })
    for (const [path, init] of [
      ['/api/payments', {}],
      ['/api/message-templates/preview', { method: 'POST', json: { contactId: crypto.randomUUID(), body: 'Hi', reminderTiming: null } }],
    ] as const) {
      expect(await h.call(path, init)).toMatchObject({ status: 503, body: { code: 'database_unavailable', error: expect.stringContaining('reach your data') } })
    }
  })

  it('answers other errors in the same shape (AC-10)', async () => {
    const malformed = await h.call('/api/contacts', { method: 'POST', body: '{', headers: { 'content-type': 'application/json' } })
    expect(malformed).toMatchObject({ status: 400, body: { code: 'bad_request', requestId: expect.any(String) } })
    h.state.tenant = () => ({ error: { message: 'boom Asha', code: '42P01' } })
    const broken = await h.call('/api/payments', { headers: { 'cf-ray': 'ray-1' } })
    expect(broken.body).toEqual({ error: 'Something went wrong', code: 'internal', requestId: 'ray-1' })
  })

  it('hides the NextSMS webhook key in the log, however it is spelled (AC-11)', async () => {
    h.state.catalog = () => ({ rows: [] })
    await h.call('/api/webhooks/nextsms/very-secret', { method: 'POST', token: null, body: '{}' })
    await h.call('/api/webhooks/%6eextsms/very-secret', { method: 'POST', token: null, body: '{}' })
    expect(logs.length).toBeGreaterThan(1)
    expect(logs.join('\n')).not.toContain('very-secret')
  })
})

describe('presence address (AC-12)', () => {
  it('answers 404 unless a socket is being opened', async () => {
    for (const path of ['/api/party/tenant-presence/org_1', '/api/party/x', '/api/party']) {
      expect((await h.call(path)).status).toBe(404)
    }
    expect(party.reached).not.toHaveBeenCalled()
    await h.call('/api/party/tenant-presence/org_1', { headers: { Upgrade: 'WebSocket' } })
    expect(party.reached).toHaveBeenCalledTimes(1)
  })
})

describe('rate limit (AC-13)', () => {
  it('is checked after the login and before the tenant lookup', async () => {
    await h.call('/api/payments', { token: null })
    expect(h.env.API_RATE_LIMITER.limit).not.toHaveBeenCalled()

    h.state.limit = async () => ({ success: false })
    expect((await h.call('/api/payments')).status).toBe(429)
    expect(h.statements).toHaveLength(0)
  })

  it('counts per user, refuses above the limit, and fails open', async () => {
    await h.call('/api/payments')
    expect(h.env.API_RATE_LIMITER.limit).toHaveBeenCalledWith({ key: 'user_1' })

    h.state.limit = async () => ({ success: false })
    for (const path of ['/api/payments', '/api/workspace-status']) {
      const res = await h.call(path)
      expect(res).toMatchObject({ status: 429, body: { code: 'rate_limited' } })
      expect(res.headers.get('retry-after')).toBe('60')
    }

    h.state.limit = async () => { throw new Error('limiter down') }
    expect((await h.call('/api/payments')).status).toBe(200)
  })
})

it('answers an unknown address in the same shape (AC-10)', async () => {
  expect(await h.call('/api/nothing-here')).toMatchObject({ status: 404, body: { code: 'not_found', requestId: expect.any(String) } })
})

it('health stays public', async () => {
  expect((await h.call('/api/health', { token: null })).status).toBe(200)
})
