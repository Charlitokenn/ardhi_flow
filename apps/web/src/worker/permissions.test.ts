import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createHarness, signToken } from './test/worker-harness'
import { routes } from './app'

vi.mock('hono-party', () => ({ partyserverMiddleware: () => (_c: unknown, next: () => Promise<void>) => next() }))
vi.mock('./durable-objects/tenant-presence', () => ({ TenantPresence: class {}, verifyPresenceConnection: vi.fn(), closePresence: vi.fn() }))

// Every route that writes, and who may call it (spec 0007, "Permissions").
// Adding a write route fails the first test until it is listed here.
type Who = 'admin' | 'author' | 'member' | 'public'
const PERMISSIONS: Record<string, Who> = {
  'DELETE /api/payments/:id': 'admin',
  'DELETE /api/expenses/:id': 'admin',
  'DELETE /api/contacts/:id': 'admin',
  'DELETE /api/projects/:id': 'admin',
  'DELETE /api/plots/:id': 'admin',
  'POST /api/accounts': 'admin',
  'PATCH /api/accounts/:id': 'admin',
  'DELETE /api/accounts/:id': 'admin',
  'PATCH /api/contracts/:id': 'admin',
  'DELETE /api/contracts/:id': 'admin',
  'POST /api/campaigns/:id/send': 'admin',
  'PUT /api/company-settings': 'admin',
  'PUT /api/sms-settings': 'admin',
  'POST /api/message-templates': 'admin',
  'PATCH /api/message-templates/:id': 'admin',
  'DELETE /api/message-templates/:id': 'admin',
  'POST /api/message-templates/:id/duplicate': 'admin',
  'POST /api/workspace-status/retry': 'admin',

  'PATCH /api/installments/:id/comments/:commentId': 'author',
  'DELETE /api/installments/:id/comments/:commentId': 'author',

  'POST /api/campaigns': 'member',
  'PATCH /api/campaigns/:id': 'member',
  'DELETE /api/campaigns/:id': 'member',
  'POST /api/campaigns/audience-preview': 'member',
  'POST /api/campaigns/test-send': 'member',
  'POST /api/message-templates/preview': 'member',
  'POST /api/contacts': 'member',
  'POST /api/contacts/bulk': 'member',
  'PATCH /api/contacts/:id': 'member',
  'POST /api/projects': 'member',
  'POST /api/projects/bulk': 'member',
  'PATCH /api/projects/:id': 'member',
  'POST /api/plots': 'member',
  'POST /api/plots/bulk': 'member',
  'PATCH /api/plots/:id': 'member',
  'POST /api/contracts': 'member',
  'POST /api/payments': 'member',
  'POST /api/expenses': 'member',
  'POST /api/installments/:id/comments': 'member',
  'POST /api/workspace-status/start': 'member',

  'POST /api/webhooks/clerk': 'public',
  'POST /api/webhooks/nextsms/:key': 'public',
}

const asMember = { token: signToken({ sub: 'user_2', org_role: 'org:member' }) }
let h: Awaited<ReturnType<typeof createHarness>>

beforeEach(async () => {
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => undefined)
  h = await createHarness()
})

it('lists every write route (AC-19)', () => {
  const written = new Set(
    routes.routes.filter((r) => r.method !== 'GET' && r.method !== 'ALL').map((r) => `${r.method} ${r.path.replace(/\/$/, '')}`),
  )
  expect([...written].sort()).toEqual(Object.keys(PERMISSIONS).sort())
})

describe('sign in (AC-1, AC-19)', () => {
  const isPublic = (path: string) => path === '/api/health' || path.startsWith('/api/webhooks/')
  const signedInRoutes = [...new Set(
    routes.routes.filter((r) => r.method !== 'ALL').map((r) => `${r.method} ${r.path.replace(/\/$/, '')}`),
  )].filter((route) => !isPublic(route.split(' ')[1]))

  // Reads too, so a new route mounted outside the login chain fails here.
  it.each(signedInRoutes)('%s needs a token', async (route) => {
    const [method, path] = route.split(' ')
    const res = await h.call(path.replace(/:\w+/g, 'x'), { method, token: null })
    expect(res).toMatchObject({ status: 401, body: { code: 'missing_token' } })
    expect(h.statements).toHaveLength(0)
  })
})

describe('member routes (AC-14)', () => {
  const memberRoutes = Object.entries(PERMISSIONS).filter(([, who]) => who === 'member').map(([route]) => route)

  // The other half of the list: nobody made an everyday action admin only.
  it.each(memberRoutes)('%s does not refuse a member', async (route) => {
    const [method, path] = route.split(' ')
    const res = await h.call(path.replace(':id', 'x'), { method, json: {}, ...asMember })
    expect([401, 403]).not.toContain(res.status)
  })
})

