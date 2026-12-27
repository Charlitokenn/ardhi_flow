// What the client shows before (or instead of) the app: whether this
// organization's workspace is ready. See docs/specs/0006, "API surface".
//
// The one authed route that skips tenantResolver(), because the tenant may not
// exist yet. It only ever reads the row for the org id in the verified token,
// and never returns a connection, project id, error code or held reason.

import { Hono } from 'hono'
import { createClerkClient } from '@clerk/backend'
import { isClerkAPIResponseError } from '@clerk/backend/errors'
import { getCatalogDb, readCatalog, writeCatalog } from '../db/catalog'
import { alertOnce } from '../lib/operator-alerts'
import {
  admitOrganization,
  getRetryAvailableAt,
  getTenantStatus,
  isReadyToSetUp,
  retryFailedSetup,
  type TenantStatus,
} from '../lib/tenant-lifecycle'
import { clerkAuth } from '../middleware/clerk-auth'
import { rateLimit } from '../middleware/rate-limit'
import { isAdmin, requireAdmin } from '../middleware/require-admin'
import type { Env, Variables } from '../types'

export type WorkspaceState = 'missing' | 'setting_up' | 'ready' | 'failed' | 'held' | 'refused' | 'unavailable'

export interface WorkspaceStatus {
  state: WorkspaceState
  canRetry: boolean
  // ISO time, or null when a retry is allowed now or does not apply.
  retryAvailableAt: string | null
}

const STATE_OF: Record<TenantStatus, WorkspaceState> = {
  pending: 'setting_up',
  provisioning: 'setting_up',
  active: 'ready',
  failed: 'failed',
  held: 'held',
  refused: 'refused',
  suspended: 'unavailable',
  pending_deletion: 'unavailable',
  deleted: 'unavailable',
}

// Always from the catalog, never from memory: another Worker instance could
// still remember a tenant that this one refuses.
async function describe(env: Env, orgId: string, orgRole: string): Promise<WorkspaceStatus> {
  const status = await readCatalog(env, (db) => getTenantStatus(db, orgId))
  const state = status === null ? 'missing' : STATE_OF[status]
  if (state !== 'failed') return { state, canRetry: false, retryAvailableAt: null }

  const availableAt = await readCatalog(env, (db) => getRetryAvailableAt(db, orgId))
  return {
    state,
    canRetry: isAdmin(orgRole) && availableAt === null,
    retryAvailableAt: availableAt?.toISOString() ?? null,
  }
}

// The row already says the setup is due, so a lost message only means the
// sweep starts it instead.
async function nudge(env: Env, orgId: string): Promise<void> {
  try {
    await env.TENANT_PROVISION_QUEUE.send({ clerkOrgId: orgId })
  } catch (err) {
    console.error(`[workspace-status] queue send failed for ${orgId}: ${err instanceof Error ? err.name : 'error'}`)
  }
}

const workspaceStatus = new Hono<{ Bindings: Env; Variables: Variables }>()
  .use('*', clerkAuth())
  .use('*', rateLimit())

  .get('/', async (c) => c.json(await describe(c.env, c.get('orgId'), c.get('orgRole'))))

  // For when Clerk's webhook never arrived. Does what it would have done, under
  // the same limits, so any member may call it.
  .post('/start', async (c) => {
    const orgId = c.get('orgId')

    if ((await readCatalog(c.env, (db) => getTenantStatus(db, orgId))) === null) {
      let organization
      try {
        organization = await createClerkClient({ secretKey: c.env.CLERK_SECRET_KEY }).organizations.getOrganization({
          organizationId: orgId,
        })
      } catch (err) {
        if (isClerkAPIResponseError(err) && err.status === 404) return c.json({ error: 'Organization not found' }, 404)
        return c.json({ error: 'Could not reach the sign in service' }, 502)
      }
      const row = await writeCatalog(c.env, (db) =>
        admitOrganization(db, {
          orgId,
          name: organization.name,
          createdByUserId: organization.createdBy ?? null,
          region: c.env.DEFAULT_TENANT_REGION,
        }),
      )
      if (isReadyToSetUp(row)) await nudge(c.env, orgId)
      if (row.status === 'held') {
        c.executionCtx.waitUntil(alertOnce(c.env, getCatalogDb(c.env.CATALOG_DATABASE_URL), orgId, 'held'))
      }
    }

    return c.json(await describe(c.env, orgId, c.get('orgRole')))
  })

  .post('/retry', requireAdmin(), async (c) => {
    const orgId = c.get('orgId')

    if (await writeCatalog(c.env, (db) => retryFailedSetup(db, orgId, 'customer'))) {
      await nudge(c.env, orgId)
      return c.json(await describe(c.env, orgId, c.get('orgRole')))
    }

    const current = await describe(c.env, orgId, c.get('orgRole'))
    if (current.state === 'failed' && current.retryAvailableAt) {
      return c.json({ error: 'Too many tries', retryAvailableAt: current.retryAvailableAt }, 429)
    }
    return c.json({ error: 'Setup is not waiting for a retry' }, 409)
  })

export default workspaceStatus
