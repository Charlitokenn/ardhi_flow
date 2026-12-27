import type { Env } from '../types'
import { getCatalogDb } from '../db/catalog'
import { alertOnce } from '../lib/operator-alerts'
import { getTenantStatus, isRejectedByNeon } from '../lib/tenant-lifecycle'
import { TENANT_MIGRATIONS } from '../lib/tenant-migrations'
import { runSetupAttempt } from '../lib/tenant-setup'

// Only a nudge: "look at this organization". Everything else (name, status,
// schedule, attempt count) is read from the catalog, so an extra or repeated
// message is harmless.
export interface ProvisionTenantMessage {
  clerkOrgId: string
}

// Used when the catalog itself cannot be reached, so nothing could be recorded.
const CATALOG_DOWN_RETRY_SECONDS = 60

export async function handleTenantProvisionQueue(
  batch: MessageBatch<ProvisionTenantMessage>,
  env: Env,
): Promise<void> {
  const catalogDb = getCatalogDb(env.CATALOG_DATABASE_URL)

  for (const message of batch.messages) {
    const { clerkOrgId } = message.body
    try {
      const outcome = await runSetupAttempt(
        {
          catalogDb,
          neonApiKey: env.NEON_API_KEY,
          keyring: env.TENANT_CONN_KEYRING,
          region: env.DEFAULT_TENANT_REGION,
          migrations: TENANT_MIGRATIONS,
        },
        clerkOrgId,
      )

      if (outcome.kind === 'retry' || outcome.kind === 'early') {
        message.retry({ delaySeconds: outcome.delaySeconds })
      } else {
        message.ack()
      }

      // After the message is settled, so an alert can never cost an attempt.
      // A rejected key needs you, not another retry, so say so at once.
      if (outcome.kind === 'retry' && isRejectedByNeon(outcome.code)) {
        await alertOnce(env, catalogDb, clerkOrgId, 'auth_rejected')
      }
      if (outcome.kind === 'failed') await alertOnce(env, catalogDb, clerkOrgId, 'failed')
    } catch (err) {
      console.error(`[provision-tenant] ${clerkOrgId}: ${err instanceof Error ? err.name : 'error'}`)
      message.retry({ delaySeconds: CATALOG_DOWN_RETRY_SECONDS })
    }
  }
}

// Messages the queue gave up on. Tells you, and changes nothing: the lifecycle
// sweep is what repairs an unfinished setup.
export async function handleTenantProvisionDeadLetterQueue(
  batch: MessageBatch<ProvisionTenantMessage>,
  env: Env,
): Promise<void> {
  const catalogDb = getCatalogDb(env.CATALOG_DATABASE_URL)
  for (const message of batch.messages) {
    const { clerkOrgId } = message.body
    const status = await getTenantStatus(catalogDb, clerkOrgId)
    if (status !== null && status !== 'active') {
      // `failed` and `held` have their own alert, so never send two about one thing.
      const kind = status === 'failed' || status === 'held' ? status : 'dead_letter'
      await alertOnce(env, catalogDb, clerkOrgId, kind)
    }
    message.ack()
  }
}
