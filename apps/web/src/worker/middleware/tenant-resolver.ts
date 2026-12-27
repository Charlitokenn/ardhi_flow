import { createMiddleware } from 'hono/factory'
import type { Env, Variables } from '../types'
import { KeyringError } from '../lib/crypto'
import { knownError } from '../lib/errors'
import { getTenantDbForOrg, type TenantDbResult } from '../lib/tenant-db'

// Runs after clerkAuth(), which guarantees c.get('orgId') is set. The lookup
// itself (memory for 60 seconds, then the catalog, then decrypt) lives in
// lib/tenant-db.ts so non HTTP entry points open a tenant the same way.
export const tenantResolver = () =>
  createMiddleware<{ Bindings: Env; Variables: Variables }>(async (c, next) => {
    let result: TenantDbResult
    try {
      result = await getTenantDbForOrg(c.env, c.get('orgId'))
    } catch (err) {
      if (!(err instanceof KeyringError)) throw err
      // The message names the problem, never key material.
      console.error(`[tenant-resolver] ${err.message}`)
      return knownError(c, 'server_config')
    }

    if (!result.ok) {
      switch (result.reason) {
        case 'no_tenant':
          return knownError(c, 'tenant_missing')
        case 'inactive':
          return knownError(c, 'tenant_inactive')
        case 'unavailable':
          return knownError(c, 'tenant_unavailable')
        case 'decrypt_failed':
          return knownError(c, 'server_config')
      }
    }

    c.set('tenantDb', result.db)
    c.set('keyring', result.keyring)

    await next()
  })
