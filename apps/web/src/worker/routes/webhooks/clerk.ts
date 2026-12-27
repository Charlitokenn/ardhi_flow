import { Hono } from 'hono'
import { Webhook } from 'svix'
import type { Env } from '../../types'
import { getCatalogDb } from '../../db/catalog'
import { closePresence } from '../../durable-objects/tenant-presence'
import { alertOnce } from '../../lib/operator-alerts'
import { tenantCacheKey } from '../../lib/tenant-db'
import {
  admitOrganization,
  isReadyToSetUp,
  lockTenant,
  logEvent,
  renameOrganization,
} from '../../lib/tenant-lifecycle'

const webhooks = new Hono<{ Bindings: Env }>()

// Configure this URL as an endpoint in the Clerk dashboard (Webhooks),
// subscribed to organization.created, organization.updated and
// organization.deleted. Grab the signing secret from there for
// CLERK_WEBHOOK_SECRET.
//
// Every handler here can run twice for the same event. An error answers 500 on
// purpose: Clerk then sends the event again.
webhooks.post('/clerk', async (c) => {
  const payload = await c.req.text()
  const svixId = c.req.header('svix-id')
  const svixTimestamp = c.req.header('svix-timestamp')
  const svixSignature = c.req.header('svix-signature')

  if (!svixId || !svixTimestamp || !svixSignature) {
    return c.json({ error: 'Missing svix headers' }, 400)
  }

  const wh = new Webhook(c.env.CLERK_WEBHOOK_SECRET)
  let event: { type: string; data: Record<string, unknown> }

  try {
    event = wh.verify(payload, {
      'svix-id': svixId,
      'svix-timestamp': svixTimestamp,
      'svix-signature': svixSignature,
    }) as typeof event
  } catch {
    return c.json({ error: 'Invalid webhook signature' }, 400)
  }

  const orgId = event.data.id
  if (!event.type.startsWith('organization.') || typeof orgId !== 'string') return c.json({ received: true })
  const db = getCatalogDb(c.env.CATALOG_DATABASE_URL)

  switch (event.type) {
    case 'organization.created': {
      const createdBy = event.data.created_by
      const row = await admitOrganization(db, {
        orgId,
        name: String(event.data.name ?? orgId),
        createdByUserId: typeof createdBy === 'string' && createdBy ? createdBy : null,
        region: c.env.DEFAULT_TENANT_REGION,
      })
      // The setup itself happens off the request path.
      if (isReadyToSetUp(row)) await c.env.TENANT_PROVISION_QUEUE.send({ clerkOrgId: orgId })
      if (row.status === 'held') c.executionCtx.waitUntil(alertOnce(c.env, db, orgId, 'held'))
      break
    }
    case 'organization.updated':
      if (typeof event.data.name === 'string') await renameOrganization(db, orgId, event.data.name)
      break
    case 'organization.deleted': {
      const { row, changed } = await lockTenant(db, orgId)
      // Repeated on every delivery, so a resend finishes what a crash left.
      await c.env.TENANT_CACHE.delete(tenantCacheKey(orgId))
      c.executionCtx.waitUntil(closePresence(c.env, orgId))
      if (changed) await logEvent(db, orgId, 'organization_deleted', row.status)
      break
    }
  }

  return c.json({ received: true })
})

export default webhooks