describe('admin routes (AC-14)', () => {
  const adminRoutes = Object.entries(PERMISSIONS).filter(([, who]) => who === 'admin').map(([route]) => route)

  // No body is sent: a route that validates before it checks the role answers 400.
  it.each(adminRoutes)('%s refuses a member before touching any data', async (route) => {
    const [method, path] = route.split(' ')
    const res = await h.call(path.replace(':id', 'x'), { method, ...asMember })
    expect(res).toMatchObject({ status: 403, body: { code: 'admin_only' } })
    expect(h.seen('tenant.test')).toHaveLength(0)
  })

  it.each([['an unknown role', 'org:owner'], ['a role without its prefix', 'admin'], ['no role', undefined]])(
    'treats %s as a member',
    async (_name, org_role) => {
      const res = await h.call('/api/payments/p1', { method: 'DELETE', token: signToken({ org_role }) })
      expect(res).toMatchObject({ status: 403, body: { code: 'admin_only' } })
      expect(h.seen('tenant.test')).toHaveLength(0)
    },
  )

  it('lets an admin through', async () => {
    h.state.tenant = () => ({ rows: [['p1']] })
    expect((await h.call('/api/payments/p1', { method: 'DELETE' })).status).toBe(200)
  })
})

describe('follow up comments (AC-15)', () => {
  const url = '/api/installments/i1/comments/c1'
  // Answers the lookup with a comment, in the order the route asks for columns.
  const commentBy = (createdBy: string | null, eventType = 'FOLLOWUP_COMMENT') => {
    h.state.tenant = ({ query }) => {
      if (!query.startsWith('select')) return { rows: [['c1']] }
      const values: Record<string, unknown> = { id: 'c1', event_type: eventType, created_by: createdBy }
      const columns = [...query.slice(0, query.indexOf(' from ')).matchAll(/"(\w+)"(?=,|$)/g)].map((m) => m[1])
      return { rows: [columns.map((column) => values[column])] }
    }
  }
  const change = async (method: string, token?: string) =>
    (await h.call(url, { method, token, json: method === 'PATCH' ? { message: 'New' } : undefined })).status

  it.each(['PATCH', 'DELETE'])('%s is for the author or an admin', async (method) => {
    commentBy('user_2')
    expect(await change(method, asMember.token)).toBe(200)
    commentBy('user_9')
    expect(await change(method, asMember.token)).toBe(403)
    expect(await change(method)).toBe(200)
    commentBy(null)
    expect(await change(method, asMember.token)).toBe(403)
    commentBy('user_9', 'CREATED')
    expect(await change(method, asMember.token)).toBe(400)
    h.state.tenant = () => ({ rows: [] })
    expect(await change(method, asMember.token)).toBe(404)
  })
})

describe('fields the client may not set (AC-17)', () => {
  it.each([
    ['contacts', { fullName: 'Asha' }, asMember],
    ['projects', { projectName: 'Mbezi' }, asMember],
    ['plots', { plotNumber: '7' }, asMember],
    ['accounts', { accountName: 'Main' }, {}],
  ])('an edit of %s cannot delete the record', async (resource, fields, who) => {
    await h.call(`/api/${resource}/x`, { method: 'PATCH', json: { ...fields, isDeleted: true }, ...who })
    const [update] = h.seen('tenant.test')
    expect(update.query).toMatch(/^update/)
    expect(update.query.slice(0, update.query.indexOf(' where '))).not.toContain('is_deleted')
  })

  it('an edit of a contract cannot change who made it', async () => {
    await h.call('/api/contracts/x', { method: 'PATCH', json: { createdBy: 'user_9' } })
    const [update] = h.seen('tenant.test')
    expect(update.query).toMatch(/^update/)
    expect(update.params).not.toContain('user_9')
  })

  it.each([
    ['payments', { contractId: crypto.randomUUID(), clientContactId: crypto.randomUUID(), direction: 'IN', amount: '5' }],
    ['expenses', { category: 'RENT', amount: '5', description: 'x' }],
  ])('%s are recorded under the signed in user', async (resource, fields) => {
    const res = await h.call(`/api/${resource}`, { method: 'POST', json: { ...fields, createdBy: 'user_9' }, ...asMember })
    const [insert] = h.seen('tenant.test')
    expect(insert, res.text).toBeDefined()
    expect(insert.params).toContain('user_2')
    expect(insert.params).not.toContain('user_9')
  })
})
