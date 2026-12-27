import { drizzle, type NeonHttpDatabase } from 'drizzle-orm/neon-http'
import { eq } from 'drizzle-orm'
import type { Env } from '../types'
import { readCatalog } from '../db/catalog'
import { tenantProjects } from '../../../drizzle/catalog/schema'
import { ConnectionStringDecryptError, decryptConnectionString, parseKeyring, type Keyring } from './crypto'
import { CatalogUnavailableError } from './errors'
import { createResilientNeon } from './resilient-neon'
import * as schema from '../../../drizzle/tenant/schema'

export type TenantDb = NeonHttpDatabase<typeof schema>

// How long a tenant that stopped being active can still be let in (spec 0007,
// AC-5). Connections live only in this instance's memory, never in KV (AC-6).
const REMEMBER_MS = 60_000
const MAX_REMEMBERED = 500

// Holds finished values only. A pending promise must never be shared between
// requests: Workers does not let one request wait on another's network call.
const remembered = new Map<string, { connectionString: string; expiresAt: number }>()

function remember(orgId: string, connectionString: string, readStartedAt: number) {
  // Deleted first so the map stays ordered from oldest to newest.
  remembered.delete(orgId)
  if (remembered.size >= MAX_REMEMBERED) {
    const [oldest] = remembered.keys()
    remembered.delete(oldest)
  }
  remembered.set(orgId, { connectionString, expiresAt: readStartedAt + REMEMBER_MS })
}

function recall(orgId: string): string | null {
  const entry = remembered.get(orgId)
  if (!entry) return null
  if (Date.now() < entry.expiresAt) return entry.connectionString
  remembered.delete(orgId)
  return null
}

// Clears only the instance it runs in. REMEMBER_MS covers the others.
export function forgetTenant(orgId: string): void {
  remembered.delete(orgId)
}

export type TenantDbResult =
  | { ok: true; db: TenantDb; keyring: Keyring }
  | { ok: false; reason: 'no_tenant' }
  | { ok: false; reason: 'inactive'; status: string }
  | { ok: false; reason: 'decrypt_failed' }
  // The catalog cannot be reached. Try again later: it says nothing about the tenant.
  | { ok: false; reason: 'unavailable' }

type LoadResult =
  | { kind: 'ok'; connectionString: string }
  | { kind: 'no_tenant' }
  | { kind: 'inactive'; status: string }

// Reads the tenant's row from the catalog, decrypts its connection string and
// remembers it. A refusal is never remembered. Throws
// ConnectionStringDecryptError and CatalogUnavailableError.
async function loadFromCatalog(env: Env, keyring: Keyring, orgId: string): Promise<LoadResult> {
  // Taken before the read, so a slow one cannot stretch the 60 seconds.
  const readStartedAt = Date.now()
  const [tenant] = await readCatalog(env, (db) =>
    db
      .select({
        status: tenantProjects.status,
        encryptedConnectionString: tenantProjects.encryptedConnectionString,
      })
      .from(tenantProjects)
      .where(eq(tenantProjects.orgId, orgId))
      .limit(1),
  )

  if (!tenant) return { kind: 'no_tenant' }
  if (tenant.status !== 'active') return { kind: 'inactive', status: tenant.status }

  // The catalog refuses an active row with no stored connection, so this only
  // satisfies the type.
  if (!tenant.encryptedConnectionString) return { kind: 'inactive', status: tenant.status }

  // The org id is bound into the stored value, so a value copied into another
  // tenant's row fails to decrypt here.
  const { plaintext } = await decryptConnectionString(tenant.encryptedConnectionString, keyring, orgId)
  remember(orgId, plaintext, readStartedAt)
  return { kind: 'ok', connectionString: plaintext }
}

// The one way to open a tenant's database, shared by tenantResolver() (orgId
// from the verified Clerk token) and the NextSMS webhook, queue consumers and
// cron (orgId from a catalog lookup or a queue message we wrote). See
// docs/specs/0004-sms-send-flow, Security model.
//
// Throws KeyringError when TENANT_CONN_KEYRING is unusable, so the caller can
// report a configuration error.
export async function getTenantDbForOrg(env: Env, orgId: string): Promise<TenantDbResult> {
  // Parsed on every call but only read and validated once per isolate
  // (parseKeyring memoizes), which is also when the key age warning is logged.
  const keyring = parseKeyring(env.TENANT_CONN_KEYRING)

  let connectionString = recall(orgId)

  if (!connectionString) {
    let loaded: LoadResult
    try {
      loaded = await loadFromCatalog(env, keyring, orgId)
    } catch (err) {
      if (err instanceof CatalogUnavailableError) {
        console.error(`[tenant-db] org ${orgId}: catalog unreachable`)
        return { ok: false, reason: 'unavailable' }
      }
      if (!(err instanceof ConnectionStringDecryptError)) throw err
      // Org id and key id only, never the stored value.
      console.error(`[tenant-db] ${err.message}`)
      return { ok: false, reason: 'decrypt_failed' }
    }

    if (loaded.kind === 'no_tenant') return { ok: false, reason: 'no_tenant' }
    if (loaded.kind === 'inactive') return { ok: false, reason: 'inactive', status: loaded.status }
    connectionString = loaded.connectionString
  }

  // If a query is rejected for a bad database password (the tenant's
  // password was reset after this value was remembered), the client calls this
  // once: forget the value, read the catalog again, and replay the query.
  const refresh = async (): Promise<string | null> => {
    forgetTenant(orgId)
    const reloaded = await loadFromCatalog(env, keyring, orgId)
    return reloaded.kind === 'ok' ? reloaded.connectionString : null
  }

  return { ok: true, db: drizzle(createResilientNeon(connectionString, refresh), { schema }), keyring }
}
